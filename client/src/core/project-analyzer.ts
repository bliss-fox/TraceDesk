import { basename } from 'node:path';
import {
  excerptLines,
  parseMarkdownDocument,
  stripMarkdownFormatting,
  type MarkdownSection,
  type ParsedMarkdown,
} from './markdown.js';
import type { CapturedProjectFile, ProjectReadBatch } from './project-scope.js';
import { computeUnifiedLineDiff } from './text-diff.js';
import type {
  AnalyzedDocSummary,
  CapturedFileMeta,
  DocChecklistItem,
  EvidenceCitation,
  FileDiffSideStatus,
  FileTextDiff,
  ManualMappingRole,
  MappedSectionExtract,
  ProjectGapItem,
  ProjectOverview,
  ProjectSnapshot,
  SnapshotDiffResult,
  WorktreeIdentity,
} from './types.js';

const AUTO_SECTION_PATTERNS: { role: ManualMappingRole; re: RegExp }[] = [
  { role: 'status', re: /^(当前状态|项目状态|状态|current\s+status|status|overview|summary)$/i },
  { role: 'tasks', re: /^(待办|任务|开发计划|计划|todo|tasks?|roadmap|backlog|milestones?)$/i },
  { role: 'next_step', re: /^(下一步|下一项|后续|next\s+steps?|upcoming|action\s+items?)$/i },
  { role: 'stop_points', re: /^(停点|阻塞|风险|限制|已知问题|stop\s+points?|blockers?|risks?|known\s+issues?|limits?)$/i },
  { role: 'evidence', re: /^(依据|验证|测试|核对|evidence|verification|testing|decisions?|adr)$/i },
];

function makeCitation(
  file: CapturedProjectFile,
  parsed: ParsedMarkdown | null,
  locator: string,
  lineStart: number | null,
  lineEnd: number | null,
  fallbackExcerpt = '',
): EvidenceCitation {
  let excerpt = fallbackExcerpt;
  if (!excerpt && parsed && lineStart !== null) {
    excerpt = excerptLines(parsed.lines, lineStart, lineEnd ?? lineStart);
  }
  return {
    relativePath: file.meta.relativePath,
    locator,
    lineStart,
    lineEnd: lineEnd ?? lineStart,
    excerpt,
    fileSha256: file.meta.sha256,
  };
}

function findSectionByHeading(doc: ParsedMarkdown, sectionHeading: string | null): MarkdownSection | null {
  if (!sectionHeading) {
    return doc.sections.find((s) => s.level >= 1) ?? doc.sections[0] ?? null;
  }
  const target = sectionHeading.trim().toLowerCase();
  const exact = doc.sections.find(
    (s) => stripMarkdownFormatting(s.title).toLowerCase() === target || s.title.trim().toLowerCase() === target,
  );
  if (exact) return exact;
  return (
    doc.sections.find(
      (s) =>
        stripMarkdownFormatting(s.title).toLowerCase().includes(target) ||
        (s.anchorId && s.anchorId.toLowerCase() === target),
    ) ?? null
  );
}

function extractSectionSummary(
  file: CapturedProjectFile,
  parsed: ParsedMarkdown,
  sec: MarkdownSection,
  role: ManualMappingRole,
  autoDetected: boolean,
): MappedSectionExtract {
  const items: string[] = [];
  for (const b of sec.bullets) {
    if (items.length >= 12) break;
    const prefix = b.checkbox === 'checked' ? '[x] ' : b.checkbox === 'unchecked' ? '[ ] ' : '';
    items.push(`${prefix}${b.cleanText}`);
  }
  if (items.length === 0) {
    for (const p of sec.paragraphs.slice(0, 4)) {
      items.push(stripMarkdownFormatting(p.text));
    }
  }
  const excerpt = excerptLines(
    parsed.lines,
    sec.lineStart,
    Math.min(sec.lineEnd, sec.lineStart + 6),
    260,
  );
  const sectionTitle = stripMarkdownFormatting(sec.title) || basename(file.meta.relativePath);
  return {
    role,
    relativePath: file.meta.relativePath,
    sectionTitle,
    autoDetected,
    items,
    excerpt,
    citation: makeCitation(file, parsed, sectionTitle, sec.lineStart, sec.lineEnd, excerpt),
  };
}

/**
 * Universal Markdown + Git project analyzer.
 * Zero project-specific hardcoded regexes — works identically for any local repository.
 */
