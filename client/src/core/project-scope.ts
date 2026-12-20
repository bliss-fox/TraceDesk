import { lstatSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { parseMarkdownDocument } from './markdown.js';
import {
  inspectProjectGitDetails,
  readBoundedFileInScope,
  ScopeSecurityError,
  sha256,
  validateAuthorizedRoot,
  verifyRootIntegrity,
  type ProjectGitDetails,
} from './scope.js';
import type {
  CandidateDocInfo,
  CapturedFileMeta,
  ManualDocMapping,
  ProjectPermissions,
  ProjectProfile,
  ProjectScopeConfig,
  ProjectScopePreview,
  WorktreeIdentity,
} from './types.js';

export const MAX_PROJECT_DOC_BYTES = 512 * 1024; // 512 KiB per approved text/markdown file
export const MAX_ALLOWED_PROJECT_PATHS = 24;

const REPLAYDELTA_SAMPLE_FILES = [
  'experiments/cross-check/result.txt',
  'experiments/smoke/run.log',
  'experiments/liquibook-check/result.txt',
  'experiments/sqlite-check/result.txt',
];

const SAFE_REVIEW_FILE_RE = /^docs\/reviews\/[A-Za-z0-9._-]+\.md$/;

export function normalizeRelativePath(raw: string): string {
  const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean || clean.includes('\0') || isAbsolute(raw)) {
    throw new ScopeSecurityError('path_traversal_rejected', `非法相对路径：${raw}`);
  }
  const segs = clean.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || s.includes(':'))) {
    throw new ScopeSecurityError('path_traversal_rejected', `拒绝越界或含保留字符的路径：${raw}`);
  }
  return segs.join('/');
}

export function validateProjectAllowedPaths(paths: string[]): string[] {
  if (!Array.isArray(paths)) {
    throw new ScopeSecurityError('invalid_allowed_paths', '允许读取的文件清单格式无效');
  }
  const unique = [...new Set(paths.map((p) => normalizeRelativePath(p)))];
  if (unique.length > MAX_ALLOWED_PROJECT_PATHS) {
    throw new ScopeSecurityError(
      'too_many_project_paths',
      `批准文件数量超出上限（最多 ${MAX_ALLOWED_PROJECT_PATHS} 份）`,
    );
  }
  return unique.sort();
}

export function sanitizeManualMappings(
  mappings: ManualDocMapping[] | undefined,
  allowedPaths: string[],
): ManualDocMapping[] {
  if (!Array.isArray(mappings)) return [];
  const allowedSet = new Set(allowedPaths);
  const validRoles = new Set(['status', 'tasks', 'next_step', 'stop_points', 'evidence']);
  const out: ManualDocMapping[] = [];
  for (const m of mappings) {
    if (!m || typeof m.relativePath !== 'string' || !validRoles.has(m.role)) continue;
    const norm = normalizeRelativePath(m.relativePath);
    if (!allowedSet.has(norm)) continue;
    out.push({
      relativePath: norm,
      sectionHeading:
        typeof m.sectionHeading === 'string' && m.sectionHeading.trim()
          ? m.sectionHeading.trim().slice(0, 160)
          : null,
      role: m.role,
    });
  }
  return out;
}

function tryReadSafeTextForPreview(
  rootPath: string,
  realRootPath: string,
  relPath: string,
): { ok: true; text: string; sizeBytes: number } | { ok: false } {
  try {
    const buf = readBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
    if (buf.includes(0)) return { ok: false };
    return { ok: true, text: buf.toString('utf8'), sizeBytes: buf.length };
  } catch {
    return { ok: false };
  }
}

function listSafeFlatFiles(realRootPath: string, subdir: string, exts: string[]): string[] {
  const dir = subdir ? join(realRootPath, subdir) : realRootPath;
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile()) continue;
    const lower = ent.name.toLowerCase();
    if (!exts.some((ext) => lower.endsWith(ext))) continue;
    const full = join(dir, ent.name);
    try {
      const fst = lstatSync(full);
      if (fst.isSymbolicLink() || !fst.isFile() || fst.nlink > 1 || fst.size > MAX_PROJECT_DOC_BYTES) {
        continue;
      }
      out.push(subdir ? `${subdir}/${ent.name}` : ent.name);
    } catch {
      // skip unreadable entry
    }
  }
  return out.sort();
}

