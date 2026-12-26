import { lstatSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { extractMarkdownHeadings, parseMarkdownDocument } from './markdown.js';
import {
  emptyNonGitWorktree,
  inspectBoundedFileInScope,
  inspectGitWorktree,
  readBoundedFileInScope,
  ScopeSecurityError,
  sha256,
  validateAuthorizedRoot,
  verifyRootIntegrity,
} from './scope.js';
import type {
  CandidateDocInfo,
  CapturedFileMeta,
  DocHeadingInfo,
  ManualDocMapping,
  ProjectScopeConfig,
  ProjectScopePreview,
  WorktreeIdentity,
} from './types.js';

export const MAX_PROJECT_DOC_BYTES = 512 * 1024; // 512 KiB per tracked Markdown/text file
export const MAX_ALLOWED_PROJECT_PATHS = 32;
const MAX_CANDIDATE_DOCS = 64;
const SCAN_SUBDIRS = ['', 'docs', 'docs/adr', 'adr', 'plans', 'design', '.github'];
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', '.venv', '__pycache__']);

const HIGH_PRIORITY_DOCS = new Set([
  'README.md',
  'CHANGELOG.md',
  'TODO.md',
  'ROADMAP.md',
  'AGENTS.md',
  'docs/CURRENT_HANDOFF.md',
  'docs/PROJECT_VISION.md',
  'docs/PROJECT_MEMORY.md',
  'docs/ARCHITECTURE.md',
  'docs/design.md',
]);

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
  const seen = new Map<string, string>();
  for (const raw of paths) {
    const norm = normalizeRelativePath(raw);
    const dedupKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!seen.has(dedupKey)) seen.set(dedupKey, norm);
  }
  const unique = [...seen.values()];
  if (unique.length > MAX_ALLOWED_PROJECT_PATHS) {
    throw new ScopeSecurityError(
      'too_many_project_paths',
      `跟踪文件数量超出上限（最多 ${MAX_ALLOWED_PROJECT_PATHS} 份）`,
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

function listSafeDocsInSubdir(realRootPath: string, subdir: string): string[] {
  let dir = realRootPath;
  try {
    for (const segment of subdir.split('/').filter(Boolean)) {
      dir = join(dir, segment);
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return [];
    }
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(md|markdown|txt)$/i.test(entry.name))
      .map((entry) => (subdir ? `${subdir}/${entry.name}` : entry.name));
  } catch {
    return [];
  }
}

function listSafeChildSubdirs(realRootPath: string, parentSubdir: string): string[] {
  let dir = realRootPath;
  try {
    for (const segment of parentSubdir.split('/').filter(Boolean)) {
      dir = join(dir, segment);
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return [];
    }
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_SCAN_DIRS.has(entry.name))
      .map((entry) => `${parentSubdir}/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

function describeDocPurpose(relPath: string): { recommended: boolean; purpose: string } {
  const lower = relPath.toLowerCase();
  if (lower === 'readme.md') return { recommended: true, purpose: '项目总览与核心说明' };
  if (lower === 'todo.md' || lower === 'roadmap.md') return { recommended: true, purpose: '任务清单与路线规划' };
  if (lower === 'changelog.md') return { recommended: true, purpose: '版本变更记录' };
  if (/handoff/i.test(relPath)) return { recommended: true, purpose: '当前交接、进度与停点' };
  if (/architecture|design/i.test(relPath)) return { recommended: true, purpose: '架构与系统设计文档' };
  if (/vision|memory|decision|adr/i.test(relPath)) return { recommended: true, purpose: '愿景、长期记忆或架构决策 (ADR)' };
  if (/plan|status|spec/i.test(relPath)) return { recommended: true, purpose: '开发计划或状态文档' };
  if (lower === 'agents.md') return { recommended: false, purpose: 'AI/协作约定文档（可选）' };
  return { recommended: false, purpose: '项目 Markdown/文本文档（按需勾选）' };
}

/**
 * Discovers safe Markdown/text documents across common project directories
 * (`README.md`, `CHANGELOG.md`, `TODO.md`, `ROADMAP.md`, `docs/`, `adr/`, `plans/`, `design/`)
 * and extracts real Markdown headings (`CandidateDocInfo.headings`) for dropdown section mapping.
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

  const discoveredSet = new Set<string>();
  const scanDirs = [...SCAN_SUBDIRS, ...listSafeChildSubdirs(realRootPath, 'docs')];
  for (const sub of scanDirs) {
    for (const rel of listSafeDocsInSubdir(realRootPath, sub)) {
      discoveredSet.add(rel);
      if (discoveredSet.size >= MAX_CANDIDATE_DOCS) break;
    }
    if (discoveredSet.size >= MAX_CANDIDATE_DOCS) break;
  }

  const availableDocs: CandidateDocInfo[] = [];
  for (const relPath of discoveredSet) {
    try {
      const { sizeBytes } = inspectBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
      let headings: DocHeadingInfo[] = [];
      if (/\.(md|markdown)$/i.test(relPath)) {
        try {
          const buf = readBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
          if (!buf.includes(0)) {
            headings = extractMarkdownHeadings(buf.toString('utf8'));
          }
        } catch {
          headings = [];
        }
      }
      const { recommended, purpose } = describeDocPurpose(relPath);
      availableDocs.push({
        relativePath: relPath,
        exists: true,
        sizeBytes,
        headings,
        recommended,
        purpose,
      });
    } catch {
      // Skip symlinks, hardlinks, oversized files, or inaccessible entries safely.
    }
  }

  availableDocs.sort((a, b) => {
    const aPri = HIGH_PRIORITY_DOCS.has(a.relativePath) ? 0 : 1;
    const bPri = HIGH_PRIORITY_DOCS.has(b.relativePath) ? 0 : 1;
    if (aPri !== bPri) return aPri - bPri;
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return a.relativePath.localeCompare(b.relativePath);
  });

  let proposedAllowedPaths = availableDocs
    .filter((d) => d.recommended && d.exists)
    .map((d) => d.relativePath)
    .slice(0, 12);
  if (proposedAllowedPaths.length === 0 && availableDocs.length > 0) {
    proposedAllowedPaths = availableDocs.slice(0, 4).map((d) => d.relativePath);
  }

  return {
    rootPath,
    realRootPath,
    suggestedLabel: directoryHint,
    directoryHint,
    hasGitMarker,
    availableDocs,
    proposedAllowedPaths: validateProjectAllowedPaths(proposedAllowedPaths),
    defaultAllowGit: hasGitMarker,
    defaultAllowRetainHistory: true,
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
  linkedFileDigests: Record<string, string | null>;
  worktree: WorktreeIdentity;
};

function readSingleApprovedFile(
  rootPath: string,
  realRootPath: string,
  relPath: string,
): CapturedProjectFile {
  try {
    const buf = readBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
    if (buf.includes(0)) {
      throw new ScopeSecurityError(
        'half_write_or_binary_corrupt',
        `文件含 NUL 字节，疑似半写或损坏：${relPath}`,
      );
    }
    const text = buf.toString('utf8');
    if (/\.(md|markdown)$/i.test(relPath)) {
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

/**
 * Probes a single authorized path for live-disk snapshot comparison without conflating
 * oversized, binary/NUL, symlink/hardlink, or read errors with actual file deletion.
 */
export function probeLiveTrackedFile(
  rootPath: string,
  realRootPath: string,
  relPath: string,
): CapturedProjectFile {
  try {
    const buf = readBoundedFileInScope(rootPath, realRootPath, relPath, MAX_PROJECT_DOC_BYTES);
    if (buf.includes(0)) {
      return {
        meta: {
          relativePath: relPath,
          exists: true,
          readable: false,
          sha256: null,
          sizeBytes: buf.length,
          errorCode: 'half_write_or_binary_corrupt',
          errorMessage: `文件含 NUL 字节，疑似半写或二进制文件：${relPath}`,
        },
        text: null,
      };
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
      text: buf.toString('utf8'),
    };
  } catch (err) {
    if (err instanceof ScopeSecurityError) {
      if (err.code === 'root_offline' || err.code === 'root_identity_changed') {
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
    return {
      meta: {
        relativePath: relPath,
        exists: true,
        readable: false,
        sha256: null,
        sizeBytes: null,
        errorCode: 'read_error',
        errorMessage: err instanceof Error ? err.message : String(err),
      },
      text: null,
    };
  }
}

export type LinkedFileProbe = {
  relativePath: string;
  readable: boolean;
  sha256: string | null;
  mtimeMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
};

/**
 * Safely hashes decision-linked files inside the authorized root while also recording
 * file mtime and exact readability error codes so baseline snapshot binding and strict
 * reconfirmation can verify evidence without silent fallbacks.
 */
export function probeLinkedFilesInScope(
  rootPath: string,
  realRootPath: string,
  relPaths: string[],
): Record<string, LinkedFileProbe> {
  const result: Record<string, LinkedFileProbe> = {};
  for (const raw of relPaths) {
    let norm: string;
    try {
      norm = normalizeRelativePath(raw);
    } catch {
      continue;
    }
    try {
      const { targetReal } = inspectBoundedFileInScope(rootPath, realRootPath, norm, MAX_PROJECT_DOC_BYTES);
      const buf = readBoundedFileInScope(rootPath, realRootPath, norm, MAX_PROJECT_DOC_BYTES);
      if (buf.includes(0)) {
        result[norm] = {
          relativePath: norm,
          readable: false,
          sha256: null,
          mtimeMs: null,
          errorCode: 'half_write_or_binary_corrupt',
          errorMessage: `文件含 NUL 字节，不可作为文本证据：${norm}`,
        };
        continue;
      }
      const mtimeMs = statSync(targetReal).mtimeMs;
      result[norm] = {
        relativePath: norm,
        readable: true,
        sha256: sha256(buf),
        mtimeMs,
        errorCode: null,
        errorMessage: null,
      };
    } catch (err) {
      if (err instanceof ScopeSecurityError) {
        result[norm] = {
          relativePath: norm,
          readable: false,
          sha256: null,
          mtimeMs: null,
          errorCode: err.code,
          errorMessage: err.message,
        };
      } else {
        result[norm] = {
          relativePath: norm,
          readable: false,
          sha256: null,
          mtimeMs: null,
          errorCode: 'read_error',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }
  return result;
}

/**
 * Safely hashes an arbitrary decision-linked repository file (source code or doc)
 * inside the authorized root so TraceDesk can flag engineering decisions for revisit
 * when linked files change.
 */
export function hashLinkedFilesInScope(
  rootPath: string,
  realRootPath: string,
  relPaths: string[],
  existingDigests?: Record<string, string | null>,
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const raw of relPaths) {
    let norm: string;
    try {
      norm = normalizeRelativePath(raw);
    } catch {
      continue;
    }
    if (existingDigests && norm in existingDigests) {
      result[norm] = existingDigests[norm];
      continue;
    }
    try {
      const buf = readBoundedFileInScope(rootPath, realRootPath, norm, MAX_PROJECT_DOC_BYTES);
      result[norm] = sha256(buf);
    } catch {
      result[norm] = null;
    }
  }
  return result;
}

function readProjectOnce(
  rootPath: string,
  realRootPath: string,
  scopeConfig: ProjectScopeConfig,
  extraLinkedFiles: string[],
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

  const linkedFileDigests = hashLinkedFilesInScope(rootPath, realRootPath, extraLinkedFiles, sourceDigests);

  let worktree: WorktreeIdentity;
  if (scopeConfig.allowGit) {
    worktree = inspectGitWorktree(realRootPath);
    if (worktree.isGitRepo && worktree.error) {
      throw new ScopeSecurityError('git_worktree_unreadable', `Git 工作树不可读：${worktree.error}`);
    }
  } else {
    worktree = emptyNonGitWorktree('git_not_authorized');
  }

  const fileSig = files
    .map(
      (f) =>
        `${f.meta.relativePath}:${f.meta.exists ? '1' : '0'}:${f.meta.readable ? '1' : '0'}:${f.meta.sha256 ?? f.meta.errorCode ?? 'none'}`,
    )
    .join('\n');
  const mappingSig = JSON.stringify(scopeConfig.manualMappings ?? []);
  // Only include extra linked files that are NOT already tracked in sourceDigests
  // so transitioning a tracked-doc decision out of active never creates spurious empty snapshots.
  const linkedSig = Object.entries(linkedFileDigests)
    .filter(([k]) => !(k in sourceDigests))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v ?? 'missing'}`)
    .join('\n');
  const gitSig =
    scopeConfig.allowGit && worktree.isGitRepo
      ? [
          worktree.detached ? 'detached' : `branch:${worktree.branch ?? ''}`,
          worktree.head ?? 'initial',
          worktree.statusDigest,
          `${worktree.upstreamRef ?? ''}:${worktree.aheadCount ?? ''}:${worktree.behindCount ?? ''}`,
        ].join('|')
      : `no-git:${scopeConfig.allowGit ? 'non-repo' : 'unauth'}`;

  const fingerprint = sha256([fileSig, mappingSig, linkedSig, gitSig, 'universal-v1'].join('\n---\n'));

  return {
    fingerprint,
    scopeConfig: {
      ...scopeConfig,
      allowedPaths,
      manualMappings: sanitizeManualMappings(scopeConfig.manualMappings, allowedPaths),
    },
    files,
    sourceDigests,
    linkedFileDigests,
    worktree,
  };
}

/**
 * Atomic double-read consistency check for local projects.
 * Rejects mid-write shifts, half-writes, symlinks, hardlinks, and unsafe Git configs.
 */
export function readProjectScopeDoubleCheck(
  rootPath: string,
  realRootPath: string,
  scopeConfig: ProjectScopeConfig,
  extraLinkedFiles: string[] = [],
): { ok: true; batch: ProjectReadBatch } | { ok: false; reason: string } {
  try {
    const a = readProjectOnce(rootPath, realRootPath, scopeConfig, extraLinkedFiles);
    const b = readProjectOnce(rootPath, realRootPath, scopeConfig, extraLinkedFiles);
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