export function analyzeProjectBatch(batch: ProjectReadBatch, projectName: string): ProjectOverview {
  const docs: AnalyzedDocSummary[] = [];
  const checklists: DocChecklistItem[] = [];
  const mappedSections: MappedSectionExtract[] = [];
  const gaps: ProjectGapItem[] = [];

  const parsedMap = new Map<string, { file: CapturedProjectFile; parsed: ParsedMarkdown }>();

  for (const file of batch.files) {
    if (!file.meta.exists) {
      gaps.push({
        kind: 'missing_file',
        severity: 'warn',
        title: `跟踪文件缺失：${file.meta.relativePath}`,
        detail: file.meta.errorMessage ?? '磁盘上未找到该文件，可能已移动或删除。',
        relativePath: file.meta.relativePath,
      });
      continue;
    }
    if (!file.meta.readable || file.text === null) {
      gaps.push({
        kind: 'read_failure',
        severity: 'error',
        title: `文件不可读取：${file.meta.relativePath}`,
        detail: file.meta.errorMessage ?? file.meta.errorCode ?? '读取失败',
        relativePath: file.meta.relativePath,
      });
      continue;
    }

    const parsed = parseMarkdownDocument(file.text);
    parsedMap.set(file.meta.relativePath, { file, parsed });

    if (parsed.hasUnclosedFence) {
      gaps.push({
        kind: 'unclosed_fence',
        severity: 'warn',
        title: `存在未闭合代码块：${file.meta.relativePath}`,
        detail: `第 ${parsed.unclosedFenceLine} 行开始的代码块未闭合，部分段落可能未参与解析。`,
        relativePath: file.meta.relativePath,
      });
    }

    const headings = parsed.sections
      .filter((s) => s.level >= 1 && s.level <= 3 && s.title.trim().length > 0)
      .slice(0, 40)
      .map((s) => ({
        level: s.level,
        title: stripMarkdownFormatting(s.title),
        line: s.lineStart,
      }));

    const h1 = headings.find((h) => h.level === 1);
    const title = h1 ? h1.title : basename(file.meta.relativePath);

    let docCheckTotal = 0;
    let docCheckDone = 0;
    for (const sec of parsed.sections) {
      const secTitle = stripMarkdownFormatting(sec.title) || title;
      for (const b of sec.bullets) {
        if (!b.checkbox) continue;
        docCheckTotal++;
        const checked = b.checkbox === 'checked';
        if (checked) docCheckDone++;
        checklists.push({
          id: `${file.meta.relativePath}:${b.line}`,
          relativePath: file.meta.relativePath,
          sectionTitle: secTitle,
          line: b.line,
          checked,
          text: b.cleanText,
          citation: makeCitation(file, parsed, `${secTitle} (L${b.line})`, b.line, b.line, b.cleanText),
        });
      }
    }

    const firstPara = parsed.sections.flatMap((s) => s.paragraphs)[0];
    const excerpt = firstPara
      ? stripMarkdownFormatting(firstPara.text).slice(0, 200)
      : excerptLines(parsed.lines, 1, Math.min(4, parsed.lines.length), 200);

    docs.push({
      relativePath: file.meta.relativePath,
      title,
      lineCount: parsed.lines.length,
      sizeBytes: file.meta.sizeBytes ?? Buffer.byteLength(file.text, 'utf8'),
      sha256: file.meta.sha256,
      headings,
      checklistTotal: docCheckTotal,
      checklistDone: docCheckDone,
      excerpt,
    });
  }

  // 1. User-configured manual mappings first
  const mappedRoleKeys = new Set<string>();
  for (const mapping of batch.scopeConfig.manualMappings) {
    const entry = parsedMap.get(mapping.relativePath);
    if (!entry) continue;
    const sec = findSectionByHeading(entry.parsed, mapping.sectionHeading);
    if (!sec) {
      gaps.push({
        kind: 'missing_file',
        severity: 'info',
        title: `映射章节未找到：${mapping.relativePath}`,
        detail: `未在文档中找到标题「${mapping.sectionHeading ?? '(首章节)'}」，请在范围配置中重新选择下拉标题。`,
        relativePath: mapping.relativePath,
      });
      continue;
    }
    mappedSections.push(extractSectionSummary(entry.file, entry.parsed, sec, mapping.role, false));
    mappedRoleKeys.add(mapping.role);
  }

  // 2. Smart universal auto-detection for unmapped roles
  for (const { file, parsed } of parsedMap.values()) {
    for (const sec of parsed.sections) {
      if (sec.level === 0 || !sec.title.trim()) continue;
      const cleanHeading = stripMarkdownFormatting(sec.title);
      for (const { role, re } of AUTO_SECTION_PATTERNS) {
        if (mappedRoleKeys.has(role)) continue;
        if (re.test(cleanHeading) && (sec.bullets.length > 0 || sec.paragraphs.length > 0)) {
          mappedSections.push(extractSectionSummary(file, parsed, sec, role, true));
          mappedRoleKeys.add(role);
          break;
        }
      }
    }
  }

  if (batch.scopeConfig.allowGit && batch.worktree.isGitRepo && batch.worktree.error) {
    gaps.push({
      kind: 'git_error',
      severity: 'error',
      title: 'Git 工作树读取异常',
      detail: batch.worktree.error,
    });
  }

  const checklistTotal = checklists.length;
  const checklistDone = checklists.filter((c) => c.checked).length;
  const hasErrors = gaps.some((g) => g.severity === 'error');

  return {
    projectName,
    analyzedAt: new Date().toISOString(),
    trackedFiles: batch.files.map((f) => f.meta),
    docs,
    checklists,
    mappedSections,
    gaps,
    checklistTotal,
    checklistDone,
    hasErrors,
  };
}