function extractTopHeadings(text: string): string[] {
  const parsed = parseMarkdownDocument(text);
  return parsed.sections
    .filter((s) => s.level >= 1 && s.level <= 4 && s.title)
    .slice(0, 20)
    .map((s) => (s.anchorId ? `${s.title} (#${s.anchorId})` : s.title));
}

function extractGenesisReviewLinks(archText: string): string[] {
  const parsed = parseMarkdownDocument(archText);
  const sec = parsed.sections.find(
    (s) => s.anchorId === 'genesis-release' || /Genesis\s*阶段放行/i.test(s.title),
  );
  if (!sec) return [];
  const refs = new Set<string>();
  for (const link of sec.links) {
    if (link.href.startsWith('reviews/') && link.href.endsWith('.md')) {
      const candidate = `docs/${link.href}`;
      if (SAFE_REVIEW_FILE_RE.test(candidate)) {
        refs.add(candidate);
      }
    }
  }
  return [...refs].sort();
}

function isGenesisArchContent(text: string): boolean {
  const parsed = parseMarkdownDocument(text);
  const sec = parsed.sections.find(
    (s) => s.anchorId === 'genesis-release' || /Genesis\s*阶段放行/i.test(s.title),
  );
  if (!sec) return false;
  return sec.tables.some(
    (t) =>
      t.headers.includes('阶段') &&
      t.headers.includes('前置阶段') &&
      t.headers.includes('状态') &&
      t.headers.includes('独立放行记录'),
  );
}

/**
 * Dry-run read-only scope preview shown to the user BEFORE authorizing a P2.1-A project.
 * Never writes to SQLite, never attaches watchers, never executes Git or project scripts.
 */