type ResolvedSide = {
  status: FileDiffSideStatus;
  sha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
};

function resolveSnapshotSide(
  snapshot: ProjectSnapshot | null,
  relPath: string,
  trackedMap: Map<string, CapturedFileMeta>,
): ResolvedSide {
  if (!snapshot) {
    return { status: 'missing', sha256: null, errorCode: null, errorMessage: null };
  }
  const meta = trackedMap.get(relPath);
  if (meta) {
    if (meta.readable && meta.sha256) {
      return { status: 'readable', sha256: meta.sha256, errorCode: null, errorMessage: null };
    }
    if (!meta.exists && meta.errorCode === 'file_missing') {
      return {
        status: 'missing',
        sha256: null,
        errorCode: 'file_missing',
        errorMessage: meta.errorMessage,
      };
    }
    return {
      status: 'unreadable',
      sha256: null,
      errorCode: meta.errorCode ?? 'read_failure',
      errorMessage: meta.errorMessage,
    };
  }

  const hasScopeMetadata = snapshot.overview.trackedFiles.length > 0;
  if (relPath in snapshot.sourceDigests) {
    const sha = snapshot.sourceDigests[relPath] ?? null;
    if (sha) {
      return { status: 'readable', sha256: sha, errorCode: null, errorMessage: null };
    }
    return {
      status: 'ambiguous',
      sha256: null,
      errorCode: 'missing_read_metadata',
      errorMessage: null,
    };
  }
  if (hasScopeMetadata) {
    return { status: 'excluded', sha256: null, errorCode: 'out_of_scope', errorMessage: null };
  }
  return {
    status: 'ambiguous',
    sha256: null,
    errorCode: 'missing_scope_metadata',
    errorMessage: null,
  };
}

function resolveLiveSide(
  relPath: string,
  liveFilesMap: Map<string, CapturedFileMeta> | null,
  liveAllowedSet: Set<string> | null,
  liveDigests: Record<string, string | null>,
): ResolvedSide {
  if (liveAllowedSet && !liveAllowedSet.has(relPath)) {
    return { status: 'excluded', sha256: null, errorCode: 'out_of_scope', errorMessage: null };
  }
  if (liveFilesMap) {
    const meta = liveFilesMap.get(relPath);
    if (!meta) {
      return { status: 'excluded', sha256: null, errorCode: 'out_of_scope', errorMessage: null };
    }
    if (meta.readable && meta.sha256) {
      return { status: 'readable', sha256: meta.sha256, errorCode: null, errorMessage: null };
    }
    if (!meta.exists && meta.errorCode === 'file_missing') {
      return {
        status: 'missing',
        sha256: null,
        errorCode: 'file_missing',
        errorMessage: meta.errorMessage,
      };
    }
    return {
      status: 'unreadable',
      sha256: null,
      errorCode: meta.errorCode ?? 'read_failure',
      errorMessage: meta.errorMessage,
    };
  }
  if (!(relPath in liveDigests)) {
    return { status: 'excluded', sha256: null, errorCode: 'out_of_scope', errorMessage: null };
  }
  const sha = liveDigests[relPath] ?? null;
  if (sha) {
    return { status: 'readable', sha256: sha, errorCode: null, errorMessage: null };
  }
  return {
    status: 'ambiguous',
    sha256: null,
    errorCode: 'missing_read_metadata',
    errorMessage: null,
  };
}

/**
 * Computes a complete snapshot-to-snapshot (or snapshot-to-live-disk) line-by-line diff.
 * Distinguishes confirmed in-scope deletion from scope exclusion, unreadable files, and
 * ambiguous legacy metadata so non-deletion states never inflate `removedCount`.
 */
export function buildSnapshotDiff(input: {
  beforeSnapshot: ProjectSnapshot | null;
  afterSnapshot: ProjectSnapshot | null;
  beforeBlobs: Record<string, string>;
  afterBlobs: Record<string, string>;
  liveDigests?: Record<string, string | null>;
  liveFiles?: CapturedFileMeta[];
  liveAllowedPaths?: string[];
  liveWorktree?: WorktreeIdentity | null;
}): SnapshotDiffResult {
  const comparingWithLive = input.afterSnapshot === null;
  const beforeTrackedMap = new Map(
    (input.beforeSnapshot?.overview.trackedFiles ?? []).map((m) => [m.relativePath, m]),
  );
  const afterTrackedMap = new Map(
    (input.afterSnapshot?.overview.trackedFiles ?? []).map((m) => [m.relativePath, m]),
  );
  const liveFilesMap = input.liveFiles
    ? new Map(input.liveFiles.map((m) => [m.relativePath, m]))
    : null;
  const liveAllowedSet = input.liveAllowedPaths ? new Set(input.liveAllowedPaths) : null;
  const liveDigests = input.liveDigests ?? {};

  const allPaths = [
    ...new Set([
      ...Object.keys(input.beforeSnapshot?.sourceDigests ?? {}),
      ...beforeTrackedMap.keys(),
      ...Object.keys(input.afterSnapshot?.sourceDigests ?? {}),
      ...afterTrackedMap.keys(),
      ...Object.keys(liveDigests),
      ...(input.liveFiles?.map((m) => m.relativePath) ?? []),
    ]),
  ].sort();

  const files: FileTextDiff[] = [];
  let addedCount = 0;
  let modifiedCount = 0;
  let removedCount = 0;
  let excludedCount = 0;
  let unreadableCount = 0;
  let ambiguousCount = 0;

  for (const relPath of allPaths) {
    const beforeSide = resolveSnapshotSide(input.beforeSnapshot, relPath, beforeTrackedMap);
    const afterSide = comparingWithLive
      ? resolveLiveSide(relPath, liveFilesMap, liveAllowedSet, liveDigests)
      : resolveSnapshotSide(input.afterSnapshot, relPath, afterTrackedMap);

    const beforeSha = beforeSide.sha256;
    const afterSha = afterSide.sha256;

    if (beforeSide.status === 'readable' && afterSide.status === 'readable') {
      if (beforeSha === afterSha) continue;
      modifiedCount++;
      const beforeText = relPath in input.beforeBlobs ? input.beforeBlobs[relPath] : null;
      const afterText = relPath in input.afterBlobs ? input.afterBlobs[relPath] : null;
      if (beforeText === null || afterText === null) {
        files.push({
          relativePath: relPath,
          changeType: 'modified',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: null,
          beforeSha256: beforeSha,
          afterSha256: afterSha,
          addedLines: 0,
          removedLines: 0,
          truncated: false,
          note: '缺少其中一侧正文快照（可能关闭了保留正文历史），仅展示摘要变更。',
          hunks: [],
        });
      } else {
        const diff = computeUnifiedLineDiff(beforeText, afterText);
        const note =
          diff.note ??
          (diff.hunks.length === 0 ? '仅换行符、BOM 或文件末尾空行发生变化（正文行内容一致）。' : null);
        files.push({
          relativePath: relPath,
          changeType: 'modified',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: null,
          beforeSha256: beforeSha,
          afterSha256: afterSha,
          addedLines: diff.addedLines,
          removedLines: diff.removedLines,
          truncated: diff.truncated,
          note,
          hunks: diff.hunks,
        });
      }
      continue;
    }

    if (afterSide.status === 'readable') {
      addedCount++;
      const afterText = relPath in input.afterBlobs ? input.afterBlobs[relPath] : null;
      const priorContext =
        beforeSide.status === 'excluded'
          ? '此前未纳入跟踪范围，现已可读。'
          : beforeSide.status === 'unreadable'
            ? `此前不可读（${beforeSide.errorCode ?? 'read_failure'}），现已可读。`
            : beforeSide.status === 'ambiguous'
              ? '此前历史记录缺少读取状态，现已可读。'
              : null;
      if (afterText === null) {
        files.push({
          relativePath: relPath,
          changeType: 'added',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: null,
          beforeSha256: null,
          afterSha256: afterSha,
          addedLines: 0,
          removedLines: 0,
          truncated: false,
          note: priorContext ? `${priorContext} 未保留历史正文，仅记录摘要。` : '未保留历史正文，仅记录新增摘要。',
          hunks: [],
        });
      } else {
        const diff = computeUnifiedLineDiff('', afterText);
        files.push({
          relativePath: relPath,
          changeType: 'added',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: null,
          beforeSha256: null,
          afterSha256: afterSha,
          addedLines: diff.addedLines,
          removedLines: diff.removedLines,
          truncated: diff.truncated,
          note: diff.note ?? priorContext,
          hunks: diff.hunks,
        });
      }
      continue;
    }

    // Only confirmed in-scope absence (`afterSide.status === 'missing'`) reports deletion.
    if (
      afterSide.status === 'missing' &&
      (beforeSide.status === 'readable' || beforeSide.status === 'unreadable')
    ) {
      removedCount++;
      const beforeText = relPath in input.beforeBlobs ? input.beforeBlobs[relPath] : null;
      if (beforeText === null) {
        files.push({
          relativePath: relPath,
          changeType: 'removed',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: afterSide.errorCode,
          beforeSha256: beforeSha,
          afterSha256: null,
          addedLines: 0,
          removedLines: 0,
          truncated: false,
          note: '已在授权跟踪范围内确认文件不存在（未保留旧正文，仅记录删除）。',
          hunks: [],
        });
      } else {
        const diff = computeUnifiedLineDiff(beforeText, '');
        files.push({
          relativePath: relPath,
          changeType: 'removed',
          beforeStatus: beforeSide.status,
          afterStatus: afterSide.status,
          afterErrorCode: afterSide.errorCode,
          beforeSha256: beforeSha,
          afterSha256: null,
          addedLines: diff.addedLines,
          removedLines: diff.removedLines,
          truncated: diff.truncated,
          note: diff.note,
          hunks: diff.hunks,
        });
      }
      continue;
    }

    if (
      afterSide.status === 'excluded' &&
      (beforeSide.status === 'readable' || beforeSide.status === 'unreadable')
    ) {
      excludedCount++;
      files.push({
        relativePath: relPath,
        changeType: 'excluded',
        beforeStatus: beforeSide.status,
        afterStatus: afterSide.status,
        afterErrorCode: 'out_of_scope',
        beforeSha256: beforeSha,
        afterSha256: null,
        addedLines: 0,
        removedLines: 0,
        truncated: false,
        note: '该文件已移出跟踪范围（未探测磁盘状态，不计为已删除）。',
        hunks: [],
      });
      continue;
    }

    if (
      afterSide.status === 'unreadable' &&
      (beforeSide.status !== 'unreadable' || beforeSide.errorCode !== afterSide.errorCode)
    ) {
      unreadableCount++;
      const detail = afterSide.errorMessage || afterSide.errorCode || 'read_failure';
      files.push({
        relativePath: relPath,
        changeType: 'unreadable',
        beforeStatus: beforeSide.status,
        afterStatus: afterSide.status,
        afterErrorCode: afterSide.errorCode,
        beforeSha256: beforeSha,
        afterSha256: null,
        addedLines: 0,
        removedLines: 0,
        truncated: false,
        note: `当前版本不可读（${detail}），证据缺失，不计为文件删除。`,
        hunks: [],
      });
      continue;
    }

    if (afterSide.status === 'ambiguous' && beforeSide.status === 'readable') {
      ambiguousCount++;
      files.push({
        relativePath: relPath,
        changeType: 'ambiguous',
        beforeStatus: beforeSide.status,
        afterStatus: afterSide.status,
        afterErrorCode: afterSide.errorCode,
        beforeSha256: beforeSha,
        afterSha256: null,
        addedLines: 0,
        removedLines: 0,
        truncated: false,
        note: '历史快照缺少范围或读取状态记录，无法确认该文件是已删除、已排除还是读取失败（不计为已删除）。',
        hunks: [],
      });
    }
  }

  return {
    beforeSnapshotId: input.beforeSnapshot?.id ?? null,
    afterSnapshotId: input.afterSnapshot?.id ?? null,
    comparingWithLive,
    beforeLabel: input.beforeSnapshot ? `快照 #${input.beforeSnapshot.id}` : '初始基线（空）',
    afterLabel: input.afterSnapshot ? `快照 #${input.afterSnapshot.id}` : '当前磁盘工作副本',
    beforeHead: input.beforeSnapshot?.worktree.head ?? null,
    afterHead: input.afterSnapshot?.worktree.head ?? input.liveWorktree?.head ?? null,
    beforeBranch: input.beforeSnapshot?.worktree.branch ?? null,
    afterBranch: input.afterSnapshot?.worktree.branch ?? input.liveWorktree?.branch ?? null,
    addedCount,
    modifiedCount,
    removedCount,
    excludedCount,
    unreadableCount,
    ambiguousCount,
    files,
  };
}