export function previewProjectScope(inputRootPath: string): ProjectScopePreview {
  const { rootPath, realRootPath } = validateAuthorizedRoot(inputRootPath);
  const directoryHint = basename(realRootPath) || realRootPath;

  let hasGitMarker = false;
  try {
    const gitSt = lstatSync(join(realRootPath, '.git'));
    hasGitMarker = gitSt.isDirectory() || gitSt.isFile();
  } catch {
    hasGitMarker = false;
  }

  const archRead = tryReadSafeTextForPreview(rootPath, realRootPath, 'docs/ARCHITECTURE.md');
  const handoffRead = tryReadSafeTextForPreview(rootPath, realRootPath, 'docs/CURRENT_HANDOFF.md');
  const expReadmeRead = tryReadSafeTextForPreview(rootPath, realRootPath, 'experiments/README.md');
  const readmeRead = tryReadSafeTextForPreview(rootPath, realRootPath, 'README.md');

  // Detect profile strictly by document structure (directory name is hint only).
  let detectedProfile: ProjectProfile = 'generic';
  let detectionReason = '未命中专用项目文档结构，使用通用只读模式（支持手动选择文档与段落）。';

  if (archRead.ok && isGenesisArchContent(archRead.text)) {
    detectedProfile = 'genesis';
    detectionReason =
      '检测到 docs/ARCHITECTURE.md 包含 #genesis-release 四列阶段放行表（阶段 / 前置阶段 / 状态 / 独立放行记录）。';
  } else if (
    handoffRead.ok &&
    (/ReplayDelta\s*当前交接/i.test(handoffRead.text) ||
      (expReadmeRead.ok && /四组探针|ReplayDelta/i.test(handoffRead.text)))
  ) {
    detectedProfile = 'replaydelta';
    detectionReason =
      '检测到 docs/CURRENT_HANDOFF.md 与 experiments/README.md 符合 ReplayDelta 探针与交接文档结构（无阶段放行表）。';
  } else if (
    !handoffRead.ok &&
    expReadmeRead.ok &&
    readmeRead.ok &&
    /ReplayDelta/i.test(readmeRead.text)
  ) {
    detectedProfile = 'replaydelta';
    detectionReason =
      '检测到 README.md 与 experiments/README.md 符合 ReplayDelta 公开仓库结构（当前版本缺少 docs/CURRENT_HANDOFF.md，核对时将如实报缺口）。';
  } else if (
    handoffRead.ok &&
    /TraceDesk\s*当前交接/i.test(handoffRead.text)
  ) {
    detectedProfile = 'tracedesk';
    detectionReason = '检测到 docs/CURRENT_HANDOFF.md 符合 TraceDesk 交接与负责人裁决结构。';
  }

  const candidateMap = new Map<string, CandidateDocInfo>();
  const addCandidate = (relPath: string, recommended: boolean, purpose: string) => {
    const norm = normalizeRelativePath(relPath);
    if (candidateMap.has(norm)) {
      if (recommended) candidateMap.get(norm)!.recommended = true;
      return;
    }
    const read = tryReadSafeTextForPreview(rootPath, realRootPath, norm);
    candidateMap.set(norm, {
      relativePath: norm,
      exists: read.ok,
      sizeBytes: read.ok ? read.sizeBytes : 0,
      headings: read.ok && norm.endsWith('.md') ? extractTopHeadings(read.text) : [],
      recommended: recommended && read.ok,
      purpose,
    });
  };

  if (detectedProfile === 'genesis') {
    addCandidate('docs/ARCHITECTURE.md', true, '权威阶段放行表（#genesis-release）与更新规则');
    addCandidate('docs/CURRENT_HANDOFF.md', true, '当前交接、下一责任角色、本人操作与停点');
    addCandidate('docs/GENESIS_ROADMAP.md', true, '当前阶段（如 #m3）目标与条件补充');
    const reviewLinks = archRead.ok ? extractGenesisReviewLinks(archRead.text) : [];
    const existingReviews = listSafeFlatFiles(realRootPath, 'docs/reviews', ['.md']).filter((p) =>
      SAFE_REVIEW_FILE_RE.test(p),
    );
    const allReviews = [...new Set([...reviewLinks, ...existingReviews])].sort();
    for (const rev of allReviews) {
      addCandidate(rev, true, '独立放行摘要（仅做声明一致性核对，不代替亲跑）');
    }
    addCandidate('docs/M2_2_RELEASE.md', true, 'M2.2 限定放行与 D12/D14 例外说明（按需）');
    addCandidate('docs/DECISIONS.md', true, 'ADR-015 / ADR-017 / ADR-021 决策与例外引用（按需）');
  } else if (detectedProfile === 'replaydelta') {
    addCandidate('docs/CURRENT_HANDOFF.md', true, '能力范围、未交付说明、受测版本与下一项建议');
    addCandidate('README.md', true, '项目定位与探针清单辅助说明');
    addCandidate('experiments/README.md', true, '探针实验结构说明（不执行其中命令）');
    for (const sample of REPLAYDELTA_SAMPLE_FILES) {
      addCandidate(sample, true, '仓库对照样本可读性与摘要核对（非本机亲跑）');
    }
  } else if (detectedProfile === 'tracedesk') {
    addCandidate('docs/CURRENT_HANDOFF.md', true, 'TraceDesk 当前交接与负责人裁决状态');
    addCandidate('docs/PROJECT_MEMORY.md', true, '历史决策与限制边界辅助核对');
    addCandidate('README.md', true, '当前阶段范围说明');
  }

  // Always enumerate safe top-level & docs/ markdown/text files so user can adjust or manually select in generic mode.
  for (const rel of [
    ...listSafeFlatFiles(realRootPath, '', ['.md', '.txt']),
    ...listSafeFlatFiles(realRootPath, 'docs', ['.md', '.txt']),
  ]) {
    if (!candidateMap.has(rel)) {
      const isDefaultGeneric =
        detectedProfile === 'generic' &&
        (rel === 'docs/CURRENT_HANDOFF.md' || rel === 'README.md' || /status|handoff|roadmap|plan/i.test(rel));
      addCandidate(rel, isDefaultGeneric, '可选状态/说明文档（按需勾选并可指定段落）');
    }
  }

  const availableDocs = [...candidateMap.values()].sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return a.relativePath.localeCompare(b.relativePath);
  });

  const proposedAllowedPaths = availableDocs
    .filter((d) => d.recommended && d.exists)
    .map((d) => d.relativePath)
    .slice(0, MAX_ALLOWED_PROJECT_PATHS);

  // For ReplayDelta when docs/CURRENT_HANDOFF.md doesn't exist yet (e.g. d50fee6), still include it in allowedPaths
  // so missing_material is reported clearly and future creation is detected on re-check.
  if (detectedProfile === 'replaydelta' && !proposedAllowedPaths.includes('docs/CURRENT_HANDOFF.md')) {
    proposedAllowedPaths.unshift('docs/CURRENT_HANDOFF.md');
  }

  const defaultPermissions: ProjectPermissions = {
    allowRead: true,
    allowRetainHistory: true,
    allowGit: hasGitMarker,
    allowNetwork: false,
    allowOutbound: false,
  };

  const suggestedLabel =
    detectedProfile === 'genesis'
      ? `Genesis (${directoryHint})`
      : detectedProfile === 'replaydelta'
        ? `ReplayDelta (${directoryHint})`
        : detectedProfile === 'tracedesk'
          ? `TraceDesk (${directoryHint})`
          : directoryHint;

  return {
    rootPath,
    realRootPath,
    suggestedLabel,
    directoryHint,
    detectedProfile,
    detectionReason,
    hasGitMarker,
    availableDocs,
    proposedAllowedPaths: validateProjectAllowedPaths(proposedAllowedPaths),
    defaultPermissions,
    purposeSummary:
      '只读识别项目当前阶段、生效任务、下一责任角色、最小下一步、停点与缺口，并为每条判断保留可回溯的版本化依据。',
    readBoundaryNotes: [
      '仅读取上方明确勾选的相对路径；文档中的链接、AGENTS 指令、脚本与日志仅作文本数据，不会触发额外授权或执行。',
      '默认离线运行（禁止联网、禁止模型外发），不写入目标仓库，不扫描 build/、私人验收目录、凭据或模型会话。',
      'Git 元数据读取单独授权；关闭 Git 授权或无 Git 环境时退回纯文件快照模式。',
    ],
  };
}

export type CapturedProjectFile = {
  meta: CapturedFileMeta;
  text: string | null;
};

export type ProjectReadBatch = {
  fingerprint: string;
  scopeConfig: ProjectScopeConfig;
  files: CapturedProjectFile[];
  sourceDigests: Record<string, string | null>;
  worktree: WorktreeIdentity;
  gitDetails: ProjectGitDetails | null;
};

function nonGitWorktree(reason: string | null): WorktreeIdentity {
  return {
    isGitRepo: false,
    gitAvailable: false,
    worktreeRoot: null,
    gitDir: null,
    head: null,
    branch: null,
    detached: false,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    statusDigest: 'file-snapshot-only',
    error: reason,
  };
}

function readSingleApprovedFile(
  rootPath: string,
  realRootPath: string,
  relPath: string,
): CapturedProjectFile {
  try {
    const buf = readBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
    // Reject binary NUL bytes in text/markdown status documents as corrupted/half-write.
    if (buf.includes(0)) {
      throw new ScopeSecurityError(
        'half_write_or_binary_corrupt',
        `文件含 NUL 字节，疑似半写或损坏：${relPath}`,
      );
    }
    const text = buf.toString('utf8');
    // Detect unclosed fenced code blocks in markdown documents as truncated/half-write.
    if (relPath.toLowerCase().endsWith('.md')) {
      const parsed = parseMarkdownDocument(text);
      if (parsed.hasUnclosedFence) {
        throw new ScopeSecurityError(
          'half_write_unclosed_fence',
          `文档存在未闭合代码块（第 ${parsed.unclosedFenceLine} 行），疑似半写未完成：${relPath}`,
        );
      }
    }
    return {
      meta: {
        relativePath: relPath,
        exists: true,
        readable: true,
        sha256: sha256(buf),
        sizeBytes: buf.length,
        errorCode: null,
        errorMessage: null,
      },
      text,
    };
  } catch (err) {
    if (err instanceof ScopeSecurityError) {
      // Security violations and half-writes MUST abort the whole batch (unknown state, keep last snapshot)
      // instead of silently treating a symlink/hardlink/half-write as a missing doc!
      if (
        err.code === 'root_offline' ||
        err.code === 'root_identity_changed' ||
        err.code === 'symlink_or_junction_rejected' ||
        err.code === 'hardlink_rejected' ||
        err.code === 'cross_root_escape_rejected' ||
        err.code === 'path_traversal_rejected' ||
        err.code === 'half_write_or_binary_corrupt' ||
        err.code === 'half_write_unclosed_fence'
      ) {
        throw err;
      }
      if (err.code === 'file_missing') {
        return {
          meta: {
            relativePath: relPath,
            exists: false,
            readable: false,
            sha256: null,
            sizeBytes: null,
            errorCode: 'file_missing',
            errorMessage: err.message,
          },
          text: null,
        };
      }
      return {
        meta: {
          relativePath: relPath,
          exists: true,
          readable: false,
          sha256: null,
          sizeBytes: null,
          errorCode: err.code,
          errorMessage: err.message,
        },
        text: null,
      };
    }
    throw err;
  }
}

function readProjectOnce(
  rootPath: string,
  realRootPath: string,
  scopeConfig: ProjectScopeConfig,
): ProjectReadBatch {
  verifyRootIntegrity(rootPath, realRootPath);
  const allowedPaths = validateProjectAllowedPaths(scopeConfig.allowedPaths);

  const files: CapturedProjectFile[] = [];
  const sourceDigests: Record<string, string | null> = {};

  for (const rel of allowedPaths) {
    const captured = readSingleApprovedFile(rootPath, realRootPath, rel);
    files.push(captured);
    sourceDigests[rel] = captured.meta.sha256;
  }

  let gitDetails: ProjectGitDetails | null = null;
  let worktree: WorktreeIdentity;

  if (scopeConfig.permissions.allowGit) {
    const compareCommits: string[] = [];
    const treeSubpaths: string[] = [];
    if (scopeConfig.profile === 'replaydelta') {
      treeSubpaths.push('experiments');
      const handoffFile = files.find((f) => f.meta.relativePath === 'docs/CURRENT_HANDOFF.md');
      if (handoffFile?.text) {
        const hexMatches = handoffFile.text.match(/\b[0-9a-f]{40}\b/gi) ?? [];
        for (const h of hexMatches.slice(0, 6)) {
          if (!compareCommits.includes(h.toLowerCase())) compareCommits.push(h.toLowerCase());
        }
      }
    }
    gitDetails = inspectProjectGitDetails(realRootPath, { treeSubpaths, compareCommits });
    worktree = gitDetails.worktree;
    if (worktree.isGitRepo && worktree.error) {
      throw new ScopeSecurityError('git_worktree_unreadable', `Git 工作树不可读：${worktree.error}`);
    }
  } else {
    worktree = nonGitWorktree('git_not_authorized');
  }

  const fileSig = files
    .map((f) => `${f.meta.relativePath}:${f.meta.exists ? '1' : '0'}:${f.meta.readable ? '1' : '0'}:${f.meta.sha256 ?? f.meta.errorCode ?? 'none'}`)
    .join('\n');
  const mappingSig = JSON.stringify(scopeConfig.manualMappings ?? []);
  const gitSig = scopeConfig.permissions.allowGit && worktree.isGitRepo
    ? [
        worktree.detached ? 'detached' : `branch:${worktree.branch ?? ''}`,
        worktree.head ?? 'initial',
        worktree.statusDigest,
        gitDetails?.trackingRef ? `${gitDetails.trackingRef.refName}@${gitDetails.trackingRef.oid}` : 'no-track',
        JSON.stringify(gitDetails?.treeHashes ?? {}),
      ].join('|')
    : `no-git:${scopeConfig.permissions.allowGit ? 'non-repo' : 'unauth'}`;

  const fingerprint = sha256(
    [scopeConfig.profile, fileSig, mappingSig, gitSig, 'p2.1a-v1'].join('\n---\n'),
  );

  return {
    fingerprint,
    scopeConfig: {
      ...scopeConfig,
      allowedPaths,
      manualMappings: sanitizeManualMappings(scopeConfig.manualMappings, allowedPaths),
    },
    files,
    sourceDigests,
    worktree,
    gitDetails,
  };
}

/**
 * Atomic double-read consistency check for P2.1-A read-only projects.
 * Rejects mid-write shifts, half-writes, symlinks, hardlinks, and corrupted/unsafe Git configs
 * without publishing mixed snapshots.
 */
export function readProjectScopeDoubleCheck(
  rootPath: string,
  realRootPath: string,
  scopeConfig: ProjectScopeConfig,
): { ok: true; batch: ProjectReadBatch } | { ok: false; reason: string } {
  try {
    const a = readProjectOnce(rootPath, realRootPath, scopeConfig);
    const b = readProjectOnce(rootPath, realRootPath, scopeConfig);
    if (
      a.fingerprint !== b.fingerprint ||
      a.worktree.head !== b.worktree.head ||
      a.worktree.branch !== b.worktree.branch ||
      a.worktree.statusDigest !== b.worktree.statusDigest
    ) {
      return { ok: false, reason: 'inconsistent_read' };
    }
    return { ok: true, batch: b };
  } catch (err) {
    if (err instanceof ScopeSecurityError) {
      return { ok: false, reason: `${err.code}: ${err.message}` };
    }
    if (err instanceof Error) {
      return { ok: false, reason: err.message };
    }
    throw err;
  }
}
