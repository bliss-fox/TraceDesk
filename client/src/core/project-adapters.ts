import {
  excerptLines,
  findSection,
  getSectionSubtree,
  parseMarkdownDocument,
  stripMarkdownFormatting,
  type MarkdownSection,
  type MarkdownTable,
  type ParsedMarkdown,
} from './markdown.js';
import type { CapturedProjectFile, ProjectReadBatch } from './project-scope.js';
import type {
  EvidenceCitation,
  ProjectConfirmationPrompt,
  ProjectGapItem,
  ProjectItemStatus,
  ProjectLocalObservation,
  ProjectNextStep,
  ProjectOverview,
  ProjectSnapshot,
  ProjectSnapshotDiff,
  ProjectStopPoint,
  ProjectTaskItem,
  ProjectVersionContext,
  SourceClass,
  StageRowSummary,
  VersionIdentityClaim,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function getFile(batch: ProjectReadBatch, relPath: string): CapturedProjectFile | null {
  return batch.files.find((f) => f.meta.relativePath === relPath) ?? null;
}

function makeCitation(
  file: CapturedProjectFile | null,
  parsed: ParsedMarkdown | null,
  locator: string,
  lineStart: number | null,
  lineEnd: number | null,
  origin: EvidenceCitation['origin'] = 'project_record',
  derivationReason: string | null = null,
  customExcerpt?: string,
): EvidenceCitation {
  const excerpt =
    customExcerpt ??
    (parsed && lineStart !== null
      ? excerptLines(parsed.lines, lineStart, lineEnd ?? lineStart)
      : '');
  return {
    origin,
    relativePath: file?.meta.relativePath ?? null,
    fileSha256: file?.meta.sha256 ?? null,
    locator,
    lineStart,
    lineEnd: lineEnd ?? lineStart,
    excerpt,
    derivationReason,
  };
}

function buildVersionContext(batch: ProjectReadBatch): ProjectVersionContext {
  const { worktree, gitDetails, scopeConfig } = batch;
  const gitAuthorized = scopeConfig.permissions.allowGit;
  const samplingMode =
    gitAuthorized && worktree.isGitRepo ? 'git_and_files' : 'file_snapshot_only';

  let branchScopeLabel: string;
  if (!gitAuthorized) {
    branchScopeLabel = '未授权 Git（纯文件快照模式）';
  } else if (!worktree.isGitRepo) {
    branchScopeLabel = '非 Git 目录（纯文件快照模式）';
  } else if (worktree.detached) {
    branchScopeLabel = `分离头指针 (${worktree.head?.slice(0, 7) ?? 'unknown'})`;
  } else if (worktree.branch === 'main' || worktree.branch === 'master') {
    branchScopeLabel = `主线分支 ${worktree.branch}`;
  } else {
    branchScopeLabel = `开发分支 ${worktree.branch ?? 'unknown'}（与主线分开标示）`;
  }

  const identities: VersionIdentityClaim[] = [];
  if (samplingMode === 'git_and_files') {
    identities.push({
      role: 'reading_version',
      label: '当前本机阅读版本',
      value: `${worktree.head ?? '(initial)'}${worktree.dirty ? ' (含未提交修改)' : ''}`,
      origin: 'local_observation',
      note: `${branchScopeLabel}；未提交状态：暂存 ${worktree.stagedCount} / 未暂存 ${worktree.unstagedCount} / 未跟踪 ${worktree.untrackedCount}`,
      citation: null,
    });
    if (gitDetails?.trackingRef) {
      identities.push({
        role: 'tracking_ref',
        label: '本机跟踪引用（未联网核对远端）',
        value: `${gitDetails.trackingRef.refName} @ ${gitDetails.trackingRef.oid}`,
        origin: 'local_observation',
        note: '仅读取本机已存跟踪引用，离线模式下不宣称与远端同步。',
        citation: null,
      });
    }
  } else {
    identities.push({
      role: 'reading_version',
      label: '当前文件快照指纹',
      value: `file-snapshot:${batch.fingerprint.slice(0, 16)}`,
      origin: 'local_observation',
      note: branchScopeLabel,
      citation: null,
    });
  }

  return {
    samplingMode,
    gitAuthorized,
    localHead: samplingMode === 'git_and_files' ? worktree.head : null,
    branch: samplingMode === 'git_and_files' ? worktree.branch : null,
    detached: samplingMode === 'git_and_files' ? worktree.detached : false,
    branchScopeLabel,
    worktreeDirty: samplingMode === 'git_and_files' ? worktree.dirty : false,
    worktreeStatusDigest: worktree.statusDigest,
    trackingRef: gitDetails?.trackingRef ?? null,
    remoteSyncStatus: 'not_checked_offline',
    remoteSyncNote: '离线模式未联网核对远端，不宣称本地与远端同步。',
    identities,
    files: batch.files.map((f) => f.meta),
  };
}

function addMissingOrReadFailureGaps(batch: ProjectReadBatch, gaps: ProjectGapItem[]): void {
  for (const f of batch.files) {
    if (!f.meta.exists) {
      gaps.push({
        id: `missing:${f.meta.relativePath}`,
        kind: 'missing_material',
        severity: 'warn',
        title: `授权清单中的文件缺失：${f.meta.relativePath}`,
        reason: f.meta.errorMessage ?? '目标文件当前不存在，未据此猜测缺失内容。',
        origin: 'local_observation',
        citations: [makeCitation(f, null, f.meta.relativePath, null, null, 'local_observation', null, '文件缺失')],
      });
    } else if (!f.meta.readable) {
      gaps.push({
        id: `read_fail:${f.meta.relativePath}`,
        kind: 'read_failure',
        severity: 'blocker',
        title: `文件读取失败：${f.meta.relativePath}`,
        reason: f.meta.errorMessage ?? f.meta.errorCode ?? '读取失败',
        origin: 'local_observation',
        citations: [makeCitation(f, null, f.meta.relativePath, null, null, 'local_observation', null, f.meta.errorMessage ?? '读取失败')],
      });
    }
  }
}

function mapGenesisStatus(raw: string): ProjectItemStatus {
  const s = raw.trim();
  if (s === '未启动') return 'not_started';
  if (s === '开发中') return 'in_progress';
  if (s === '待独立验收') return 'awaiting_verification';
  if (s === '退回') return 'rejected';
  if (s === '通过') return 'passed';
  if (s === '限定放行') return 'limited_scope';
  if (s === '暂缓') return 'deferred';
  return 'ambiguous';
}

const SAFE_GENESIS_REVIEW_HREF_RE = /^reviews\/[A-Za-z0-9._-]+\.md$/;

function requiredIdsForGenesisStage(stageId: string): string[] {
  if (/^M2\.[3456]$/.test(stageId)) return ['创作', '保护'];
  if (stageId === 'M2.2-AI-S1') return ['出口一', '出口二', 'R1', 'R2', 'R3', 'R4'];
  if (stageId === 'M3') return ['亲手创造', '带载运行', '因果对照', '重开再改'];
  return [];
}

function evaluateGenesisProject(
  batch: ProjectReadBatch,
  projectName: string,
  sourceClass: SourceClass,
): ProjectOverview {
  const checkedAt = nowIso();
  const versionContext = buildVersionContext(batch);
  const gaps: ProjectGapItem[] = [];
  const localObservations: ProjectLocalObservation[] = [];
  const currentTasks: ProjectTaskItem[] = [];
  const nextSteps: ProjectNextStep[] = [];
  const stopPoints: ProjectStopPoint[] = [];
  const confirmationPrompts: ProjectConfirmationPrompt[] = [];

  addMissingOrReadFailureGaps(batch, gaps);

  const archFile = getFile(batch, 'docs/ARCHITECTURE.md');
  const handoffFile = getFile(batch, 'docs/CURRENT_HANDOFF.md');
  const roadmapFile = getFile(batch, 'docs/GENESIS_ROADMAP.md');
  const m22File = getFile(batch, 'docs/M2_2_RELEASE.md');
  const decisionsFile = getFile(batch, 'docs/DECISIONS.md');

  const archDoc = archFile?.text ? parseMarkdownDocument(archFile.text) : null;
  const handoffDoc = handoffFile?.text ? parseMarkdownDocument(handoffFile.text) : null;
  const roadmapDoc = roadmapFile?.text ? parseMarkdownDocument(roadmapFile.text) : null;
  const m22Doc = m22File?.text ? parseMarkdownDocument(m22File.text) : null;
  const decisionsDoc = decisionsFile?.text ? parseMarkdownDocument(decisionsFile.text) : null;

  let hasBlockingConflict = false;
  let promotionBlockedReason: string | null = null;

  // 1. Parse authoritative #genesis-release block ONLY (strictly excludes legacy 0.2 workbench!).
  const releaseSection = archDoc
    ? findSection(archDoc, {
        anchorId: 'genesis-release',
        headingPattern: /Genesis\s*阶段放行/i,
        excludeNonAuthoritative: true,
      })
    : null;

  const releaseTable: MarkdownTable | null =
    releaseSection?.tables.find(
      (t) =>
        t.headers.length >= 4 &&
        t.headers[0] === '阶段' &&
        t.headers[1] === '前置阶段' &&
        t.headers[2] === '状态' &&
        t.headers[3] === '独立放行记录',
    ) ?? null;

  if (!archDoc || !releaseSection || !releaseTable) {
    gaps.push({
      id: 'genesis:missing-release-table',
      kind: !archDoc ? 'missing_material' : 'unsupported_structure',
      severity: 'blocker',
      title: '缺少或无法解析 docs/ARCHITECTURE.md#genesis-release 四列阶段放行表',
      reason: '按 Genesis 规则，阶段状态必须以 #genesis-release 四列放行表（阶段 / 前置阶段 / 状态 / 独立放行记录）为权威依据；未从日期、提交号或 PASS 推断进度。',
      origin: 'rule_derivation',
      citations: archFile && archDoc
        ? [makeCitation(archFile, archDoc, 'docs/ARCHITECTURE.md', 1, Math.min(10, archDoc.lines.length), 'rule_derivation', '未找到四列阶段放行表')]
        : [],
    });
    confirmationPrompts.push({
      fieldKey: 'ambiguous_source:genesis_release_table',
      kind: 'ambiguous_source',
      title: '阶段放行表结构漂移或缺失',
      detail: '请确认文档位置或改用手动映射模式指定权威状态段落。',
      boundPaths: ['docs/ARCHITECTURE.md', 'docs/CURRENT_HANDOFF.md'],
      suggestedChoices: [
        { choice: 'undecided', label: '暂不决定' },
        { choice: 'defer', label: '稍后手动映射' },
      ],
    });
    return {
      profile: 'genesis',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: '阶段依据待确认',
        projectWording: '未解析到权威放行表',
        status: 'ambiguous',
        origin: 'rule_derivation',
        summary: '缺少合法的 #genesis-release 四列阶段放行表，停止自动推导阶段进度。',
        stages: [],
        citations: [],
      },
      currentTasks: [],
      noActiveTaskReason: '权威放行表不可解析，暂不推断当前生效任务。',
      nextOwnerRole: {
        value: null,
        display: '未确认（放行表缺失或格式漂移）',
        origin: 'rule_derivation',
        citations: [],
      },
      nextSteps: [],
      stopPoints: [],
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: true,
      promotionBlockedReason: '权威阶段放行表缺失或格式漂移，停止自动推导与晋级。',
    };
  }

  const stages: StageRowSummary[] = [];
  const rawReleaseHrefs = new Map<string, string>();
  for (const row of releaseTable.rows) {
    const stageId = (row.cells[0] ?? '').trim();
    const prereqRaw = (row.cells[1] ?? '').trim();
    const statusRaw = (row.cells[2] ?? '').trim();
    const recordRaw = (row.cells[3] ?? '').trim();
    if (!stageId) continue;
    const status = mapGenesisStatus(statusRaw);
    if (status === 'ambiguous') {
      gaps.push({
        id: `genesis:unknown-status:${stageId}`,
        kind: 'unsupported_structure',
        severity: 'warn',
        title: `阶段 ${stageId} 出现未约定状态词「${statusRaw}」`,
        reason: 'Genesis 更新规则仅约定未启动、开发中、待独立验收、退回、通过、限定放行与暂缓。',
        origin: 'rule_derivation',
        citations: [makeCitation(archFile, archDoc, `#genesis-release · 行 ${row.line}`, row.line, row.line, 'project_record')],
      });
    }
    const linkMatch = recordRaw.match(/\[([0-9a-f]{40})\]\(([^)]+)\)/i);
    const rawHref = linkMatch ? linkMatch[2].trim() : null;
    if (rawHref) rawReleaseHrefs.set(stageId, rawHref);
    const safeRelRef =
      rawHref && SAFE_GENESIS_REVIEW_HREF_RE.test(rawHref) ? `docs/${rawHref}` : null;
    stages.push({
      stageId,
      prerequisite: prereqRaw && prereqRaw !== '—' ? prereqRaw : null,
      projectWording: statusRaw,
      status,
      releaseRecordRef: safeRelRef,
      releaseCommit: linkMatch ? linkMatch[1].toLowerCase() : null,
      citation: makeCitation(
        archFile,
        archDoc,
        `#genesis-release · 阶段表 ${stageId} (L${row.line})`,
        row.line,
        row.line,
        'project_record',
      ),
    });
  }

  // Pick active stage row from release table (ignoring deferred & limited_scope).
  const activeRows = stages.filter(
    (s) => s.status === 'in_progress' || s.status === 'awaiting_verification' || s.status === 'rejected',
  );
  const currentRow: StageRowSummary | null =
    activeRows[0] ?? stages.filter((s) => s.status === 'passed').at(-1) ?? stages[0] ?? null;

  // Helper to verify statement consistency of any `通过` row's independent signoff document.
  const verifySignoffRow = (targetRow: StageRowSummary, roleLabel: string): 'verified' | 'unapproved' | 'failed' => {
    const rawHref = rawReleaseHrefs.get(targetRow.stageId) ?? null;
    if (!targetRow.releaseCommit || !rawHref) {
      hasBlockingConflict = true;
      promotionBlockedReason = `${roleLabel} ${targetRow.stageId} 缺少完整 40 位提交签署链接`;
      gaps.push({
        id: `genesis:signoff-link-missing:${targetRow.stageId}`,
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: `${roleLabel} ${targetRow.stageId} 缺少合法独立放行链接`,
        reason: `放行表中 ${targetRow.stageId} 状态为「${targetRow.projectWording}」，但缺少有效的 [40位提交](reviews/${targetRow.stageId}.md) 链接。停止自动晋级。`,
        origin: 'rule_derivation',
        citations: [targetRow.citation],
      });
      return 'failed';
    }
    if (!targetRow.releaseRecordRef || !SAFE_GENESIS_REVIEW_HREF_RE.test(rawHref)) {
      hasBlockingConflict = true;
      promotionBlockedReason = `${roleLabel} ${targetRow.stageId} 的独立放行链接目标非法（${rawHref}），拒绝越界读取并停止自动晋级`;
      gaps.push({
        id: `genesis:signoff-invalid-link:${targetRow.stageId}`,
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: `${roleLabel} ${targetRow.stageId} 的独立放行链接非法（${rawHref}）`,
        reason: `Genesis 独立摘要链接必须指向 reviews/<阶段>.md；检测到非约定或越界目标「${rawHref}」，已拒绝读取并停止自动晋级。`,
        origin: 'local_observation',
        citations: [targetRow.citation],
      });
      localObservations.push({
        id: `genesis:review-check:${targetRow.stageId}`,
        title: `独立签署链接安全核对 (${targetRow.stageId})`,
        status: 'mismatch',
        detail: `独立放行记录链接「${rawHref}」不符合 reviews/<阶段>.md 规范，已拒绝读取。`,
        citations: [targetRow.citation],
      });
      return 'failed';
    }

    const reviewRel = targetRow.releaseRecordRef;
    const reviewFile = getFile(batch, reviewRel);
    if (!reviewFile) {
      gaps.push({
        id: `genesis:review-unapproved:${reviewRel}`,
        kind: 'missing_material',
        severity: 'warn',
        title: `签署文件 ${reviewRel} 不在已批准读取清单中`,
        reason: '文档链接仅作数据，不会自动扩大读取授权；尚未完成该签署文件的声明一致性核对，请按需将其加入已批准范围。',
        origin: 'local_observation',
        citations: [targetRow.citation],
      });
      localObservations.push({
        id: `genesis:review-check:${targetRow.stageId}`,
        title: `签署声明一致性未核对 (${reviewRel})`,
        status: 'unavailable',
        detail: `${reviewRel} 不在当前已批准读取清单中，未自动读取，亦未宣称已完成声明一致性核对。`,
        citations: [targetRow.citation],
      });
      return 'unapproved';
    }
    if (!reviewFile.meta.exists || !reviewFile.text) {
      hasBlockingConflict = true;
      promotionBlockedReason = `${roleLabel}签署文件 ${reviewRel} 缺失或不可读，停止自动推进`;
      gaps.push({
        id: `genesis:review-missing:${reviewRel}`,
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: `放行表引用了不存在的独立签署文件：${reviewRel}`,
        reason: `放行表将 ${targetRow.stageId} 记为「通过」并指向 ${reviewRel} (${targetRow.releaseCommit})，但该文件缺失或不可读。停止自动晋级。`,
        origin: 'local_observation',
        citations: [targetRow.citation],
      });
      localObservations.push({
        id: `genesis:review-check:${targetRow.stageId}`,
        title: `签署声明一致性核对 (${reviewRel})`,
        status: 'mismatch',
        detail: `引用的签署文件 ${reviewRel} 缺失或不可读。`,
        citations: [targetRow.citation],
      });
      return 'failed';
    }

    const revDoc = parseMarkdownDocument(reviewFile.text);
    const h1 = revDoc.sections.find((s) => s.level === 1);
    const problems: string[] = [];

    const h1Match = h1?.title.match(/^([A-Za-z0-9._-]+)\s+独立通过\s*[·•]\s*([0-9a-f]{40})$/i);
    if (!h1Match) {
      problems.push(`首行标题不符合「# ${targetRow.stageId} 独立通过 · <40位提交号>」格式（实际：${h1?.title ?? '缺失'}）`);
    } else {
      if (h1Match[1] !== targetRow.stageId) {
        problems.push(`首行阶段编号不一致（表为 ${targetRow.stageId}，摘要为 ${h1Match[1]}）`);
      }
      if (h1Match[2].toLowerCase() !== targetRow.releaseCommit) {
        problems.push(`40 位受测提交号不一致（表链接为 ${targetRow.releaseCommit}，摘要首行为 ${h1Match[2].toLowerCase()}）`);
      }
    }

    const summaryTable = revDoc.allTables.find(
      (t) =>
        t.separatorValid &&
        t.headers.length >= 3 &&
        t.headers[0] === '编号' &&
        t.headers[1] === '结论' &&
        t.headers[2] === '证据',
    );
    const requiredIds = requiredIdsForGenesisStage(targetRow.stageId);
    if (!summaryTable) {
      problems.push('缺少合法的「| 编号 | 结论 | 证据 |」结论表');
    } else {
      for (const reqId of requiredIds) {
        const row = summaryTable.rows.find((r) => (r.cells[0] ?? '').trim() === reqId);
        if (!row) {
          problems.push(`缺少必备编号「${reqId}」行`);
        } else {
          const verdict = (row.cells[1] ?? '').trim();
          const evidenceText = (row.cells[2] ?? '').trim();
          if (verdict !== '通过') {
            problems.push(`编号「${reqId}」结论为「${verdict || '空'}」，非「通过」`);
          }
          if (!evidenceText || evidenceText === '—' || evidenceText === '-') {
            problems.push(`编号「${reqId}」证据栏为空`);
          }
        }
      }
    }

    if (problems.length > 0) {
      hasBlockingConflict = true;
      promotionBlockedReason = `${roleLabel}签署摘要 ${reviewRel} 声明一致性核对失败：${problems.join('；')}`;
      gaps.push({
        id: `genesis:review-mismatch:${targetRow.stageId}`,
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: `${roleLabel}独立签署摘要异常（${reviewRel}）`,
        reason: problems.join('；'),
        origin: 'local_observation',
        citations: [
          targetRow.citation,
          makeCitation(reviewFile, revDoc, `${reviewRel} · L1`, 1, Math.min(12, revDoc.lines.length), 'local_observation', '声明一致性核对未通过'),
        ],
      });
      localObservations.push({
        id: `genesis:review-check:${targetRow.stageId}`,
        title: `签署声明一致性核对 (${reviewRel})`,
        status: 'mismatch',
        detail: problems.join('；'),
        citations: [
          makeCitation(reviewFile, revDoc, `${reviewRel} · L1`, 1, Math.min(12, revDoc.lines.length), 'local_observation'),
        ],
      });
      return 'failed';
    }

    localObservations.push({
      id: `genesis:review-check:${targetRow.stageId}`,
      title: `签署声明一致性核对 (${reviewRel})`,
      status: 'verified',
      detail: `核对通过：40 位提交 ${targetRow.releaseCommit}、标题 ${targetRow.stageId}、必备项（${requiredIds.join(' / ')}）均标「通过」且证据非空。注：仅做声明一致性检查，不代替本机独立复算。`,
      citations: [
        targetRow.citation,
        makeCitation(
          reviewFile,
          revDoc,
          `${reviewRel} · 结论表 (L${summaryTable!.headerLine}-L${summaryTable!.lineEnd})`,
          summaryTable!.headerLine,
          summaryTable!.lineEnd,
          'local_observation',
        ),
      ],
    });
    return 'verified';
  };

  // 2. Verify direct predecessor signoff (when currentRow is active) AND currentRow's own signoff (when currentRow itself is `通过`!).
  const prereqRow = currentRow?.prerequisite
    ? stages.find((s) => s.stageId === currentRow.prerequisite) ?? null
    : null;
  let prereqSignoffStatus: 'verified' | 'unapproved' | 'failed' | 'not_applicable' = 'not_applicable';

  if (currentRow && prereqRow) {
    const requiresPrereqPass = !(currentRow.stageId === 'M2.2-AI-S1' && prereqRow.stageId === 'M2.2');
    if (requiresPrereqPass) {
      if (prereqRow.status !== 'passed') {
        hasBlockingConflict = true;
        promotionBlockedReason = `当前阶段 ${currentRow.stageId} 的前置阶段 ${prereqRow.stageId} 未满足「通过」条件（当前为「${prereqRow.projectWording}」）`;
        gaps.push({
          id: `genesis:prereq-not-passed:${prereqRow.stageId}`,
          kind: 'cross_source_conflict',
          severity: 'blocker',
          title: `前置阶段 ${prereqRow.stageId} 未通过`,
          reason: `放行表中 ${currentRow.stageId} 状态为「${currentRow.projectWording}」，但前置 ${prereqRow.stageId} 状态为「${prereqRow.projectWording}」。停止自动晋级。`,
          origin: 'rule_derivation',
          citations: [currentRow.citation, prereqRow.citation],
        });
        prereqSignoffStatus = 'failed';
      } else {
        prereqSignoffStatus = verifySignoffRow(prereqRow, '前置阶段');
      }
    }
  }

  // Fix H-2: When no later stage is active and currentRow itself is marked `通过` (e.g. M2.6=通过, M3=未启动),
  // verify currentRow's own independent signoff file too!
  if (currentRow && currentRow.status === 'passed') {
    verifySignoffRow(currentRow, '当前阶段');
  }

  // 3. Bidirectional cross-check between docs/CURRENT_HANDOFF.md and authoritative #genesis-release!
  if (handoffDoc && handoffFile) {
    const h1 = handoffDoc.sections.find((s) => s.level === 1);
    const h1Title = h1?.title ?? '';
    const leadText = (h1?.paragraphs ?? []).map((p) => stripMarkdownFormatting(p.text)).join(' ');
    const nextSecText = (() => {
      const ns = findSection(handoffDoc, {
        headingPattern: /下一项本人操作与停点|下一项独立复验与停点|下一项操作与停点/i,
        excludeNonAuthoritative: true,
      });
      if (!ns) return '';
      return [...ns.paragraphs.map((p) => stripMarkdownFormatting(p.text)), ...ns.bullets.map((b) => stripMarkdownFormatting(b.text))].join(' ');
    })();
    const combinedLead = `${h1Title} ${leadText}`;
    const combinedAll = `${combinedLead} ${nextSecText}`;

    const m3Row = stages.find((s) => s.stageId === 'M3');
    const m26Row = stages.find((s) => s.stageId === 'M2.6');

    // Direction 1: Handoff ahead of release table
    const handoffClaimsM3Entered =
      /M3\s*首台机械（已进入|已进入\s*M3|M2\.6.*均通过.*已进入\s*M3/i.test(combinedLead) &&
      !/M3\s*保持[「“]?未启动|严禁启动\s*M3/.test(combinedLead);
    const handoffClaimsM26Passed =
      /M2\.6\s*(?:创作与保护均)?通过/.test(combinedLead) &&
      !/M2\.6[「“]?待独立验收|已退回\s*M2\.6|退回\s*M2\.6/.test(combinedLead);

    // Direction 2 (Fix SS-1): Release table claims passed/M3 open, while CURRENT_HANDOFF states M2.6 待独立验收 / 退回 or M3 未启动 / 严禁启动 M3!
    const handoffSaysM3NotStarted = /M3\s*保持[「“]?未启动|严禁启动\s*M3|禁止[^。\n]*启动\s*M3/i.test(combinedAll);
    const handoffSaysM26PendingOrRejected =
      /M2\.6[^。\n]*(?:待独立复验|待独立验收)|(?:独立验收)?已?退回\s*M2\.6|M2\.6[^。\n]*退回/i.test(combinedLead);

    const handoffCit = makeCitation(
      handoffFile,
      handoffDoc,
      `docs/CURRENT_HANDOFF.md · L${h1?.lineStart ?? 1}`,
      h1?.lineStart ?? 1,
      Math.min((h1?.lineStart ?? 1) + 6, handoffDoc.lines.length),
      'project_record',
    );

    if (handoffClaimsM3Entered && m3Row && m3Row.status === 'not_started') {
      hasBlockingConflict = true;
      promotionBlockedReason =
        'docs/CURRENT_HANDOFF.md 宣称已进入 M3，但权威放行表 docs/ARCHITECTURE.md#genesis-release 中 M3 仍为「未启动」；停止自动晋级并保留双方出处。';
      gaps.push({
        id: 'genesis:handoff-ahead-m3',
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: '跨来源冲突：交接文档超前于阶段放行表（M3）',
        reason: `CURRENT_HANDOFF.md 称已进入 M3，但 ARCHITECTURE.md#genesis-release 记 M3 为「${m3Row.projectWording}」、M2.6 为「${m26Row?.projectWording ?? '未知'}」。保留权威放行表判定，停止自动推荐晋级。`,
        origin: 'rule_derivation',
        citations: [m3Row.citation, ...(m26Row ? [m26Row.citation] : []), handoffCit],
      });
    } else if (handoffClaimsM26Passed && m26Row && m26Row.status !== 'passed') {
      hasBlockingConflict = true;
      promotionBlockedReason =
        'docs/CURRENT_HANDOFF.md 宣称 M2.6 已通过，但权威放行表 docs/ARCHITECTURE.md#genesis-release 尚未标记 M2.6 通过；停止自动晋级。';
      gaps.push({
        id: 'genesis:handoff-ahead-m26',
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: '跨来源冲突：交接文档超前于阶段放行表（M2.6）',
        reason: `CURRENT_HANDOFF.md 宣称 M2.6 已通过，但放行表仍为「${m26Row.projectWording}」。停止自动晋级。`,
        origin: 'rule_derivation',
        citations: [m26Row.citation, handoffCit],
      });
    } else if (
      (m3Row && m3Row.status === 'in_progress' && (handoffSaysM3NotStarted || handoffSaysM26PendingOrRejected)) ||
      (m26Row && m26Row.status === 'passed' && handoffSaysM26PendingOrRejected)
    ) {
      hasBlockingConflict = true;
      promotionBlockedReason =
        '阶段放行表 docs/ARCHITECTURE.md#genesis-release 已标记 M2.6 通过 / M3 开发中，但 docs/CURRENT_HANDOFF.md 仍声明 M2.6 待独立验收/已退回或 M3 未启动；双源矛盾，停止自动推进。';
      gaps.push({
        id: 'genesis:release-ahead-of-handoff',
        kind: 'cross_source_conflict',
        severity: 'blocker',
        title: '跨来源冲突：阶段放行表与当前交接矛盾（放行表超前或未同步退回/待验状态）',
        reason: `ARCHITECTURE.md#genesis-release 记 M2.6 为「${m26Row?.projectWording ?? '未知'}」、M3 为「${m3Row?.projectWording ?? '未知'}」，但 CURRENT_HANDOFF.md 仍写明 M2.6 待验/退回或 M3 保持未启动。并列双方出处并停止自动推荐晋级。`,
        origin: 'rule_derivation',
        citations: [...(m26Row ? [m26Row.citation] : []), ...(m3Row ? [m3Row.citation] : []), handoffCit],
      });
    } else {
      // Generalized bidirectional cross-source conflict detection for future stages beyond M2.6/M3 (e.g. M3.1, M4).
      for (const row of stages) {
        if (row.stageId === 'M2.6' || row.stageId === 'M3') continue;
        const escStage = row.stageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const claimsEntered =
          new RegExp(`(?:已进入\\s*${escStage}|${escStage}\\s*[^。\\n]*（已进入)`, 'i').test(combinedLead) &&
          !new RegExp(`${escStage}\\s*保持[「“]?未启动|严禁启动\\s*${escStage}`, 'i').test(combinedLead);
        const claimsPassed =
          new RegExp(`${escStage}\\s*(?:均)?通过`, 'i').test(combinedLead) &&
          !new RegExp(`${escStage}[「“]?待独立(?:验收|复验)|退回\\s*${escStage}`, 'i').test(combinedLead);
        const saysNotStartedOrPending = new RegExp(
          `${escStage}\\s*保持[「“]?未启动|严禁启动\\s*${escStage}|${escStage}[^。\\n]*(?:待独立(?:验收|复验)|退回)`,
          'i',
        ).test(combinedAll);

        if (claimsEntered && row.status === 'not_started') {
          hasBlockingConflict = true;
          promotionBlockedReason = `docs/CURRENT_HANDOFF.md 宣称已进入 ${row.stageId}，但放行表仍为「${row.projectWording}」；停止自动晋级并保留双方出处。`;
          gaps.push({
            id: `genesis:handoff-ahead-${row.stageId.toLowerCase()}`,
            kind: 'cross_source_conflict',
            severity: 'blocker',
            title: `跨来源冲突：交接文档超前于阶段放行表（${row.stageId}）`,
            reason: promotionBlockedReason,
            origin: 'rule_derivation',
            citations: [row.citation, handoffCit],
          });
          break;
        }
        if (claimsPassed && row.status !== 'passed') {
          hasBlockingConflict = true;
          promotionBlockedReason = `docs/CURRENT_HANDOFF.md 宣称 ${row.stageId} 已通过，但放行表仍为「${row.projectWording}」；停止自动晋级。`;
          gaps.push({
            id: `genesis:handoff-passed-conflict-${row.stageId.toLowerCase()}`,
            kind: 'cross_source_conflict',
            severity: 'blocker',
            title: `跨来源冲突：交接文档与阶段放行表不一致（${row.stageId}）`,
            reason: promotionBlockedReason,
            origin: 'rule_derivation',
            citations: [row.citation, handoffCit],
          });
          break;
        }
        if ((row.status === 'passed' || row.status === 'in_progress') && saysNotStartedOrPending) {
          hasBlockingConflict = true;
          promotionBlockedReason = `阶段放行表已标记 ${row.stageId} 为「${row.projectWording}」，但 docs/CURRENT_HANDOFF.md 仍声明该阶段未启动/待验/退回；双源矛盾，停止自动推进。`;
          gaps.push({
            id: `genesis:release-ahead-${row.stageId.toLowerCase()}`,
            kind: 'cross_source_conflict',
            severity: 'blocker',
            title: `跨来源冲突：阶段放行表与当前交接矛盾（${row.stageId}）`,
            reason: promotionBlockedReason,
            origin: 'rule_derivation',
            citations: [row.citation, handoffCit],
          });
          break;
        }
      }
    }

    // Separate distinct version identities (reading vs signoff vs tested vs product source).
    const fullHandoffNoCode = handoffDoc.sections
      .filter((s) => !s.isNonAuthoritativeZone)
      .flatMap((s) => [...s.paragraphs.map((p) => ({ text: p.text, line: p.lineStart })), ...s.bullets.map((b) => ({ text: b.text, line: b.line }))]);

    for (const item of fullHandoffNoCode) {
      const normalizedItem = item.text.replace(/\*\*/g, '');
      const signoffMatch = normalizedItem.match(/以\s*`([0-9a-f]{7,40})`\s*的签署状态为准/i);
      if (signoffMatch && !versionContext.identities.some((x) => x.role === 'signoff_commit')) {
        versionContext.identities.push({
          role: 'signoff_commit',
          label: '签署记录版本',
          value: signoffMatch[1],
          origin: 'project_record',
          note: '本次交接沿用该提交的独立签署状态，不与当前阅读版本混为一谈。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${item.line}`, item.line, item.line, 'project_record'),
        });
      }

      const prodMatch =
        normalizedItem.match(/产品(?:和|与)测试(?:来自|受测提交)[：:\s]*`([0-9a-f]{7,40})`/i) ??
        normalizedItem.match(/产品来源[：:\s]*`([0-9a-f]{7,40})`/i);
      if (prodMatch && !versionContext.identities.some((x) => x.role === 'product_source')) {
        versionContext.identities.push({
          role: 'product_source',
          label: '产品与测试来源提交',
          value: prodMatch[1],
          origin: 'project_record',
          note: '实际构建产品与测试代码所在提交，不与后续仅文档提交混写。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${item.line}`, item.line, item.line, 'project_record'),
        });
      }

      const testedMatch = normalizedItem.match(/(?:冻结工单|本轮)?受测提交[：:\s]*`([0-9a-f]{7,40})`/i);
      if (
        testedMatch &&
        !prodMatch &&
        !versionContext.identities.some((x) => x.role === 'tested_commit')
      ) {
        versionContext.identities.push({
          role: 'tested_commit',
          label: '受测提交',
          value: testedMatch[1],
          origin: 'project_record',
          note: '独立验收所针对的冻结受测提交（与产品来源和阅读版本分开记录）。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${item.line}`, item.line, item.line, 'project_record'),
        });
      }
    }

    // Record tested_commit from prereqRow.releaseCommit if missing, without attributing current localHead as signoff_commit
    // unless explicitly stated in the handoff (reading a later commit must never fabricate a signoff_commit identity).
    if (prereqRow?.releaseCommit && !versionContext.identities.some((x) => x.role === 'tested_commit')) {
      versionContext.identities.push({
        role: 'tested_commit',
        label: `${prereqRow.stageId} 独立放行受测提交`,
        value: prereqRow.releaseCommit,
        origin: 'project_record',
        note: `取自 #genesis-release ${prereqRow.stageId} 独立放行链接。`,
        citation: prereqRow.citation,
      });
    }
  }

  // 4. Extract Responsibility, Tasks, Next Steps, Stop Points according to authoritative stage!
  let nextOwnerValue: string | null = null;
  let nextOwnerCitations: EvidenceCitation[] = [];

  const nextActionSec = handoffDoc
    ? findSection(handoffDoc, {
        headingPattern: /下一项本人操作与停点|下一项独立复验与停点|下一项操作与停点/i,
        excludeNonAuthoritative: true,
      })
    : null;

  if (handoffDoc && handoffFile && !hasBlockingConflict) {
    // Extract explicit next owner role from CURRENT_HANDOFF.md
    const searchSections = nextActionSec ? [nextActionSec, ...handoffDoc.sections.slice(0, 2)] : handoffDoc.sections.slice(0, 3);
    for (const sec of searchSections) {
      if (sec.isNonAuthoritativeZone) continue;
      for (const p of sec.paragraphs) {
        const clean = stripMarkdownFormatting(p.text);
        const m = clean.match(/下一责任角色为([^。；\n]+)/);
        if (m) {
          nextOwnerValue = m[1].trim();
          nextOwnerCitations = [
            makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · ${sec.title || '导语'} (L${p.lineStart})`, p.lineStart, p.lineEnd, 'project_record'),
          ];
          break;
        }
      }
      if (nextOwnerValue) break;
    }
  }

  const m3RoadmapSec = roadmapDoc
    ? findSection(roadmapDoc, { anchorId: 'm3', headingPattern: /M3\s*首台机械/i, excludeNonAuthoritative: true })
    : null;

  let noActiveTaskReason: string | null = null;
  let stageTitle = currentRow ? `${currentRow.stageId}` : '未识别阶段';
  let stageSummary = '';

  if (hasBlockingConflict) {
    nextOwnerValue = '项目负责人（需先解决跨来源冲突或签署缺件）';
    stageSummary = promotionBlockedReason ?? '存在跨来源冲突或签署摘要异常，保留权威放行表结论并停止自动晋级。';
    nextSteps.push({
      id: 'genesis:resolve-conflict',
      kind: 'blocked_prerequisite',
      title: '先处理前置签署或跨来源冲突',
      minimumAction: promotionBlockedReason ?? '核对阶段放行表、签署摘要与当前交接之间的冲突后再决定是否推进。',
      responsibleRole: '项目负责人',
      preconditions: ['权威放行表与签署摘要及当前交接三方一致'],
      origin: 'rule_derivation',
      status: 'ambiguous',
      citations: currentRow ? [currentRow.citation] : [],
    });
    noActiveTaskReason = '存在跨来源冲突或前置签署缺件，已暂停自动推导当前任务与晋级。';
  } else if (currentRow?.stageId === 'M3' && currentRow.status === 'in_progress') {
    stageTitle = 'M3 首台机械';
    stageSummary =
      prereqSignoffStatus === 'verified'
        ? 'M2.6 创作与保护已通过并完成声明一致性核对，已进入 M3；亲手创造、带载运行、因果对照、重开再改四项均待现场核验（本人确认与独立物理复算分别留项）。'
        : '放行表标记 M2.6 通过并进入 M3（注：前置签署文件未在已批准读取清单中，尚未做声明一致性核对）；M3 亲手创造、带载运行、因果对照、重开再改四项均待现场核验。';

    const m3Items = ['亲手创造', '带载运行', '因果对照', '重开再改'];
    for (const itemLabel of m3Items) {
      const roadBullet = m3RoadmapSec?.bullets.find((b) => stripMarkdownFormatting(b.text).startsWith(itemLabel));
      const cits: EvidenceCitation[] = [currentRow.citation];
      if (roadBullet && roadmapFile && roadmapDoc) {
        cits.push(
          makeCitation(
            roadmapFile,
            roadmapDoc,
            `docs/GENESIS_ROADMAP.md#m3 · L${roadBullet.line}`,
            roadBullet.line,
            roadBullet.line,
            'project_record',
          ),
        );
      }
      currentTasks.push({
        id: `genesis:m3:${itemLabel}`,
        title: `M3 现场核验项：${itemLabel}`,
        projectWording: '待现场核验（本人确认与独立复算分别留项）',
        status: 'awaiting_owner',
        origin: 'project_record',
        ownerRole: nextOwnerValue ?? '项目负责人和创作者本人',
        detail: roadBullet ? stripMarkdownFormatting(roadBullet.text) : `M3 必备核验项「${itemLabel}」，待本人操作与独立复算。`,
        citations: cits,
      });
      gaps.push({
        id: `genesis:m3-unverified:${itemLabel}`,
        kind: 'unverified_item',
        severity: 'info',
        title: `M3 待验项：${itemLabel}`,
        reason: '待创作者本人现场完成并由独立验收者物理复算（待验项不是失败）。',
        origin: 'project_record',
        citations: cits,
      });
    }

    const nextCits: EvidenceCitation[] = [currentRow.citation];
    if (nextActionSec && handoffFile && handoffDoc) {
      nextCits.push(
        makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · ${nextActionSec.title} (L${nextActionSec.lineStart}-L${nextActionSec.lineEnd})`,
          nextActionSec.lineStart,
          Math.min(nextActionSec.lineStart + 8, nextActionSec.lineEnd),
          'project_record',
        ),
      );
    }
    if (m3RoadmapSec && roadmapFile && roadmapDoc) {
      nextCits.push(
        makeCitation(
          roadmapFile,
          roadmapDoc,
          `docs/GENESIS_ROADMAP.md#m3 · L${m3RoadmapSec.lineStart}`,
          m3RoadmapSec.lineStart,
          Math.min(m3RoadmapSec.lineStart + 6, m3RoadmapSec.lineEnd),
          'project_record',
        ),
      );
    }

    nextSteps.push({
      id: 'genesis:m3-freeze-and-create',
      kind: 'required_next',
      title: '先冻结 M3 目标与量化条件，再由本人关闭 AI 从空台亲手创造',
      minimumAction:
        '按 docs/GENESIS_ROADMAP.md#m3 先确定通用工具、功能目标、负载、可测输出、周期与时长、主半步、误差界和独立参照；再由创作者本人关闭 AI 从空台亲手创造，完成带载运行、因果对照、重开再改，本人确认与独立验收者物理复算分别留项。',
      responsibleRole: nextOwnerValue ?? '项目负责人和创作者本人',
      preconditions: [
        '冻结功能目标与量化判据（现场只给功能目标，不预给机构或解法）',
        '由创作者本人关闭 AI 亲自操作（窗口自动输入与预制机构不可替代）',
        '本人确认与独立验收者物理复算缺一不可，分别留项',
      ],
      origin: 'project_record',
      status: 'awaiting_owner',
      citations: nextCits,
    });
  } else if (currentRow?.stageId === 'M2.6' && currentRow.status === 'awaiting_verification') {
    stageTitle = 'M2.6 动力与负载';
    stageSummary = 'M2.6 处于「待独立验收」，放行记录为空；M3 保持「未启动」。开发自验不可代签，等待独立验收者复核 R1–R4 与实窗驱动。';
    currentTasks.push({
      id: 'genesis:m26-independent-review',
      title: 'M2.6 R1–R4 与实窗驱动定向独立复验',
      projectWording: '待独立验收（M3 未启动）',
      status: 'awaiting_verification',
      origin: 'project_record',
      ownerRole: nextOwnerValue ?? 'Codex 独立验收者',
      detail: '核验 R1–R4 修复与实窗驱动，由独立验收者决定放行或退回；开发自验不能代签。',
      citations: [
        currentRow.citation,
        ...(nextActionSec && handoffFile && handoffDoc
          ? [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · ${nextActionSec.title} (L${nextActionSec.lineStart})`, nextActionSec.lineStart, nextActionSec.lineEnd, 'project_record')]
          : []),
      ],
    });
    nextSteps.push({
      id: 'genesis:m26-verify-next',
      kind: 'required_next',
      title: '由独立验收者完成 M2.6 定向独立复验',
      minimumAction: '由 Codex 独立验收者按 M2.6 复验入口核对 R1–R4 与实窗驱动并出具独立签署或退回结论（实窗另获当次授权）。',
      responsibleRole: nextOwnerValue ?? 'Codex 独立验收者',
      preconditions: ['前置 M2.5 独立签署继续有效', '禁止开发自验代签'],
      origin: 'project_record',
      status: 'awaiting_verification',
      citations: [currentRow.citation],
    });
    gaps.push({
      id: 'genesis:m26-awaiting-signoff',
      kind: 'unverified_item',
      severity: 'info',
      title: 'M2.6 尚无独立放行签署记录',
      reason: '放行表中 M2.6 状态为「待独立验收」，M3 为「未启动」（待验项不是失败）。',
      origin: 'project_record',
      citations: [currentRow.citation],
    });
  } else if (currentRow) {
    stageTitle = currentRow.stageId;
    stageSummary = `权威放行表当前活动阶段为 ${currentRow.stageId}（状态：${currentRow.projectWording}）。`;
    if (currentRow.status === 'rejected') {
      currentTasks.push({
        id: `genesis:rework:${currentRow.stageId}`,
        title: `${currentRow.stageId} 退回项修复`,
        projectWording: currentRow.projectWording,
        status: 'rejected',
        origin: 'project_record',
        ownerRole: nextOwnerValue,
        detail: '该阶段当前处于退回状态，需修复退回项后重新提交独立复验。',
        citations: [currentRow.citation],
      });
    } else {
      noActiveTaskReason = '当前阶段未声明具体的活跃子任务列表。';
    }
  }

  // 5. Extract Stop Points & Explicit Exceptions (preserved even when another field has conflicts!).
  const releaseNotesText = releaseSection.paragraphs.map((p) => ({
    text: stripMarkdownFormatting(p.text),
    lineStart: p.lineStart,
    lineEnd: p.lineEnd,
  }));

  for (const p of releaseNotesText) {
    if (/M3\.1\s*未启动|完整\s*A01|不提前|禁止/.test(p.text)) {
      stopPoints.push({
        id: `genesis:arch-stop:${p.lineStart}`,
        text: p.text,
        scope: 'docs/ARCHITECTURE.md#genesis-release',
        origin: 'project_record',
        citations: [makeCitation(archFile, archDoc, `#genesis-release · L${p.lineStart}`, p.lineStart, p.lineEnd, 'project_record')],
      });
    }
  }

  if (nextActionSec && handoffFile && handoffDoc) {
    for (const b of nextActionSec.bullets) {
      const clean = stripMarkdownFormatting(b.text);
      if (/不提前|不能替代|禁止|严禁|保留未验|另获许可|停在/.test(clean)) {
        stopPoints.push({
          id: `genesis:handoff-stop:${b.line}`,
          text: clean,
          scope: 'docs/CURRENT_HANDOFF.md',
          origin: 'project_record',
          citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${b.line}`, b.line, b.line, 'project_record')],
        });
      }
    }
  }

  // Exceptions from M2.2 limited release & M2.2-AI deferred (using M2_2_RELEASE.md & DECISIONS.md when approved).
  const m22Row = stages.find((s) => s.stageId === 'M2.2');
  const m22AiRow = stages.find((s) => s.stageId === 'M2.2-AI');
  if (m22Row && m22Row.status === 'limited_scope') {
    const excCitations: EvidenceCitation[] = [m22Row.citation];
    let excReason = 'M2.2 为限定放行：D01–D11、D13 通过，D12、D14 按原范围保留未验，不补测或清理。';
    if (m22Doc && m22File) {
      const m22Table = m22Doc.allTables[0];
      if (m22Table && m22Table.rows[0]) {
        const frozen = m22Table.rows[0].cells[1] ?? '3a49f6a0f542';
        excReason = `M2.2（冻结源码 ${frozen}，ADR-015 限定放行）：D01–D11、D13 通过，D12、D14 保留未验，不补测、不清理。`;
        excCitations.push(
          makeCitation(m22File, m22Doc, `docs/M2_2_RELEASE.md · L${m22Table.rows[0].line}`, m22Table.rows[0].line, m22Table.rows[0].line, 'project_record'),
        );
      }
    }
    if (decisionsDoc && decisionsFile) {
      const adr15 = findSection(decisionsDoc, { anchorId: 'adr-015', headingPattern: /ADR-015/i });
      if (adr15) {
        excCitations.push(
          makeCitation(decisionsFile, decisionsDoc, `docs/DECISIONS.md#adr-015 · L${adr15.lineStart}`, adr15.lineStart, Math.min(adr15.lineStart + 4, adr15.lineEnd), 'project_record'),
        );
      }
    }
    gaps.push({
      id: 'genesis:exception:m22-d12-d14',
      kind: 'scope_limitation',
      severity: 'info',
      title: '历史限定放行例外：M2.2 的 D12、D14 保留未验',
      reason: excReason,
      origin: 'project_record',
      citations: excCitations,
    });
  }
  if (m22AiRow && m22AiRow.status === 'deferred') {
    gaps.push({
      id: 'genesis:deferred:m22-ai',
      kind: 'scope_limitation',
      severity: 'info',
      title: '已暂缓阶段：M2.2-AI（完整 A01–A10）',
      reason: '放行表中 M2.2-AI 状态为「暂缓」（前置 M3），须等 M3 通过后再恢复，不与已通过的 M2.2-AI-S1 混淆。',
      origin: 'project_record',
      citations: [m22AiRow.citation],
    });
  }

  return {
    profile: 'genesis',
    sourceClass,
    projectName,
    checkedAt,
    versionContext,
    stage: {
      stageId: currentRow?.stageId ?? null,
      title: stageTitle,
      projectWording: currentRow?.projectWording ?? '未知',
      status: hasBlockingConflict ? 'ambiguous' : (currentRow?.status ?? 'ambiguous'),
      origin: hasBlockingConflict ? 'rule_derivation' : 'project_record',
      summary: stageSummary,
      stages,
      citations: currentRow ? [currentRow.citation] : [],
    },
    currentTasks,
    noActiveTaskReason,
    nextOwnerRole: {
      value: nextOwnerValue,
      display: nextOwnerValue ?? '未指定（项目未声明，不猜测）',
      origin: hasBlockingConflict ? 'rule_derivation' : (nextOwnerValue ? 'project_record' : 'rule_derivation'),
      citations: nextOwnerCitations,
    },
    nextSteps,
    stopPoints,
    gaps,
    localObservations,
    confirmationPrompts,
    hasBlockingConflict,
    promotionBlockedReason,
  };
}

function evaluateReplayDeltaProject(
  batch: ProjectReadBatch,
  projectName: string,
  sourceClass: SourceClass,
): ProjectOverview {
  const checkedAt = nowIso();
  const versionContext = buildVersionContext(batch);
  const gaps: ProjectGapItem[] = [];
  const localObservations: ProjectLocalObservation[] = [];
  const nextSteps: ProjectNextStep[] = [];
  const stopPoints: ProjectStopPoint[] = [];
  const confirmationPrompts: ProjectConfirmationPrompt[] = [];

  addMissingOrReadFailureGaps(batch, gaps);

  const handoffFile = getFile(batch, 'docs/CURRENT_HANDOFF.md');
  const readmeFile = getFile(batch, 'README.md');
  const expReadmeFile = getFile(batch, 'experiments/README.md');

  const handoffDoc = handoffFile?.text ? parseMarkdownDocument(handoffFile.text) : null;
  const readmeDoc = readmeFile?.text ? parseMarkdownDocument(readmeFile.text) : null;
  const expReadmeDoc = expReadmeFile?.text ? parseMarkdownDocument(expReadmeFile.text) : null;

  // Evaluate approved warehouse reference outputs strictly as sample_only (NEVER local execution!).
  const sampleFiles = [
    'experiments/cross-check/result.txt',
    'experiments/smoke/run.log',
    'experiments/liquibook-check/result.txt',
    'experiments/sqlite-check/result.txt',
  ];
  for (const rel of sampleFiles) {
    const sf = getFile(batch, rel);
    if (!sf) continue;
    if (sf.meta.exists && sf.meta.readable && sf.text !== null) {
      const firstLine = sf.text.split(/\r?\n/)[0] ?? '';
      localObservations.push({
        id: `replaydelta:sample:${rel}`,
        title: `仓库对照样本可读：${rel}`,
        status: 'sample_only',
        detail: `本机仅核对文件可读性与 SHA-256（${sf.meta.sha256?.slice(0, 12)}）；此文件为仓库留存对照输出，不记作本机亲跑，其中的 PASS/通过 不代表统一引擎或新任务已通过。`,
        citations: [
          makeCitation(sf, null, `${rel} · L1`, 1, 1, 'local_observation', '仓库静态样本核对，非本机亲跑', firstLine.slice(0, 160)),
        ],
      });
    }
  }

  if (!handoffDoc || !handoffFile) {
    const auxCitations: EvidenceCitation[] = [];
    if (readmeFile && readmeDoc) {
      auxCitations.push(makeCitation(readmeFile, readmeDoc, 'README.md · L1', 1, Math.min(18, readmeDoc.lines.length), 'project_record'));
    }
    if (expReadmeFile && expReadmeDoc) {
      auxCitations.push(makeCitation(expReadmeFile, expReadmeDoc, 'experiments/README.md · L1', 1, Math.min(10, expReadmeDoc.lines.length), 'project_record'));
    }
    return {
      profile: 'replaydelta',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: '缺少当前交接文档（仅见辅助说明）',
        projectWording: '未见 docs/CURRENT_HANDOFF.md',
        status: 'unrecorded',
        origin: 'local_observation',
        summary: '该版本缺少 docs/CURRENT_HANDOFF.md，无法确定当前交接所述范围与建议；已保留仓库对照样本可读性，不凭样本 PASS 推断进度。',
        stages: [],
        citations: auxCitations,
      },
      currentTasks: [],
      noActiveTaskReason: '缺少 docs/CURRENT_HANDOFF.md，未见明确生效的开发任务。',
      nextOwnerRole: {
        value: null,
        display: '未指定（缺少当前交接文档，不猜测）',
        origin: 'rule_derivation',
        citations: [],
      },
      nextSteps: [
        {
          id: 'replaydelta:missing-handoff',
          kind: 'unclear',
          title: '下一步暂不明确（缺少当前交接文档）',
          minimumAction: '先核对目标版本是否包含 docs/CURRENT_HANDOFF.md，或切换至含交接说明的版本/手动指定状态文档。',
          responsibleRole: null,
          preconditions: ['存在可读的当前交接或状态文档'],
          origin: 'rule_derivation',
          status: 'unrecorded',
          citations: auxCitations,
        },
      ],
      stopPoints: [],
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  const h1 = handoffDoc.sections.find((s) => s.level === 1);
  const testedSec = findSection(handoffDoc, { headingPattern: /受测版本与复现依据/i, excludeNonAuthoritative: true });
  const actionSections = handoffDoc.sections.filter((s) =>
    s.level > 1 && !s.isNonAuthoritativeZone && /^(?:下一项|下一步|当前任务|当前进展|四笔订单差异报告)/.test(s.title));

  // Extract version identities from 受测版本与复现依据
  let documentedExpTree: string | null = null;
  let documentedReproCommit: string | null = null;
  if (testedSec) {
    for (const p of testedSec.paragraphs) {
      const lastChangeMatch =
        p.text.match(/实验目录最后一次变更为[^\n]*?\/commit\/([0-9a-f]{7,40})/i) ??
        p.text.match(/实验目录最后一次变更为[^\n]*?`([0-9a-f]{7,40})`/i);
      if (lastChangeMatch) {
        versionContext.identities.push({
          role: 'last_dir_change',
          label: '实验目录最后变更提交',
          value: lastChangeMatch[1],
          origin: 'project_record',
          note: '交接记载的 experiments/ 最后一次变更提交（与复现版本、阅读版本分开记录）。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${p.lineStart}`, p.lineStart, p.lineEnd, 'project_record'),
        });
      }

      const reproMatch =
        p.text.match(/取\s*\[`?[0-9a-f]+`?\]\([^)]*\/commit\/([0-9a-f]{40})\)/i) ??
        p.text.match(/取\s*`([0-9a-f]{7,40})`[^。\n]*离线重建/i) ??
        p.text.match(/受测提交[：:\s]*`([0-9a-f]{7,40})`/i);
      if (reproMatch) {
        documentedReproCommit = reproMatch[1].toLowerCase();
        versionContext.identities.push({
          role: 'tested_commit',
          label: '离线复现受测提交',
          value: documentedReproCommit,
          origin: 'project_record',
          note: '交接记录的复现版本，未在本机重跑。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${p.lineStart}`, p.lineStart, p.lineEnd, 'project_record'),
        });
      }

      const treeMatch = p.text.match(/`?experiments`?\s*树为\s*`([0-9a-f]{40})`/i);
      if (treeMatch) {
        documentedExpTree = treeMatch[1].toLowerCase();
        versionContext.identities.push({
          role: 'tree_hash',
          label: '交接记载的 experiments 目录树对象',
          value: documentedExpTree,
          origin: 'project_record',
          note: '仅在获准 Git 且本机实际取得树对象后才标记目录一致。',
          citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${p.lineStart}`, p.lineStart, p.lineEnd, 'project_record'),
        });
      }
    }
  }

  // Verify experiments tree object ONLY when Git is authorized and local object actually resolved!
  if (documentedExpTree) {
    const expGit = batch.gitDetails?.treeHashes['experiments'];
    if (!batch.scopeConfig.permissions.allowGit) {
      localObservations.push({
        id: 'replaydelta:tree-unverified-nogit',
        title: 'experiments 目录树对象未核验（未授权 Git）',
        status: 'unavailable',
        detail: `未授权 Git 执行，无法通过 Git 对象核对 experiments 树是否为 ${documentedExpTree}。`,
        citations: [],
      });
    } else if (!expGit || !expGit.headTree) {
      localObservations.push({
        id: 'replaydelta:tree-unavailable',
        title: 'experiments 目录树对象未取得',
        status: 'unavailable',
        detail: `本机仓库未取得 HEAD:experiments 树对象，未宣称与 ${documentedExpTree} 一致。`,
        citations: [],
      });
    } else {
      const headMatches = expGit.headTree.toLowerCase() === documentedExpTree && !expGit.dirty;
      const reproTree = documentedReproCommit ? expGit.commitTrees[documentedReproCommit] ?? null : null;
      const reproMatches = reproTree ? reproTree.toLowerCase() === documentedExpTree : null;
      if (headMatches) {
        localObservations.push({
          id: 'replaydelta:tree-verified',
          title: '本机 Git 对象核验：experiments 目录树一致',
          status: 'verified',
          detail:
            `当前 HEAD:experiments 树对象实测为 ${expGit.headTree}（与交接所述一致，且工作树 experiments/ 无未提交修改）` +
            (reproMatches === true
              ? `；同时已从本机 Git 对象核实 ${documentedReproCommit!.slice(0, 7)}:experiments 同为 ${reproTree}。`
              : '。'),
          citations: [],
        });
      } else {
        localObservations.push({
          id: 'replaydelta:tree-mismatch',
          title: '本机 Git 对象核验：experiments 目录树存在差异或未提交修改',
          status: 'mismatch',
          detail: `交接记载 experiments 树为 ${documentedExpTree}，但本机 HEAD:experiments 为 ${expGit.headTree}${expGit.dirty ? '（且 experiments/ 存在未提交修改）' : ''}。`,
          citations: [],
        });
        gaps.push({
          id: 'replaydelta:tree-drift',
          kind: 'cross_source_conflict',
          severity: 'warn',
          title: 'experiments 目录树与交接记载不一致',
          reason: `本机 HEAD:experiments (${expGit.headTree}${expGit.dirty ? ', dirty' : ''}) 与交接记载 (${documentedExpTree}) 不符，需核对复现依据是否仍适用。`,
          origin: 'local_observation',
          citations: [],
        });
      }
    }
  }

  // Extract capabilities, undelivered items, suggestion next steps, and stop points.
  const leadParas = h1?.paragraphs ?? [];
  const undeliveredPara = leadParas.find((p) => /尚未交付/.test(p.text));
  const currentCanPara = leadParas.find((p) => /当前能做的事/.test(p.text));

  if (undeliveredPara) {
    gaps.push({
      id: 'replaydelta:undelivered',
      kind: 'scope_limitation',
      severity: 'info',
      title: '交接列出的尚未交付项',
      reason: stripMarkdownFormatting(undeliveredPara.text),
      origin: 'project_record',
      citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${undeliveredPara.lineStart}`, undeliveredPara.lineStart, undeliveredPara.lineEnd, 'project_record')],
    });
  }

  // Only current statements about this report can establish activity. A probe
  // result, a suggested procedure and a stop condition are not task declarations.
  const currentTasks: ProjectTaskItem[] = [];
  const stopPara = actionSections.flatMap((s) => s.paragraphs).find((p) => /停点/.test(p.text));
  const actionParts: string[] = [];
  const heading = stripMarkdownFormatting(h1?.title ?? '');
  const headingSummary = heading.replace(/^ReplayDelta\s*当前交接\s*[｜|：:]?\s*/i, '');
  const reportEvidence: EvidenceCitation[] = [];
  const statements: string[] = [];
  for (const section of [h1, ...actionSections]) {
    if (!section || section.isNonAuthoritativeZone) continue;
    const parts = [...section.paragraphs, ...section.bullets]
      .flatMap((p) => stripMarkdownFormatting(p.text).split(/(?<=[。；;！\n])/))
      .filter((s) => !/停点/.test(s));
    const context = [section === h1 ? headingSummary : stripMarkdownFormatting(section.title), ...parts].join('。');
    if (!/四笔订单/.test(context) || !/报告/.test(context)) continue;
    if (section !== h1) actionParts.push(...parts);
    // Keep a predicate attached to its subject. A neighbouring probe or engine
    // may already be running when the report is only a proposal.
    for (const sentence of context.split(/[。；;！\n]/)) {
      if (/如果|假如|若|一旦|示例|例如|假设|历史|停点|是否|[？?]/.test(sentence)) continue;
      for (const clause of sentence.split(/[，,]/)) {
        const text = clause.trim().replace(/^(?:当前任务[：:]|当前|目前|现阶段)\s*/, '');
        const subject = text.match(/^四笔订单.{0,12}?报告/);
        if (!subject && section === h1) continue;
        const predicate = subject ? text.slice(subject[0].length) : text.replace(/^(?:该报告|报告|此开发)/, '');
        statements.push(predicate.replace(/^[\s：:]*(?:当前|目前)?\s*/, ''));
      }
    }
    reportEvidence.push(makeCitation(handoffFile, handoffDoc,
      `docs/CURRENT_HANDOFF.md · ${section.title}`, section.lineStart, section.lineEnd));
  }
  const action = actionParts.join(' ');
  const started = statements.some((s) =>
    /^(?:已(?:经)?(?:正式)?(?:启动|开工)|正在(?:实施|开发)|(?:实施|开发|进行)中)(?:此开发|该报告|四笔订单.{0,12}报告)?$/.test(s));
  const pending = statements.some((s) =>
    /^(?:(?:尚|仍)?未(?:正式)?(?:启动|开工)|暂不启动)(?:此开发|该报告|四笔订单.{0,12}报告)?$/.test(s));
  const conflict = started && pending;
  const suggested = !started && actionParts.length > 0 && (pending || /建议/.test(action));
  const statusNote = conflict ? '四笔订单差异报告的开工记录互相矛盾，需核对原文。'
    : started ? '四笔订单差异报告已启动。'
    : suggested ? (pending ? '四笔订单差异报告尚未启动，仅列为建议。' : '四笔订单差异报告仅见建议，开工状态待核。')
    : '当前任务与下一步待核对。';

  if (started && !conflict) {
    currentTasks.push({
      id: 'replaydelta:four-order-report', title: '四笔订单差异报告',
      projectWording: statements.join('。'), status: 'in_progress', origin: 'project_record',
      ownerRole: null, detail: action || statusNote, citations: reportEvidence,
    });
    nextSteps.push({
      id: 'replaydelta:report-progress', kind: 'required_next', title: '核对进行中的四笔订单差异报告',
      minimumAction: action || statusNote, responsibleRole: null, preconditions: [],
      origin: 'rule_derivation', status: 'in_progress', citations: reportEvidence,
    });
  } else if (suggested) {
    nextSteps.push({
      id: 'replaydelta:suggested-four-order-report',
      kind: 'optional_suggestion',
      title: '可选下一步 · 四笔订单差异报告',
      minimumAction: action,
      responsibleRole: null,
      preconditions: ['先确认任务范围与实施者'],
      origin: 'project_record',
      status: 'suggested',
      citations: reportEvidence,
    });

    confirmationPrompts.push({
      fieldKey: 'suggestion:replaydelta-four-order-report',
      kind: 'optional_suggestion',
      title: '是否将「四笔订单差异报告」记入我的本机安排？',
      detail: '项目交接仅列为建议且未指定实施者。此处确认仅保存在本机作为个人优先级参考，不等同于项目已开工或 Agent 已接单。',
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      suggestedChoices: [
        { choice: 'adopt', label: '采纳为本机优先安排' },
        { choice: 'defer', label: '暂缓 / 稍后决定' },
        { choice: 'reject', label: '不采纳该建议' },
      ],
    });
  } else {
    const citations = reportEvidence.length ? reportEvidence : [makeCitation(handoffFile, handoffDoc,
      'docs/CURRENT_HANDOFF.md', h1?.lineStart ?? 1, h1?.lineEnd ?? 1)];
    gaps.push({
      id: 'replaydelta:report-status', kind: conflict ? 'cross_source_conflict' : 'unsupported_structure',
      severity: conflict ? 'blocker' : 'warn', title: '需确认当前任务状态',
      reason: statusNote, origin: 'rule_derivation', citations,
    });
    nextSteps.push({
      id: 'replaydelta:clarify-report', kind: 'unclear', title: '核对交接中的当前任务',
      minimumAction: statusNote, responsibleRole: null, preconditions: [],
      origin: 'rule_derivation', status: conflict ? 'ambiguous' : 'unrecorded', citations,
    });
  }
  if (stopPara) {
    stopPoints.push({
      id: 'replaydelta:stop-point',
      text: stripMarkdownFormatting(stopPara.text),
      scope: 'docs/CURRENT_HANDOFF.md',
      origin: 'project_record',
      citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${stopPara.lineStart}`, stopPara.lineStart, stopPara.lineEnd)],
    });
  }

  if (testedSec) {
    const caveatPara = testedSec.paragraphs.find((p) => /不能代替未来引擎/.test(p.text));
    if (caveatPara) {
      stopPoints.push({
        id: 'replaydelta:probe-caveat',
        text: stripMarkdownFormatting(caveatPara.text),
        scope: 'docs/CURRENT_HANDOFF.md',
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${caveatPara.lineStart}`, caveatPara.lineStart, caveatPara.lineEnd, 'project_record')],
      });
    }
  }

  // Explicit non-local-run note in gaps so nobody mistakes repo logs for local runs.
  gaps.push({
    id: 'replaydelta:no-local-probe-run',
    kind: 'scope_limitation',
    severity: 'info',
    title: '仓库对照样本非本机亲跑结果',
    reason: '当前仅记录交接所述复现范围与仓库内对照样本的可读性/摘要；未在本机执行任何 C++/Python 探针脚本。',
    origin: 'local_observation',
    citations: expReadmeFile && expReadmeDoc
      ? [makeCitation(expReadmeFile, expReadmeDoc, 'experiments/README.md · L1', 1, Math.min(6, expReadmeDoc.lines.length), 'project_record')]
      : [],
  });

  const stageCitations: EvidenceCitation[] = [
    makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1?.lineStart ?? 1}`, h1?.lineStart ?? 1, Math.min(12, handoffDoc.lines.length), 'project_record'),
  ];
  if (currentCanPara) {
    stageCitations.push(makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${currentCanPara.lineStart}`, currentCanPara.lineStart, currentCanPara.lineEnd, 'project_record'));
  }

  return {
    profile: 'replaydelta',
    sourceClass,
    projectName,
    checkedAt,
    versionContext,
    stage: {
      stageId: 'replaydelta:handoff',
      title: conflict ? '报告开工状态冲突' : started ? '四笔订单差异报告进行中' : headingSummary || '当前交接待核对',
      projectWording: heading,
      status: conflict ? 'ambiguous' : started ? 'in_progress' : suggested ? 'limited_scope' : 'unrecorded',
      origin: 'rule_derivation',
      summary: [headingSummary, statusNote].filter(Boolean).join(' '),
      stages: [],
      citations: [...stageCitations, ...reportEvidence],
    },
    currentTasks,
    noActiveTaskReason: currentTasks.length ? null : statusNote,
    nextOwnerRole: {
      value: null,
      display: '未指定（项目未声明实施者，不猜测）',
      origin: 'rule_derivation',
      citations: [],
    },
    nextSteps,
    stopPoints,
    gaps,
    localObservations,
    confirmationPrompts,
    hasBlockingConflict: conflict,
    promotionBlockedReason: conflict ? statusNote : null,
  };
}

type TdStateKind = 'accepted_archived' | 'awaiting_owner' | 'awaiting_verification' | 'rejected' | 'in_progress';

type TdHistoricalArchive = {
  phase: string;
  candidateNum: number | null;
  rev: number | null;
  archiveCommit: string | null;
  codeCommit: string | null;
  line: number;
  summary: string;
};

type TdHistoricalRejection = {
  phase: string | null;
  candidateNum: number;
  rev: number | null;
  commit: string | null;
  line: number;
  summary: string;
};

const TD_CANDIDATE_RE = /候选\s*#(\d+)(?:\s*rev\s*(\d+))?/i;
const TD_CODE_COMMIT_RE = /(?:冻结代码|代码提交|代码|本地提交)\s*`?([0-9a-f]{7,40})`?/i;

function tdFormatSubject(phase: string | null, candidateNum: number | null, rev: number | null): string | null {
  const cand = candidateNum !== null ? `候选 #${candidateNum}${rev !== null ? ` rev ${rev}` : ''}` : null;
  if (phase && cand) return `${phase} ${cand}`;
  return phase ?? cand;
}

function tdIsParentPhaseOf(parent: string, child: string): boolean {
  return child.startsWith(`${parent}.`) || child.startsWith(`${parent}-`);
}

function tdExtractPrimaryPhase(raw: string): string | null {
  const cleaned = stripMarkdownFormatting(raw)
    // Cut trailing future-stage or prohibition clauses so "P1 已归档（待启动 P2）" extracts P1, not P2.
    .replace(/(?:待启动|暂不启动|未启动|尚未启动|不启动|不开启|前置停点)[\s\S]*$/i, '')
    .replace(/保留(?:全部)?\s*P0\/P1[\s\S]*$/i, '');
  const matches = [...cleaned.matchAll(/\b(P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?)\b/g)].map((m) => m[1]);
  if (matches.length === 0) return null;
  // Prefer non-P0 phase if P0 is mentioned alongside a higher stage (e.g., "P0 原型与 P1").
  const nonP0 = matches.find((m) => m !== 'P0');
  return nonP0 ?? matches[0];
}

function tdExtractLeadPhase(raw: string): string | null {
  const cleaned = stripMarkdownFormatting(raw);
  const m = cleaned.match(/^(?:历史退回[：:]\s*)?(P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?)\s+候选\s*#\d+/i);
  return m ? m[1] : null;
}

function tdExtractCandidate(raw: string): { candidateNum: number; rev: number | null } | null {
  const cleaned = stripMarkdownFormatting(raw);
  const m = cleaned.match(TD_CANDIDATE_RE);
  if (!m) return null;
  return {
    candidateNum: Number(m[1]),
    rev: m[2] ? Number(m[2]) : null,
  };
}

function tdClassifyClauseStates(raw: string): Set<TdStateKind> {
  const out = new Set<TdStateKind>();
  const cleaned = stripMarkdownFormatting(raw);
  const clauses = cleaned
    .split(/[。；;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const c of clauses) {
    // Ignore clauses framed strictly in past/historical tense or citing archived prior baseline dates.
    if (/^(?:此前|曾|历史|过往)|曾停在|此前待负责人|历史退回|已于\s*[0-9a-f]{7,40}\s*验收归档/.test(c)) {
      continue;
    }

    const isAwaitingOwner =
      /(?:待负责人(?:最终)?裁决|停在负责人裁决之前|停在[^。；;\n]{0,28}待负责人裁决|等待负责人[^。；;\n]{0,24}裁决|请(?:项目)?负责人[^。；;\n]{0,80}(?:决定|裁决)[^。；;\n]{0,48}(?:接受|补验|退回))/i.test(
        c,
      ) && !/已由负责人接受/.test(c);
    if (isAwaitingOwner) {
      out.add('awaiting_owner');
    }

    const isAcceptedArchived =
      /(?:已验收归档|已限定接受归档|限定接受归档|已由负责人接受(?:归档)?|负责人已?接受(?!\s*[、或/]\s*(?:补验|退回))|阶段已归档(?:停止)?|完成\s*P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?\s*阶段归档|完成归档)/.test(
        c,
      ) &&
      !/(?:尚未归档|未归档|未接受|尚未接受|不得[^。；;\n]*?等同于[^。；;\n]*?已接受|待负责人裁决|停在负责人裁决之前|请(?:项目)?负责人[^。；;\n]*?(?:决定|裁决))/.test(
        c,
      );
    if (isAcceptedArchived) {
      out.add('accepted_archived');
    }

    const isAwaitingVerification =
      /(?:待独立复验|待独立验收|待复验)/.test(c) &&
      !/(?:已通过独立复验|独立复验通过|独立复验结论\s*ACCEPT|曾待复验)/i.test(c);
    if (isAwaitingVerification) {
      out.add('awaiting_verification');
    }

    const isRejected =
      /(?:当前候选[^。；;\n]{0,16}已退回|独立复验退回|结论\s*REJECT|负责人(?:已)?(?:裁决|决定)?退回|已退回)/i.test(c) &&
      !/(?:历史退回|曾退回|接受[、或/]补验[、或/]退回|接受[、或/]退回)/.test(c);
    if (isRejected) {
      out.add('rejected');
    }

    const isInProgress =
      /(?:当前开发中|正在开发|开发中|进行中|实施中|修复中)/.test(c) &&
      !/(?:未启动|暂不启动|不启动|已完成|已归档|待负责人裁决|独立复验通过)/.test(c);
    if (isInProgress) {
      out.add('in_progress');
    }
  }
  return out;
}

function tdPickSingleState(states: Set<TdStateKind>): { state: TdStateKind | null; conflict: boolean } {
  const hasAcc = states.has('accepted_archived');
  const hasOwner = states.has('awaiting_owner');
  const hasVer = states.has('awaiting_verification');
  const hasRej = states.has('rejected');
  const hasProg = states.has('in_progress');

  // Accepted/archived is mutually exclusive with awaiting_owner / awaiting_verification / rejected / in_progress.
  if (hasAcc && (hasOwner || hasVer || hasRej || hasProg)) {
    return { state: null, conflict: true };
  }
  if (hasOwner && (hasVer || hasRej)) {
    return { state: null, conflict: true };
  }
  if (hasAcc) return { state: 'accepted_archived', conflict: false };
  if (hasOwner) return { state: 'awaiting_owner', conflict: false };
  if (hasVer) return { state: 'awaiting_verification', conflict: false };
  if (hasRej) return { state: 'rejected', conflict: false };
  if (hasProg) return { state: 'in_progress', conflict: false };
  return { state: null, conflict: false };
}

function evaluateTraceDeskProject(
  batch: ProjectReadBatch,
  projectName: string,
  sourceClass: SourceClass,
): ProjectOverview {
  const checkedAt = nowIso();
  const versionContext = buildVersionContext(batch);
  const gaps: ProjectGapItem[] = [];
  const localObservations: ProjectLocalObservation[] = [];
  const nextSteps: ProjectNextStep[] = [];
  const stopPoints: ProjectStopPoint[] = [];
  const confirmationPrompts: ProjectConfirmationPrompt[] = [];

  addMissingOrReadFailureGaps(batch, gaps);

  const handoffFile = getFile(batch, 'docs/CURRENT_HANDOFF.md');
  const handoffDoc = handoffFile?.text ? parseMarkdownDocument(handoffFile.text) : null;

  if (!handoffDoc || !handoffFile) {
    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: '缺少 docs/CURRENT_HANDOFF.md',
        projectWording: '未见当前交接',
        status: 'unrecorded',
        origin: 'local_observation',
        summary: '未找到可读的 docs/CURRENT_HANDOFF.md，无法确定 TraceDesk 当前阶段与裁决状态。',
        stages: [],
        citations: [],
      },
      currentTasks: [],
      noActiveTaskReason: '缺少当前交接文档。',
      nextOwnerRole: {
        value: null,
        display: '未指定（缺少交接文档）',
        origin: 'rule_derivation',
        citations: [],
      },
      nextSteps: [],
      stopPoints: [],
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  // 1. Classify H1 and H2 sections structurally (strictly excluding non-authoritative zones, code blocks & blockquotes).
  const h1 = handoffDoc.sections.find((s) => s.level === 1) ?? null;
  const h1Line = h1?.lineStart ?? 1;
  const h1Text = stripMarkdownFormatting(h1?.title ?? '');
  const h1Tail = h1Text.replace(/^TraceDesk\s*当前交接\s*[｜|—:\-]\s*/i, '').trim();
  const h1MetaText = h1
    ? h1.paragraphs.map((p) => stripMarkdownFormatting(p.text)).join(' ')
    : '';
  const h1MetaLine = h1?.paragraphs[0]?.lineStart ?? h1Line;

  // Parse H1 title early so section classification can distinguish historical baseline sections cleanly.
  const h1Phase = tdExtractPrimaryPhase(h1Tail);
  const h1Cand = tdExtractCandidate(h1Tail);
  const h1States = tdClassifyClauseStates(h1Tail);
  const h1StatePicked = tdPickSingleState(h1States);

  const h2AuthSections = handoffDoc.sections.filter((s) => s.level === 2 && !s.isNonAuthoritativeZone);
  const historicalArchiveSections: MarkdownSection[] = [];
  const visionSections: MarkdownSection[] = [];
  const artifactSections: MarkdownSection[] = [];
  const evidenceSections: MarkdownSection[] = [];
  let nextSec: MarkdownSection | null = null;
  const activeStatusSections: MarkdownSection[] = [];

  for (const s of h2AuthSections) {
    const t = stripMarkdownFormatting(s.title);
    const secPhaseHint = tdExtractPrimaryPhase(t);
    const isHistoricalBaselineHeading =
      /已归档历史基线|历史(?:归档)?基线|过往阶段|历史阶段归档/.test(t) ||
      (/已归档基线/.test(t) && (!h1Phase || !secPhaseHint || secPhaseHint !== h1Phase));
    if (isHistoricalBaselineHeading) {
      historicalArchiveSections.push(s);
    } else if (/愿景与长期定位|长期定位/.test(t)) {
      visionSections.push(s);
    } else if (/打包产物身份/.test(t)) {
      artifactSections.push(s);
    } else if (/文件身份/.test(t)) {
      // Excluded from activeStatusSections (handled as file identity metadata, not stage status).
    } else if (/依据与核对/.test(t)) {
      evidenceSections.push(s);
    } else if (/下一项操作与停点|下一步与停点|下一项.*停点/.test(t)) {
      nextSec = s;
    } else {
      activeStatusSections.push(s);
    }
  }

  const getAuthoritativeSubtree = (rootSec: MarkdownSection): MarkdownSection[] =>
    getSectionSubtree(handoffDoc, rootSec).filter((sub) => !sub.isNonAuthoritativeZone);

  // 2. Parse H1 metadata line (separating past archived clauses from active round metadata).
  const historicalArchives: TdHistoricalArchive[] = [];
  const addHistoricalArchive = (item: TdHistoricalArchive) => {
    const existing = historicalArchives.find((h) => h.phase === item.phase);
    if (!existing) {
      historicalArchives.push(item);
    } else {
      if (!existing.archiveCommit && item.archiveCommit) existing.archiveCommit = item.archiveCommit;
      if (!existing.codeCommit && item.codeCommit) existing.codeCommit = item.codeCommit;
      if (existing.candidateNum === null && item.candidateNum !== null) {
        existing.candidateNum = item.candidateNum;
        existing.rev = item.rev;
      }
    }
  };

  let metaPhase: string | null = null;
  let metaCand: { candidateNum: number; rev: number | null } | null = null;
  let metaCodeCommit: { hash: string; line: number } | null = null;
  let metaVerifyVerdict: string | null = null;

  if (h1MetaText) {
    // Split metadata parentheses / bullet separators cleanly.
    const metaSegments = h1MetaText
      .split(/[·（()）]+/)
      .map((seg) => seg.trim())
      .filter(Boolean);
    for (const seg of metaSegments) {
      const pastArchMatch = seg.match(
        /\b(P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?)\s*已于\s*`?([0-9a-f]{7,40})`?\s*验收归档/i,
      );
      if (pastArchMatch) {
        addHistoricalArchive({
          phase: pastArchMatch[1],
          candidateNum: null,
          rev: null,
          archiveCommit: pastArchMatch[2],
          codeCommit: null,
          line: h1MetaLine,
          summary: seg,
        });
        continue;
      }
      if (/已合入远端|接手约定|产品蓝图|愿景|系统设计|复核契约|换机|第\s*\d+\s*版|^\d{4}-\d{2}-\d{2}$/.test(seg)) {
        continue;
      }
      const p = tdExtractPrimaryPhase(seg);
      const c = tdExtractCandidate(seg);
      if (p && !metaPhase) metaPhase = p;
      if (c && (!metaCand || (metaCand.rev === null && c.rev !== null))) {
        metaCand = c;
      }
      const cm = seg.match(TD_CODE_COMMIT_RE);
      if (cm && !metaCodeCommit) {
        metaCodeCommit = { hash: cm[1], line: h1MetaLine };
      }
      const vm = seg.match(/独立复验(?:结论(?:为)?)?\s*(ACCEPT|REJECT)/i);
      if (vm && !metaVerifyVerdict) metaVerifyVerdict = vm[1].toUpperCase();
    }
  }

  // 3. Parse dedicated historical archive sections (traversing full H2 subtrees).
  for (const sec of historicalArchiveSections) {
    const subtree = getAuthoritativeSubtree(sec);
    const titleClean = stripMarkdownFormatting(sec.title);
    const bodyClean = subtree
      .flatMap((sub) => [
        stripMarkdownFormatting(sub.title),
        ...sub.paragraphs.map((p) => stripMarkdownFormatting(p.text)),
        ...sub.bullets.map((b) => stripMarkdownFormatting(b.text)),
      ])
      .join(' ');
    const phase = tdExtractPrimaryPhase(titleClean) ?? tdExtractPrimaryPhase(bodyClean);
    if (!phase) continue;
    const cand = tdExtractCandidate(titleClean) ?? tdExtractCandidate(bodyClean);
    const titleCommitMatch = titleClean.match(/\b([0-9a-f]{7,40})\b/i);
    const mainCommitMatch = bodyClean.match(/main[^0-9a-f]{0,12}([0-9a-f]{7,40})/i);
    const codeMatch = bodyClean.match(TD_CODE_COMMIT_RE);
    addHistoricalArchive({
      phase,
      candidateNum: cand?.candidateNum ?? null,
      rev: cand?.rev ?? null,
      archiveCommit: titleCommitMatch?.[1] ?? mainCommitMatch?.[1] ?? null,
      codeCommit: codeMatch?.[1] ?? null,
      line: sec.lineStart,
      summary: titleClean,
    });
  }

  // 4. Parse active status sections & next-steps section (including level >= 3 subsections!),
  //    resolving candidate evolution lists structurally instead of first-match-wins or 100-char slicing.
  const bodySignals: {
    states: Set<TdStateKind>;
    stateLine: number | null;
    phase: string | null;
    phaseLine: number | null;
    cand: { candidateNum: number; rev: number | null; line: number } | null;
    candidateCodeCommit: { hash: string; line: number } | null;
    fallbackCodeCommit: { hash: string; line: number } | null;
    verifyVerdict: string | null;
    subjectConflicts: string[];
    conflictLine: number | null;
  } = {
    states: new Set<TdStateKind>(),
    stateLine: null,
    phase: null,
    phaseLine: null,
    cand: null,
    candidateCodeCommit: null,
    fallbackCodeCommit: null,
    verifyVerdict: null,
    subjectConflicts: [],
    conflictLine: null,
  };
  let activeDecisionSec: MarkdownSection | null = null;
  let activeScopeBulletText: string | null = null;
  let activeStopBullet: { text: string; line: number } | null = null;
  const subsectionStopBullets: { text: string; line: number }[] = [];
  const historicalRejections: TdHistoricalRejection[] = [];

  const isKnownLimitationBullet = (clean: string): boolean =>
    /^(?:候选\s*#\d+\s*未重跑\s*30\s*分钟|原生桌面交互|系统休眠|物理断电|超长路径|本地灾难恢复|未接入真实项目)/.test(clean);

  const isBaselineReferenceLine = (clean: string): boolean =>
    /(?:基于|沿用|源自|参照)\s*P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?[^。\n]{0,24}(?:归档)?基线/.test(clean);

  const isSupersededOrRejectedWording = (clean: string): boolean =>
    /(?:已退回|独立复验退回|定向补验(?:退回|失败|未通过|发现)?|负责人(?:已)?(?:裁决|要求|决定)?(?:补验|退回)|后由候选\s*#\d+[^。\n]{0,24}(?:补充|修复|替代|接替)|(?:已|被)候选\s*#\d+[^。\n]{0,20}(?:替代|取代|覆盖)|结论\s*REJECT|复验未通过)/i.test(
      clean,
    );

  const isBackgroundBullet = (clean: string): boolean =>
    /^(?:交付目标|验收范围|打包与发布策略|保留的已知限制|已知限制|候选演进(?:（[^）]*）)?)[：:]/.test(clean) ||
    isKnownLimitationBullet(clean);

  const candSortKey = (c: { candidateNum: number; rev: number | null }): number =>
    c.candidateNum * 1000 + (c.rev ?? 0);

  const recordActiveLineSignals = (
    clean: string,
    line: number,
    sectionPhaseHint: string | null,
    priority: 'high' | 'normal',
    checkInternalConflict = false,
    preferCandidateCommit = false,
  ) => {
    const states = tdClassifyClauseStates(clean);
    for (const st of states) {
      bodySignals.states.add(st);
      if (bodySignals.stateLine === null) bodySignals.stateLine = line;
    }

    const isCandLedBullet = /^(?:P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?\s*)?候选\s*#\d+/i.test(clean);
    const linePhase = isCandLedBullet ? tdExtractLeadPhase(clean) : tdExtractPrimaryPhase(clean);
    const lineCand = tdExtractCandidate(clean);
    const isBaselineLine = isBaselineReferenceLine(clean);
    const hasSubjectContext =
      priority === 'high' ||
      preferCandidateCommit ||
      states.size > 0 ||
      /(?:^裁决[：:]|^停点[：:]|^当前状态[：:]|决定对|独立复验|负责人|冻结代码)/.test(clean);

    if (hasSubjectContext) {
      if (linePhase && !isBaselineLine) {
        if (!bodySignals.phase) {
          bodySignals.phase = linePhase;
          bodySignals.phaseLine = line;
        } else if (checkInternalConflict && linePhase !== bodySignals.phase) {
          bodySignals.subjectConflicts.push(
            `生效正文前后阶段不一致（${bodySignals.phase} vs ${linePhase}）。`,
          );
          if (bodySignals.conflictLine === null) bodySignals.conflictLine = line;
        }
      }
      if (lineCand) {
        if (
          !bodySignals.cand ||
          (bodySignals.cand.candidateNum === lineCand.candidateNum && bodySignals.cand.rev === null && lineCand.rev !== null)
        ) {
          bodySignals.cand = { candidateNum: lineCand.candidateNum, rev: lineCand.rev, line };
        } else if (
          bodySignals.cand.candidateNum === lineCand.candidateNum &&
          bodySignals.cand.rev !== null &&
          lineCand.rev !== null &&
          bodySignals.cand.rev !== lineCand.rev
        ) {
          bodySignals.subjectConflicts.push(
            `生效正文前后修订号不一致（候选 #${lineCand.candidateNum} rev ${bodySignals.cand.rev} vs rev ${lineCand.rev}）。`,
          );
          if (bodySignals.conflictLine === null) bodySignals.conflictLine = line;
        } else if (checkInternalConflict && lineCand.candidateNum !== bodySignals.cand.candidateNum) {
          bodySignals.subjectConflicts.push(
            `生效正文前后候选编号不一致（候选 #${bodySignals.cand.candidateNum} vs 候选 #${lineCand.candidateNum}）。`,
          );
          if (bodySignals.conflictLine === null) bodySignals.conflictLine = line;
        }
        // Also inspect repeated mentions of the SAME candidate number on an active ruling/next-step line
        // (e.g., "审阅候选 #3 rev 2 报告，决定对候选 #3 rev 1 接受") so intra-line rev mismatches are caught!
        if (checkInternalConflict && !isCandLedBullet && bodySignals.cand) {
          for (const m of clean.matchAll(/候选\s*#(\d+)(?:\s*rev\s*(\d+))?/gi)) {
            const cNum = Number(m[1]);
            const cRev = m[2] ? Number(m[2]) : null;
            if (
              cNum === bodySignals.cand.candidateNum &&
              cRev !== null &&
              bodySignals.cand.rev !== null &&
              cRev !== bodySignals.cand.rev
            ) {
              bodySignals.subjectConflicts.push(
                `生效正文前后修订号不一致（候选 #${cNum} rev ${bodySignals.cand.rev} vs rev ${cRev}）。`,
              );
              if (bodySignals.conflictLine === null) bodySignals.conflictLine = line;
            }
          }
        }
      }
      if (!isBaselineLine) {
        const cm = clean.match(TD_CODE_COMMIT_RE);
        if (cm) {
          if (preferCandidateCommit || priority === 'high') {
            if (!bodySignals.candidateCodeCommit) {
              bodySignals.candidateCodeCommit = { hash: cm[1], line };
            }
          } else if (!bodySignals.fallbackCodeCommit) {
            bodySignals.fallbackCodeCommit = { hash: cm[1], line };
          }
        }
      }
      const vm = clean.match(/独立复验(?:结论(?:为)?)?\s*(ACCEPT|REJECT)/i);
      if (vm && !bodySignals.verifyVerdict) {
        bodySignals.verifyVerdict = vm[1].toUpperCase();
      }
    }

    // Active candidate-led bullet (already filtered from superseded/historical candidates).
    if (/^(?:P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?\s*)?候选\s*#\d+/i.test(clean) && lineCand) {
      const effectivePhase = tdExtractLeadPhase(clean) ?? sectionPhaseHint;
      if (effectivePhase && !bodySignals.phase) {
        bodySignals.phase = effectivePhase;
        bodySignals.phaseLine = line;
      }
      if (!bodySignals.cand) {
        bodySignals.cand = { candidateNum: lineCand.candidateNum, rev: lineCand.rev, line };
      } else if (bodySignals.cand.candidateNum === lineCand.candidateNum && bodySignals.cand.rev === null && lineCand.rev !== null) {
        bodySignals.cand = { candidateNum: lineCand.candidateNum, rev: lineCand.rev, line };
      } else if (
        bodySignals.cand.candidateNum === lineCand.candidateNum &&
        bodySignals.cand.rev !== null &&
        lineCand.rev !== null &&
        bodySignals.cand.rev !== lineCand.rev
      ) {
        bodySignals.subjectConflicts.push(
          `生效正文前后修订号不一致（候选 #${lineCand.candidateNum} rev ${bodySignals.cand.rev} vs rev ${lineCand.rev}）。`,
        );
        if (bodySignals.conflictLine === null) bodySignals.conflictLine = line;
      }
      const cm = clean.match(TD_CODE_COMMIT_RE);
      if (cm && !bodySignals.candidateCodeCommit) {
        bodySignals.candidateCodeCommit = { hash: cm[1], line };
      }
      const vm = clean.match(/独立复验(?:结论(?:为)?)?\s*(ACCEPT|REJECT)/i);
      if (vm && !bodySignals.verifyVerdict) {
        bodySignals.verifyVerdict = vm[1].toUpperCase();
      }
    }
  };

  // Pre-collect all candidate-led bullets AND candidate-bearing level >= 3 subheadings across active status H2 subtrees
  // so evolution lists & per-candidate subheadings cleanly separate latest active candidate from historical ones!
  type CandidateLedEntry = {
    clean: string;
    line: number;
    secPhase: string | null;
    cand: { candidateNum: number; rev: number | null };
    key: number;
    supersededOrRejected: boolean;
  };
  const candidateLedEntries: CandidateLedEntry[] = [];
  const subheadingCandKeys: number[] = [];

  for (const sec of activeStatusSections) {
    const rootTitle = stripMarkdownFormatting(sec.title);
    const rootPhase = tdExtractPrimaryPhase(rootTitle);
    for (const sub of getAuthoritativeSubtree(sec)) {
      const subTitle = stripMarkdownFormatting(sub.title);
      const subPhase = (sub.level > 2 ? tdExtractLeadPhase(subTitle) ?? tdExtractPrimaryPhase(subTitle) : null) ?? rootPhase;
      if (sub.level > 2) {
        const sc = tdExtractCandidate(subTitle);
        if (sc) subheadingCandKeys.push(candSortKey(sc));
      }
      for (const b of sub.bullets) {
        const clean = stripMarkdownFormatting(b.text);
        if (isKnownLimitationBullet(clean)) continue;
        if (/^(?:P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?\s*)?候选\s*#\d+/i.test(clean)) {
          const c = tdExtractCandidate(clean);
          if (c) {
            candidateLedEntries.push({
              clean,
              line: b.line,
              secPhase: subPhase,
              cand: c,
              key: candSortKey(c),
              supersededOrRejected: isSupersededOrRejectedWording(clean),
            });
          }
        }
      }
    }
  }

  const maxCandidateKey =
    candidateLedEntries.length > 0
      ? Math.max(...candidateLedEntries.map((e) => e.key))
      : -1;
  const maxSubheadingCandKey =
    subheadingCandKeys.length > 0
      ? Math.max(maxCandidateKey, ...subheadingCandKeys)
      : maxCandidateKey;
  const candidateLedByLine = new Map<number, CandidateLedEntry>(
    candidateLedEntries.map((e) => [e.line, e]),
  );

  for (const sec of activeStatusSections) {
    const titleClean = stripMarkdownFormatting(sec.title);
    const rootPhase = tdExtractPrimaryPhase(titleClean);
    const secStates = tdClassifyClauseStates(titleClean);
    const isDecisionHeading = /负责人裁决|归档结论|验收归档|当前状态|演进与当前状态/.test(titleClean);
    if (isDecisionHeading && !activeDecisionSec) {
      activeDecisionSec = sec;
    }
    if (rootPhase && !bodySignals.phase && isDecisionHeading) {
      bodySignals.phase = rootPhase;
      bodySignals.phaseLine = sec.lineStart;
    }
    for (const st of secStates) {
      bodySignals.states.add(st);
      if (bodySignals.stateLine === null) bodySignals.stateLine = sec.lineStart;
    }

    for (const sub of getAuthoritativeSubtree(sec)) {
      const subTitle = stripMarkdownFormatting(sub.title);
      const subPhase = (sub.level > 2 ? tdExtractLeadPhase(subTitle) ?? tdExtractPrimaryPhase(subTitle) : null) ?? rootPhase;
      const subCand = sub.level > 2 ? tdExtractCandidate(subTitle) : null;
      const isStopSubheading = sub.level > 2 && /^(?:停点|禁止事项|红线)/.test(subTitle);

      if (sub.level > 2 && subCand) {
        const subKey = candSortKey(subCand);
        const subIsHistoricalWording = isSupersededOrRejectedWording(subTitle) || /历史退回/.test(subTitle);
        const refCand = h1Cand ?? metaCand;
        const isOlderSubheading =
          subKey < maxSubheadingCandKey ||
          (subIsHistoricalWording && refCand !== null && candSortKey(refCand) > subKey);
        if (isOlderSubheading) {
          const subText = [
            subTitle,
            ...sub.paragraphs.map((p) => stripMarkdownFormatting(p.text)),
            ...sub.bullets.map((b) => stripMarkdownFormatting(b.text)),
          ].join(' ');
          historicalRejections.push({
            phase: tdExtractLeadPhase(subTitle) ?? rootPhase,
            candidateNum: subCand.candidateNum,
            rev: subCand.rev,
            commit: subText.match(TD_CODE_COMMIT_RE)?.[1] ?? null,
            line: sub.lineStart,
            summary: subTitle.slice(0, 140),
          });
          continue;
        }
      }

      if (sub.level > 2) {
        // Check active level >= 3 heading itself for phase/candidate/state signals (e.g., "### 候选 #3 待负责人裁决").
        if (subCand) {
          if (
            !bodySignals.cand ||
            candSortKey(subCand) > candSortKey(bodySignals.cand) ||
            (bodySignals.cand.candidateNum === subCand.candidateNum && bodySignals.cand.rev === null && subCand.rev !== null)
          ) {
            bodySignals.cand = { candidateNum: subCand.candidateNum, rev: subCand.rev, line: sub.lineStart };
          } else if (
            bodySignals.cand.candidateNum === subCand.candidateNum &&
            bodySignals.cand.rev !== null &&
            subCand.rev !== null &&
            bodySignals.cand.rev !== subCand.rev
          ) {
            bodySignals.subjectConflicts.push(
              `生效正文前后修订号不一致（候选 #${subCand.candidateNum} rev ${bodySignals.cand.rev} vs rev ${subCand.rev}）。`,
            );
            if (bodySignals.conflictLine === null) bodySignals.conflictLine = sub.lineStart;
          }
        }
        for (const st of tdClassifyClauseStates(subTitle)) {
          bodySignals.states.add(st);
          if (bodySignals.stateLine === null) bodySignals.stateLine = sub.lineStart;
        }
      }

      for (const p of sub.paragraphs) {
        const clean = stripMarkdownFormatting(p.text);
        recordActiveLineSignals(clean, p.lineStart, subPhase, 'normal', false, Boolean(subCand));
      }

      for (const b of sub.bullets) {
        const clean = stripMarkdownFormatting(b.text);
        if (isStopSubheading) {
          subsectionStopBullets.push({ text: clean, line: b.line });
        }
        if (/^验收范围[：:]/.test(clean) && !activeScopeBulletText) {
          activeScopeBulletText = clean;
          continue;
        }
        if (/^停点[：:]/.test(clean)) {
          if (!activeStopBullet) activeStopBullet = { text: clean, line: b.line };
          recordActiveLineSignals(clean, b.line, subPhase, 'normal', true);
          continue;
        }
        if (/^历史退回/.test(clean)) {
          const rc = tdExtractCandidate(clean);
          if (rc) {
            historicalRejections.push({
              phase: tdExtractLeadPhase(clean) ?? subPhase,
              candidateNum: rc.candidateNum,
              rev: rc.rev,
              commit: clean.match(TD_CODE_COMMIT_RE)?.[1] ?? null,
              line: b.line,
              summary: clean.slice(0, 140),
            });
          }
          continue;
        }

        const candEntry = candidateLedByLine.get(b.line);
        if (candEntry) {
          const refCand = h1Cand ?? metaCand;
          const isStrictlyOlderThanEvolutionLatest = candEntry.key < maxCandidateKey;
          const isOlderRejectedComparedToH1 =
            candEntry.supersededOrRejected &&
            refCand !== null &&
            candSortKey(refCand) > candEntry.key;

          if (isStrictlyOlderThanEvolutionLatest || isOlderRejectedComparedToH1) {
            historicalRejections.push({
              // Strictly attribute historical bullet to its explicit candidate-lead phase or owning section phase,
              // NEVER letting narrative references to other stages (e.g. P1 archive or old bug text) hijack ownership!
              phase: tdExtractLeadPhase(clean) ?? candEntry.secPhase,
              candidateNum: candEntry.cand.candidateNum,
              rev: candEntry.cand.rev,
              commit: clean.match(TD_CODE_COMMIT_RE)?.[1] ?? null,
              line: b.line,
              summary: clean.slice(0, 140),
            });
            continue;
          }
          // Latest / active candidate entry: record with high candidate-commit precedence!
          recordActiveLineSignals(clean, b.line, candEntry.secPhase, 'high', true, true);
          continue;
        }

        if (isBackgroundBullet(clean)) {
          continue;
        }
        const isPrimaryRuling = /^(?:裁决|当前状态|当前结论)[：:]/.test(clean);
        recordActiveLineSignals(
          clean,
          b.line,
          subPhase,
          isPrimaryRuling ? 'high' : 'normal',
          isPrimaryRuling,
          isPrimaryRuling || Boolean(subCand),
        );
      }
    }
  }

  // Also parse `## 下一项操作与停点` (traversing its full subtree!) for stop points, responsible role & ruling target.
  let nextFirstRulingBullet: { text: string; line: number } | null = null;
  const addedStopLines = new Set<number>();
  const pushStopPoint = (text: string, line: number) => {
    if (addedStopLines.has(line)) return;
    addedStopLines.add(line);
    stopPoints.push({
      id: `tracedesk:stop:${line}`,
      text,
      scope: 'docs/CURRENT_HANDOFF.md',
      origin: 'project_record',
      citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${line}`, line, line, 'project_record')],
    });
  };

  if (nextSec) {
    for (const sub of getAuthoritativeSubtree(nextSec)) {
      for (const b of sub.bullets) {
        const clean = stripMarkdownFormatting(b.text);
        pushStopPoint(clean, b.line);
        // Ignore pure future-stage prohibition / planning bullets when extracting current active subject.
        const isFutureOnlyBullet = /^(?:P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?\s*(?:前置停点|将先开展|暂不启动)|未经(?:明确)?授权|不合入|不推送)/.test(
          clean,
        );
        if (!isFutureOnlyBullet) {
          if (!nextFirstRulingBullet) nextFirstRulingBullet = { text: clean, line: b.line };
          recordActiveLineSignals(clean, b.line, null, 'normal', true, true);
        }
      }
      for (const p of sub.paragraphs) {
        const clean = stripMarkdownFormatting(p.text);
        if ((!nextFirstRulingBullet || p.lineStart < nextFirstRulingBullet.line) &&
            /下一责任角色|等待(?:项目)?负责人|待(?:项目)?负责人决定/.test(clean)) {
          nextFirstRulingBullet = { text: clean, line: p.lineStart };
        }
        recordActiveLineSignals(clean, p.lineStart, null, 'normal', true);
      }
    }
  }
  for (const sb of subsectionStopBullets) {
    pushStopPoint(sb.text, sb.line);
  }
  if (stopPoints.length === 0 && activeStopBullet) {
    pushStopPoint(activeStopBullet.text, activeStopBullet.line);
  }

  // Check artifact section heading as fallback for rev / frozen code commit if matching current candidate.
  let artifactPhase: string | null = null;
  let artifactCand: { candidateNum: number; rev: number | null; line: number } | null = null;
  let artifactCodeCommit: { hash: string; line: number } | null = null;
  for (const sec of [...artifactSections, ...evidenceSections]) {
    const titleClean = stripMarkdownFormatting(sec.title);
    const ap = tdExtractPrimaryPhase(titleClean);
    const ac = tdExtractCandidate(titleClean);
    const am = titleClean.match(TD_CODE_COMMIT_RE);
    if (ap && !artifactPhase) artifactPhase = ap;
    if (ac && !artifactCand) artifactCand = { ...ac, line: sec.lineStart };
    if (am && !artifactCodeCommit) artifactCodeCommit = { hash: am[1], line: sec.lineStart };
  }

  // 5. Cross-check H1 vs H1 Metadata vs Active Body vs Artifact Heading for status/phase/candidate/revision conflicts!
  const bodyStatePicked = tdPickSingleState(bodySignals.states);
  const rawConflicts: string[] = [...bodySignals.subjectConflicts];
  const extraConflictLines: { label: string; line: number }[] = [];

  if (h1StatePicked.conflict) {
    rawConflicts.push(`标题「${h1Text}」自身同时包含互相矛盾的状态表述。`);
  }
  if (bodyStatePicked.conflict) {
    rawConflicts.push('交接生效正文同时声明已验收归档与待裁决/进行中等矛盾状态。');
  }
  if (
    h1StatePicked.state &&
    bodyStatePicked.state &&
    h1StatePicked.state !== bodyStatePicked.state
  ) {
    rawConflicts.push(
      `交接标题状态（${h1StatePicked.state}）与生效正文状态（${bodyStatePicked.state}）矛盾。`,
    );
  }
  if (h1Phase && bodySignals.phase && h1Phase !== bodySignals.phase) {
    rawConflicts.push(`交接标题阶段（${h1Phase}）与生效正文阶段（${bodySignals.phase}）不一致。`);
  }
  if (h1Cand && bodySignals.cand && h1Cand.candidateNum !== bodySignals.cand.candidateNum) {
    rawConflicts.push(
      `交接标题候选编号（候选 #${h1Cand.candidateNum}）与生效正文候选编号（候选 #${bodySignals.cand.candidateNum}）不一致。`,
    );
  }
  // Same-candidate revision consistency checks (omitted rev on one side is compatible; explicit rev mismatch MUST block!).
  if (
    h1Cand &&
    bodySignals.cand &&
    h1Cand.candidateNum === bodySignals.cand.candidateNum &&
    h1Cand.rev !== null &&
    bodySignals.cand.rev !== null &&
    h1Cand.rev !== bodySignals.cand.rev
  ) {
    rawConflicts.push(
      `交接标题修订号（候选 #${h1Cand.candidateNum} rev ${h1Cand.rev}）与生效正文修订号（候选 #${bodySignals.cand.candidateNum} rev ${bodySignals.cand.rev}）不一致。`,
    );
    extraConflictLines.push({ label: '生效正文修订位置', line: bodySignals.cand.line });
  }
  const metaMatchesPhase = !metaPhase || !h1Phase || metaPhase === h1Phase;
  if (
    metaMatchesPhase &&
    h1Cand &&
    metaCand &&
    h1Cand.candidateNum === metaCand.candidateNum &&
    h1Cand.rev !== null &&
    metaCand.rev !== null &&
    h1Cand.rev !== metaCand.rev
  ) {
    rawConflicts.push(
      `交接标题修订号（候选 #${h1Cand.candidateNum} rev ${h1Cand.rev}）与版本说明行修订号（候选 #${metaCand.candidateNum} rev ${metaCand.rev}）不一致。`,
    );
    extraConflictLines.push({ label: '版本说明行', line: h1MetaLine });
  }
  if (
    metaMatchesPhase &&
    bodySignals.cand &&
    metaCand &&
    bodySignals.cand.candidateNum === metaCand.candidateNum &&
    bodySignals.cand.rev !== null &&
    metaCand.rev !== null &&
    bodySignals.cand.rev !== metaCand.rev
  ) {
    rawConflicts.push(
      `生效正文修订号（候选 #${bodySignals.cand.candidateNum} rev ${bodySignals.cand.rev}）与版本说明行修订号（候选 #${metaCand.candidateNum} rev ${metaCand.rev}）不一致。`,
    );
    extraConflictLines.push({ label: '版本说明行', line: h1MetaLine });
  }
  const artifactMatchesPhase = !artifactPhase || !h1Phase || artifactPhase === h1Phase;
  if (
    artifactMatchesPhase &&
    h1Cand &&
    artifactCand &&
    h1Cand.candidateNum === artifactCand.candidateNum &&
    h1Cand.rev !== null &&
    artifactCand.rev !== null &&
    h1Cand.rev !== artifactCand.rev
  ) {
    rawConflicts.push(
      `交接标题修订号（候选 #${h1Cand.candidateNum} rev ${h1Cand.rev}）与打包产物标题修订号（候选 #${artifactCand.candidateNum} rev ${artifactCand.rev}）不一致。`,
    );
    extraConflictLines.push({ label: '打包产物标题', line: artifactCand.line });
  }
  if (
    artifactMatchesPhase &&
    bodySignals.cand &&
    artifactCand &&
    bodySignals.cand.candidateNum === artifactCand.candidateNum &&
    bodySignals.cand.rev !== null &&
    artifactCand.rev !== null &&
    bodySignals.cand.rev !== artifactCand.rev
  ) {
    rawConflicts.push(
      `生效正文修订号（候选 #${bodySignals.cand.candidateNum} rev ${bodySignals.cand.rev}）与打包产物标题修订号（候选 #${artifactCand.candidateNum} rev ${artifactCand.rev}）不一致。`,
    );
    extraConflictLines.push({ label: '打包产物标题', line: artifactCand.line });
  }

  const conflicts = [...new Set(rawConflicts)];

  if (conflicts.length > 0) {
    const conflictLine =
      bodySignals.conflictLine ??
      bodySignals.cand?.line ??
      bodySignals.phaseLine ??
      bodySignals.stateLine ??
      activeDecisionSec?.lineStart ??
      nextSec?.lineStart ??
      1;
    const citedLines = new Set<number>([h1Line]);
    const conflictCitations: EvidenceCitation[] = [
      makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · H1 (L${h1Line})`, h1Line, h1Line, 'project_record'),
    ];
    if (!citedLines.has(conflictLine)) {
      citedLines.add(conflictLine);
      conflictCitations.push(
        makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · 正文冲突位置 (L${conflictLine})`, conflictLine, conflictLine, 'project_record'),
      );
    }
    for (const extra of extraConflictLines) {
      if (!citedLines.has(extra.line)) {
        citedLines.add(extra.line);
        conflictCitations.push(
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · ${extra.label} (L${extra.line})`, extra.line, extra.line, 'project_record'),
        );
      }
    }
    gaps.push({
      id: 'tracedesk:h1-body-conflict',
      kind: 'cross_source_conflict',
      severity: 'blocker',
      title: '交接标题与生效正文冲突，已停止自动生成裁决对象',
      reason: conflicts.join(' '),
      origin: 'rule_derivation',
      citations: conflictCitations,
    });
    confirmationPrompts.push({
      fieldKey: 'tracedesk:h1-body-conflict',
      kind: 'ambiguous_source',
      title: '需人工核对交接标题与正文冲突',
      detail: `${conflicts.join(' ')} 请核对 docs/CURRENT_HANDOFF.md 原文后再确认当前阶段与候选对象。`,
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      suggestedChoices: [
        { choice: 'undecided', label: '暂不决定（先核对原文）' },
        { choice: 'defer', label: '暂缓处理' },
      ],
    });
    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: 'TraceDesk 交接标题与正文冲突，依据待核',
        projectWording: h1Text || '标题与正文冲突',
        status: 'ambiguous',
        origin: 'rule_derivation',
        summary: `${conflicts.join(' ')} 已停止自动生成裁决对象与推进建议，请展开依据人工核对原文。`,
        stages: [],
        citations: conflictCitations,
      },
      currentTasks: [],
      noActiveTaskReason: '交接标题与生效正文存在冲突，已停止自动推断活跃任务或裁决对象。',
      nextOwnerRole: {
        value: null,
        display: '依据冲突，需人工核对原文',
        origin: 'rule_derivation',
        citations: conflictCitations,
      },
      nextSteps: [
        {
          id: 'tracedesk:resolve-h1-body-conflict',
          kind: 'blocked_prerequisite',
          title: '先修正或核实交接标题与正文冲突',
          minimumAction: `核对 docs/CURRENT_HANDOFF.md 第 ${h1Line} 行标题与第 ${conflictLine} 行生效正文，消除阶段/候选号或状态矛盾后再作裁决。`,
          responsibleRole: '项目负责人',
          preconditions: conflicts,
          origin: 'rule_derivation',
          status: 'ambiguous',
          citations: conflictCitations,
        },
      ],
      stopPoints,
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: true,
      promotionBlockedReason: `交接标题与生效正文冲突：${conflicts.join(' ')}`,
    };
  }

  // 6. Merge coherent current subject & state from H1, H1 metadata, active body, and matching artifact heading.
  const currentState: TdStateKind | null = h1StatePicked.state ?? bodyStatePicked.state;
  const currentPhase = h1Phase ?? bodySignals.phase ?? metaPhase;
  const candidateNum = h1Cand?.candidateNum ?? bodySignals.cand?.candidateNum ?? metaCand?.candidateNum ?? null;
  let candidateRev = h1Cand?.rev ?? bodySignals.cand?.rev ?? metaCand?.rev ?? null;
  if (
    candidateRev === null &&
    artifactCand &&
    (candidateNum === null || artifactCand.candidateNum === candidateNum) &&
    artifactCand.rev !== null
  ) {
    candidateRev = artifactCand.rev;
  }
  let currentCodeCommit = bodySignals.candidateCodeCommit ?? metaCodeCommit ?? null;
  if (
    !currentCodeCommit &&
    artifactCodeCommit &&
    (!artifactCand || candidateNum === null || artifactCand.candidateNum === candidateNum)
  ) {
    currentCodeCommit = artifactCodeCommit;
  }
  if (!currentCodeCommit) {
    currentCodeCommit = bodySignals.fallbackCodeCommit;
  }
  const verifyVerdict = bodySignals.verifyVerdict ?? metaVerifyVerdict;
  const subjectLabel = tdFormatSubject(currentPhase, candidateNum, candidateRev);

  // Guard against missing key identity: never fabricate "P1 候选 #3" when phase or ruling target is absent!
  const missingIdentityForRuling =
    currentState !== null &&
    (!currentPhase ||
      ((currentState === 'awaiting_owner' || currentState === 'accepted_archived') &&
        candidateNum === null &&
        !currentCodeCommit));

  if (missingIdentityForRuling) {
    const idGapCitations = [
      makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · H1 (L${h1Line})`, h1Line, Math.min(h1Line + 4, handoffDoc.lines.length), 'project_record'),
    ];
    gaps.push({
      id: 'tracedesk:missing-key-identity',
      kind: 'missing_material',
      severity: 'warn',
      title: '缺少关键阶段或候选身份，依据待核',
      reason: `文档包含状态标记（${currentState}），但未在标题或生效正文中明确当前阶段编号与候选标识，无法安全生成裁决对象，绝不套用旧阶段默认值。`,
      origin: 'rule_derivation',
      citations: idGapCitations,
    });
    confirmationPrompts.push({
      fieldKey: 'tracedesk:missing-identity',
      kind: 'ambiguous_source',
      title: '缺少关键阶段/候选身份，需人工核对',
      detail: 'docs/CURRENT_HANDOFF.md 未写明当前裁决对应的阶段编号或候选编号，请先人工核对原文。',
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      suggestedChoices: [
        { choice: 'undecided', label: '暂不决定（先补充或核对原文）' },
        { choice: 'defer', label: '暂缓' },
      ],
    });
    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: `${h1Tail || 'TraceDesk 状态'}（缺少关键阶段/候选身份，依据待核）`,
        projectWording: h1Text || '缺少关键身份',
        status: 'ambiguous',
        origin: 'rule_derivation',
        summary: '当前交接缺少明确的阶段编号或候选身份，无法确认具体裁决对象，请展开依据人工核对。',
        stages: [],
        citations: idGapCitations,
      },
      currentTasks: [],
      noActiveTaskReason: '当前交接缺少关键阶段或候选身份，不自动推断裁决对象。',
      nextOwnerRole: {
        value: null,
        display: '未指定（缺少关键阶段/候选身份）',
        origin: 'rule_derivation',
        citations: idGapCitations,
      },
      nextSteps: [
        {
          id: 'tracedesk:clarify-identity',
          kind: 'unclear',
          title: '先核实当前交接对应的阶段与候选身份',
          minimumAction: '检查 docs/CURRENT_HANDOFF.md 标题与生效正文，补充或核对明确阶段号、候选编号与冻结代码提交后再作裁决。',
          responsibleRole: null,
          preconditions: ['当前交接缺少明确阶段或候选标识'],
          origin: 'rule_derivation',
          status: 'ambiguous',
          citations: idGapCitations,
        },
      ],
      stopPoints,
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  // 7. Record separated version identities (current tested_commit + historical archived baselines).
  if (currentCodeCommit && subjectLabel) {
    versionContext.identities.push({
      role: 'tested_commit',
      label:
        currentState === 'accepted_archived'
          ? `${subjectLabel} 已归档受测代码提交`
          : `${subjectLabel} 受测代码提交`,
      value: currentCodeCommit.hash,
      origin: 'project_record',
      note:
        verifyVerdict === 'ACCEPT'
          ? `对应 ${subjectLabel} 独立复验 ACCEPT 结论的冻结代码提交（与当前阅读版本分开记录）。`
          : `对应 ${subjectLabel} 在当前交接中声明的代码提交（与当前阅读版本分开记录）。`,
      citation: makeCitation(
        handoffFile,
        handoffDoc,
        `docs/CURRENT_HANDOFF.md · L${currentCodeCommit.line}`,
        currentCodeCommit.line,
        currentCodeCommit.line,
        'project_record',
      ),
    });
  }

  for (const hist of historicalArchives) {
    if (hist.phase === currentPhase) continue;
    const histLabel = tdFormatSubject(hist.phase, hist.candidateNum, hist.rev) ?? hist.phase;
    const val = hist.archiveCommit ?? hist.codeCommit;
    if (val) {
      versionContext.identities.push({
        role: 'signoff_commit',
        label: `历史已归档基线（${histLabel}）`,
        value: val,
        origin: 'project_record',
        note: `${histLabel} 历史归档记录${hist.codeCommit && hist.codeCommit !== val ? `（冻结代码 ${hist.codeCommit}）` : ''}，不属于当前活跃候选。`,
        citation: makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${hist.line}`,
          hist.line,
          hist.line,
          'project_record',
        ),
      });
    }
  }

  // Record prior rejected candidates as explicit historical context (never confused with current target).
  const priorRejected = historicalRejections.filter(
    (r) => !(r.candidateNum === candidateNum && (r.rev ?? null) === (candidateRev ?? null)),
  );
  if (priorRejected.length > 0) {
    const descList = priorRejected.map((r) => {
      const lbl = tdFormatSubject(r.phase ?? currentPhase, r.candidateNum, r.rev) ?? `候选 #${r.candidateNum}`;
      return r.commit ? `${lbl} (${r.commit})` : lbl;
    });
    gaps.push({
      id: 'tracedesk:historical-rejections',
      kind: 'scope_limitation',
      severity: 'info',
      title: '历史退回候选记录（不作为当前裁决对象）',
      reason: `已记录历史退回候选：${descList.join('、')}；历次退回与修复证据保留可查，不与当前候选混淆。`,
      origin: 'project_record',
      citations: priorRejected.map((r) =>
        makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${r.line}`, r.line, r.line, 'project_record'),
      ),
    });
  }

  // 8. Check & preserve the P1 Candidate #2 (b4cc808) 30-min soak attribution boundary cleanly (citing the dedicated line!).
  const authContentLines = handoffDoc.sections
    .filter((s) => !s.isNonAuthoritativeZone)
    .flatMap((s) => [
      ...s.paragraphs.map((p) => ({ line: p.lineStart, text: stripMarkdownFormatting(p.text) })),
      ...s.bullets.map((b) => ({ line: b.line, text: stripMarkdownFormatting(b.text) })),
    ]);

  const soakLineEntry =
    authContentLines.find(
      (entry) =>
        /历史性能结果/.test(entry.text) && /(?:30\s*分钟|1815\.6|b4cc808)/.test(entry.text),
    ) ??
    authContentLines.find(
      (entry) =>
        /b4cc808/.test(entry.text) &&
        /(?:30\s*分钟|1815\.6)/.test(entry.text) &&
        !/自身隔离克隆|TraceDesk\s*自身/.test(entry.text),
    ) ??
    authContentLines.find(
      (entry) =>
        /(?:30\s*分钟|1815\.6)/.test(entry.text) &&
        !/自身隔离克隆|TraceDesk\s*自身/.test(entry.text),
    ) ??
    null;

  if (soakLineEntry) {
    const targetRef = subjectLabel ?? currentPhase ?? '当前候选';
    gaps.push({
      id: 'tracedesk:c2-soak-boundary',
      kind: 'scope_limitation',
      severity: 'info',
      title: '历史性能数据边界：30 分钟长测仅属于 P1 候选 #2 (b4cc808)',
      reason: `P1 候选 #2（b4cc808）的 30 分钟空闲长测数据仅作 P1 候选 #2 历史参考，绝不归入 P1 候选 #3 或当前 ${targetRef}（${targetRef} 未执行 30 分钟长测）。`,
      origin: 'project_record',
      citations: [
        makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${soakLineEntry.line}`,
          soakLineEntry.line,
          soakLineEntry.line,
          'project_record',
        ),
      ],
    });
  }

  // 9. Discover explicitly mentioned future not-started phases (without marking parent phase of active stage as not_started!).
  const futurePhaseMap = new Map<string, { line: number; wording: string }>();
  const archivedPhaseSet = new Set(historicalArchives.map((h) => h.phase));
  const futureSearchLines: { line: number; text: string }[] = [];
  if (nextSec) {
    for (const sub of getAuthoritativeSubtree(nextSec)) {
      for (const b of sub.bullets) futureSearchLines.push({ line: b.line, text: stripMarkdownFormatting(b.text) });
      for (const p of sub.paragraphs) futureSearchLines.push({ line: p.lineStart, text: stripMarkdownFormatting(p.text) });
    }
  }
  for (const sb of subsectionStopBullets) futureSearchLines.push(sb);
  if (activeStopBullet) futureSearchLines.push(activeStopBullet);
  for (const vs of visionSections) {
    for (const sub of getAuthoritativeSubtree(vs)) {
      for (const p of sub.paragraphs) futureSearchLines.push({ line: p.lineStart, text: stripMarkdownFormatting(p.text) });
    }
  }

  for (const item of futureSearchLines) {
    const patterns = [
      /(?:未启动|尚未启动|暂不启动|不启动|不开启|待启动)[^。；;\n]{0,20}\b(P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?)\b/g,
      /\b(P\d+(?:\.\d+)?(?:-[A-Z0-9]+)?)\b[^。；;\n]{0,24}(?:未启动|尚未启动|暂不启动|前置停点|先开展独立[^。；;\n]{0,16}规划)/g,
    ];
    for (const pat of patterns) {
      let m: RegExpExecArray | null;
      while ((m = pat.exec(item.text)) !== null) {
        const fp = m[1];
        if (fp === 'P0' || fp === currentPhase || archivedPhaseSet.has(fp)) continue;
        if (currentPhase && tdIsParentPhaseOf(fp, currentPhase)) continue;
        if (!futurePhaseMap.has(fp)) {
          const isPlanningFirst = /规划/.test(item.text);
          futurePhaseMap.set(fp, {
            line: item.line,
            wording: isPlanningFirst ? '未启动功能开发（先做独立产品规划）' : '未启动',
          });
        }
      }
    }
  }

  // Build ordered stage rows: historical archived phases -> current phase -> future not-started phases.
  const buildStageRows = (
    curStatus: ProjectItemStatus,
    curWording: string,
    curCiteLine: number,
  ): StageRowSummary[] => {
    const rows: StageRowSummary[] = [];
    let prevPhase: string | null = 'P0';
    // Archive sections may be printed newest first. Prerequisites follow the project phases.
    const phases = [...historicalArchives].sort((a, b) => a.phase.localeCompare(b.phase, 'en', { numeric: true }));
    for (const hist of phases) {
      if (hist.phase === currentPhase) continue;
      const histLabel = tdFormatSubject(hist.phase, hist.candidateNum, hist.rev) ?? hist.phase;
      rows.push({
        stageId: hist.phase,
        prerequisite: prevPhase,
        projectWording: `已归档历史基线（${histLabel}${hist.archiveCommit ? ` · ${hist.archiveCommit.slice(0, 7)}` : ''}）`,
        status: 'limited_scope',
        releaseRecordRef: 'docs/CURRENT_HANDOFF.md',
        releaseCommit: hist.archiveCommit ?? hist.codeCommit,
        citation: makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${hist.line}`,
          hist.line,
          hist.line,
          'project_record',
        ),
      });
      prevPhase = hist.phase;
    }
    if (currentPhase) {
      rows.push({
        stageId: currentPhase,
        prerequisite: prevPhase,
        projectWording: curWording,
        status: curStatus,
        releaseRecordRef: 'docs/CURRENT_HANDOFF.md',
        releaseCommit: currentCodeCommit?.hash ?? null,
        citation: makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${curCiteLine}`,
          curCiteLine,
          Math.min(curCiteLine + 4, handoffDoc.lines.length),
          'project_record',
        ),
      });
      prevPhase = currentPhase;
    }
    for (const [fp, info] of futurePhaseMap.entries()) {
      rows.push({
        stageId: fp,
        prerequisite: prevPhase,
        projectWording: info.wording,
        status: 'not_started',
        releaseRecordRef: null,
        releaseCommit: null,
        citation: makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${info.line}`,
          info.line,
          info.line,
          'project_record',
        ),
      });
    }
    return rows;
  };

  // 10. Emit structured overview according to detected authoritative state!
  if (currentState === 'accepted_archived' && currentPhase) {
    const decisionSec = activeDecisionSec ?? h1;
    const decLineStart = decisionSec?.lineStart ?? h1Line;
    const decLineEnd = decisionSec?.lineEnd ?? Math.min(h1Line + 5, handoffDoc.lines.length);
    const candSuffix = candidateNum !== null ? `（候选 #${candidateNum}${candidateRev !== null ? ` rev ${candidateRev}` : ''}）` : '';
    const firstFuture = [...futurePhaseMap.entries()][0] ?? null;

    if (firstFuture) {
      const [fp, info] = firstFuture;
      nextSteps.push({
        id: `tracedesk:${fp.toLowerCase()}-planning-first`,
        kind: 'optional_suggestion',
        title: `${fp} 前置步骤：先开展独立产品规划与需求分析（暂不启动功能开发）`,
        minimumAction: `先明确 ${fp} 只读范围、材料格式契约、签署权边界与对照指标，经负责人确认规划后再安排 ${fp} 实现。`,
        responsibleRole: '项目负责人',
        preconditions: [`${currentPhase} 已验收归档停止`, `不得从 ${fp} 规划表述推断 ${fp} 已开工`],
        origin: 'project_record',
        status: 'not_started',
        citations: [
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${info.line}`, info.line, info.line, 'project_record'),
        ],
      });
    }

    const futureNote = firstFuture
      ? `${firstFuture[0]} 尚未启动功能开发（不得从 ${firstFuture[0]} 规划推断已开工）。`
      : '当前无后续活跃开发任务。';
    const stageId = `${currentPhase}-archived-limited-scope`;
    const title = `${currentPhase} 限定接受归档${candSuffix}`;
    const summary = activeScopeBulletText
      ? `负责人已接受 ${subjectLabel ?? currentPhase}${currentCodeCommit ? `（代码 ${currentCodeCommit.hash}）` : ''}并归档。${activeScopeBulletText} ${futureNote}`
      : `负责人已接受 ${subjectLabel ?? currentPhase}${currentCodeCommit ? `（代码 ${currentCodeCommit.hash}）` : ''}并完成归档；${futureNote}`;

    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId,
        title,
        projectWording: h1Text || `${currentPhase} 已验收归档`,
        status: 'limited_scope',
        origin: 'project_record',
        summary,
        stages: buildStageRows('limited_scope', `负责人限定接受归档${candSuffix}`, decLineStart),
        citations: [
          makeCitation(
            handoffFile,
            handoffDoc,
            `docs/CURRENT_HANDOFF.md · ${decisionSec ? stripMarkdownFormatting(decisionSec.title) : 'H1'} (L${decLineStart})`,
            decLineStart,
            Math.min(decLineStart + 6, decLineEnd),
            'project_record',
          ),
        ],
      },
      currentTasks: [],
      noActiveTaskReason: `${currentPhase} 已按限定范围接受归档；${futureNote}`,
      nextOwnerRole: {
        value: '项目负责人',
        display: firstFuture ? `项目负责人（决定何时启动 ${firstFuture[0]} 独立规划）` : '项目负责人',
        origin: 'project_record',
        citations: [
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${decLineStart}`, decLineStart, Math.min(decLineStart + 3, decLineEnd), 'project_record'),
        ],
      },
      nextSteps,
      stopPoints,
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  if (currentState === 'awaiting_owner' && currentPhase) {
    const label = subjectLabel ?? currentPhase;
    const stageId =
      candidateNum !== null
        ? `${currentPhase}-candidate-${candidateNum}-awaiting-owner`
        : `${currentPhase}-awaiting-owner`;
    const verifiedPhrase =
      verifyVerdict === 'ACCEPT' || /独立复验通过/.test(h1Tail)
        ? '独立复验通过，待负责人裁决'
        : '待负责人裁决';
    const title = `${label} ${verifiedPhrase}`;
    const histArchSummary = historicalArchives
      .filter((h) => h.phase !== currentPhase)
      .map((h) => `${h.phase} 已归档${h.archiveCommit ? `（${h.archiveCommit.slice(0, 7)}）` : ''}`)
      .join('；');
    const histRejSummary =
      priorRejected.length > 0
        ? `历史退回：${priorRejected
            .map((r) => {
              const lbl = tdFormatSubject(r.phase ?? currentPhase, r.candidateNum, r.rev) ?? `候选 #${r.candidateNum}`;
              return r.commit ? `${lbl} (${r.commit})` : lbl;
            })
            .join('、')}。`
        : '';
    const futureStopSummary =
      futurePhaseMap.size > 0
        ? `未启动/禁止提前进入：${[...futurePhaseMap.keys()].join('、')}。`
        : '';

    const summary =
      `${label}` +
      `${currentCodeCommit ? `（代码 ${currentCodeCommit.hash}）` : ''}` +
      `${verifyVerdict === 'ACCEPT' || /独立复验通过/.test(h1Tail) ? '已通过独立复验（ACCEPT），' : ''}` +
      `当前停在负责人裁决之前，等待项目负责人决定接受、补验或退回（尚未接受、未合入主线、未推送）。` +
      `${histArchSummary ? ` ${histArchSummary}。` : ''}` +
      `${histRejSummary ? ` ${histRejSummary}` : ''}` +
      `${futureStopSummary ? ` ${futureStopSummary}` : ''}`;

    const actionCiteLine = nextFirstRulingBullet?.line ?? nextSec?.lineStart ?? h1Line;
    const minAction = nextFirstRulingBullet
      ? nextFirstRulingBullet.text
      : `负责人审阅 ${label}${currentCodeCommit ? `（代码 ${currentCodeCommit.hash}）` : ''} 验收报告，决定接受、补验或退回，并明确是否授权合入与推送。`;

    nextSteps.push({
      id: 'tracedesk:owner-ruling',
      kind: 'required_next',
      title: `等待项目负责人对 ${label} 作出最终裁决`,
      minimumAction: minAction,
      responsibleRole: '项目负责人',
      preconditions: [
        ...(verifyVerdict === 'ACCEPT' || /独立复验通过/.test(h1Tail) ? ['独立复验结论为 ACCEPT'] : []),
        '工作台不能代负责人签署接受、合入或推送',
      ],
      origin: 'project_record',
      status: 'awaiting_owner',
      citations: [
        makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · L${actionCiteLine}`,
          actionCiteLine,
          nextSec ? Math.min(actionCiteLine + 2, nextSec.lineEnd) : actionCiteLine,
          'project_record',
        ),
      ],
    });

    gaps.push({
      id: 'tracedesk:awaiting-owner-ruling',
      kind: 'unverified_item',
      severity: 'info',
      title: `待项目负责人对 ${label} 作出最终裁决（尚未接受归档）`,
      reason: `${label} 尚停在负责人裁决之前，负责人未签署接受、补验或退回；不得将其等同于已接受、已合入或已推送。`,
      origin: 'project_record',
      citations: [
        makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1Line}`, h1Line, Math.min(h1Line + 4, handoffDoc.lines.length), 'project_record'),
      ],
    });

    if (!currentCodeCommit) {
      gaps.push({
        id: 'tracedesk:missing-code-commit',
        kind: 'missing_material',
        severity: 'info',
        title: `未在当前交接正文中定位到 ${label} 的冻结代码提交号`,
        reason: '当前交接未写明冻结代码提交号，已按原文留白，未套用历史提交号。',
        origin: 'rule_derivation',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1Line}`, h1Line, h1Line, 'project_record')],
      });
    }

    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId,
        title,
        projectWording: h1Text || title,
        status: 'awaiting_owner',
        origin: 'project_record',
        summary,
        stages: buildStageRows(
          'awaiting_owner',
          `${candidateNum !== null ? `候选 #${candidateNum}${candidateRev !== null ? ` rev ${candidateRev}` : ''} ` : ''}${verifiedPhrase}`,
          h1Line,
        ),
        citations: [
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1Line}`, h1Line, Math.min(h1Line + 4, handoffDoc.lines.length), 'project_record'),
        ],
      },
      currentTasks: [],
      noActiveTaskReason: `${label} 开发与独立复验均已完成，当前无活跃开发任务，停在项目负责人裁决之前。`,
      nextOwnerRole: {
        value: '项目负责人',
        display: '项目负责人',
        origin: 'project_record',
        citations: [
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${actionCiteLine}`, actionCiteLine, actionCiteLine, 'project_record'),
        ],
      },
      nextSteps,
      stopPoints,
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  if (
    (currentState === 'awaiting_verification' || currentState === 'rejected' || currentState === 'in_progress') &&
    currentPhase
  ) {
    const label = subjectLabel ?? currentPhase;
    const statusMap: Record<'awaiting_verification' | 'rejected' | 'in_progress', ProjectItemStatus> = {
      awaiting_verification: 'awaiting_verification',
      rejected: 'rejected',
      in_progress: 'in_progress',
    };
    const wordingMap: Record<'awaiting_verification' | 'rejected' | 'in_progress', string> = {
      awaiting_verification: '待独立复验',
      rejected: '已退回修复',
      in_progress: '开发中',
    };
    const roleMap: Record<'awaiting_verification' | 'rejected' | 'in_progress', string> = {
      awaiting_verification: '独立复验者',
      rejected: '唯一开发写入者',
      in_progress: '唯一开发写入者',
    };
    const itemStatus = statusMap[currentState];
    const wording = wordingMap[currentState];
    // An implementation phase can be waiting for the owner to schedule review.
    // This neither starts another development task nor implies acceptance.
    const action = nextFirstRulingBullet?.text ?? '';
    const explicitRole = action.match(/下一责任角色\s*(?:为|[：:])\s*((?:项目)?负责人|唯一开发写入者|独立复验者)/)?.[1];
    const ownerTurn = currentState === 'in_progress' && (explicitRole
      ? explicitRole.endsWith('负责人')
      : /(?:^|[，。；]\s*)(?:等待|待)(?:项目)?负责人(?:另行)?(?:安排|决定|确认)/.test(action));
    const role = ownerTurn ? '项目负责人'
      : currentState === 'in_progress' && explicitRole ? explicitRole : roleMap[currentState];
    const developing = currentState === 'in_progress' && role === '唯一开发写入者';
    const actionLine = nextFirstRulingBullet?.line ?? nextSec?.lineStart ?? h1Line;

    nextSteps.push({
      id: `tracedesk:${currentState}`,
      kind: 'required_next',
      title: `${label}：${wording}`,
      minimumAction:
        nextFirstRulingBullet?.text ?? `按当前交接由 ${role} 推进 ${label}（当前状态：${wording}）。`,
      responsibleRole: role,
      preconditions: ['以当前交接停点为准，不擅自推进后续阶段'],
      origin: 'project_record',
      status: itemStatus,
      citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${actionLine}`, actionLine, actionLine, 'project_record')],
    });

    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: `${currentPhase}-${currentState}`,
        title: `${label}（${wording}）`,
        projectWording: h1Text || `${label} ${wording}`,
        status: itemStatus,
        origin: 'project_record',
        summary: `${label}${currentCodeCommit ? `（代码 ${currentCodeCommit.hash}）` : ''}当前处于「${wording}」，下一责任角色：${role}。`,
        stages: buildStageRows(itemStatus, wording, h1Line),
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1Line}`, h1Line, Math.min(h1Line + 4, handoffDoc.lines.length), 'project_record')],
      },
      currentTasks:
        developing
          ? [
              {
                id: `tracedesk:task:${currentPhase}`,
                title: `${label} 开发实施`,
                projectWording: h1Tail || wording,
                status: 'in_progress',
                origin: 'project_record',
                ownerRole: role,
                detail: nextFirstRulingBullet?.text ?? h1Tail,
                citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${h1Line}`, h1Line, Math.min(h1Line + 4, handoffDoc.lines.length), 'project_record')],
              },
            ]
          : [],
      noActiveTaskReason:
        developing ? null : `${label} 当前状态为「${wording}」，等待 ${role} 处理。`,
      nextOwnerRole: {
        value: role,
        display: role,
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${actionLine}`, actionLine, actionLine, 'project_record')],
      },
      nextSteps,
      stopPoints,
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  // Fallback for unrecognized / draft / format-drift TraceDesk handoffs (never guesses or applies old defaults).
  gaps.push({
    id: 'tracedesk:unrecognized-state',
    kind: 'unsupported_structure',
    severity: 'warn',
    title: '未匹配到明确的 TraceDesk 裁决或归档标记，依据待确认',
    reason: 'docs/CURRENT_HANDOFF.md 生效正文中既无明确的负责人接受归档声明，也未见有效的待裁决/待复验/开发中声明（代码块、引用块与示例区已排除）。',
    origin: 'rule_derivation',
    citations: [makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md · L1', 1, Math.min(8, handoffDoc.lines.length), 'project_record')],
  });

  return {
    profile: 'tracedesk',
    sourceClass,
    projectName,
    checkedAt,
    versionContext,
    stage: {
      stageId: null,
      title: h1Text || 'TraceDesk 阶段待确认',
      projectWording: h1Text || '依据待确认',
      status: 'ambiguous',
      origin: 'rule_derivation',
      summary: '未匹配到确定的裁决/归档状态，请展开依据人工核对。',
      stages: [],
      citations: [makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md · L1', 1, Math.min(6, handoffDoc.lines.length), 'project_record')],
    },
    currentTasks: [],
    noActiveTaskReason: '当前交接未声明明确生效任务。',
    nextOwnerRole: {
      value: null,
      display: '未指定（依据待确认）',
      origin: 'rule_derivation',
      citations: [],
    },
    nextSteps: [],
    stopPoints,
    gaps,
    localObservations,
    confirmationPrompts,
    hasBlockingConflict: false,
    promotionBlockedReason: null,
  };
}

function findMappedSection(doc: ParsedMarkdown, sectionHeading: string | null): MarkdownSection | null {
  if (!sectionHeading) {
    return doc.sections.find((s) => s.level === 1 && !s.isNonAuthoritativeZone) ?? doc.sections[0] ?? null;
  }
  const cleanTarget = sectionHeading.replace(/\s*\(#[^)]+\)\s*$/, '').trim().toLowerCase();
  const anchorMatch = sectionHeading.match(/\(#([^)]+)\)/);
  if (anchorMatch) {
    const byAnchor = doc.sections.find((s) => s.anchorId?.toLowerCase() === anchorMatch[1].toLowerCase());
    if (byAnchor) return byAnchor;
  }
  return (
    doc.sections.find((s) => s.title.toLowerCase() === cleanTarget) ??
    doc.sections.find((s) => s.title.toLowerCase().includes(cleanTarget)) ??
    null
  );
}

function evaluateGenericProject(
  batch: ProjectReadBatch,
  projectName: string,
  sourceClass: SourceClass,
): ProjectOverview {
  const checkedAt = nowIso();
  const versionContext = buildVersionContext(batch);
  const gaps: ProjectGapItem[] = [];
  const localObservations: ProjectLocalObservation[] = [];
  const currentTasks: ProjectTaskItem[] = [];
  const nextSteps: ProjectNextStep[] = [];
  const stopPoints: ProjectStopPoint[] = [];
  const confirmationPrompts: ProjectConfirmationPrompt[] = [];

  addMissingOrReadFailureGaps(batch, gaps);

  const readableFiles = batch.files.filter((f) => f.meta.exists && f.meta.readable && f.text !== null);
  if (readableFiles.length === 0) {
    gaps.push({
      id: 'generic:no-docs',
      kind: 'missing_material',
      severity: 'warn',
      title: '当前未选定任何可读的项目状态文档',
      reason: '通用仓库不套用 Genesis 放行表或 ReplayDelta 探针假设；请手动选择已有状态文档及对应段落。',
      origin: 'local_observation',
      citations: [],
    });
    confirmationPrompts.push({
      fieldKey: 'manual_mapping:select_docs',
      kind: 'manual_mapping',
      title: '请手动选择此项目的现有状态文档与段落',
      detail: '可在「范围与手动映射」标签页勾选现有文档并指定状态、任务、下一步或停点所在标题。',
      boundPaths: batch.scopeConfig.allowedPaths,
      suggestedChoices: [{ choice: 'undecided', label: '稍后配置' }],
    });
    return {
      profile: 'generic',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: null,
        title: '未见项目状态记录',
        projectWording: '未配置可读状态文档',
        status: 'unrecorded',
        origin: 'local_observation',
        summary: '未发现已批准的可读状态材料，不猜测进度，不套用其他项目模板。',
        stages: [],
        citations: [],
      },
      currentTasks: [],
      noActiveTaskReason: '无可读状态文档，无法确定当前任务。',
      nextOwnerRole: {
        value: null,
        display: '未指定（无可读状态文档）',
        origin: 'rule_derivation',
        citations: [],
      },
      nextSteps: [
        {
          id: 'generic:pick-docs',
          kind: 'unclear',
          title: '下一步暂不明确（请先手动选择现有文档）',
          minimumAction: '在「范围与手动映射」选择已有项目状态文档与段落后重新核对。',
          responsibleRole: null,
          preconditions: ['选择至少一份可读文档'],
          origin: 'rule_derivation',
          status: 'unrecorded',
          citations: [],
        },
      ],
      stopPoints: [],
      gaps,
      localObservations,
      confirmationPrompts,
      hasBlockingConflict: false,
      promotionBlockedReason: null,
    };
  }

  const parsedMap = new Map<string, { file: CapturedProjectFile; doc: ParsedMarkdown }>();
  for (const f of readableFiles) {
    parsedMap.set(f.meta.relativePath, { file: f, doc: parseMarkdownDocument(f.text!) });
  }

  const mappings = batch.scopeConfig.manualMappings ?? [];
  const statusMapping = mappings.find((m) => m.role === 'status');
  const tasksMapping = mappings.find((m) => m.role === 'tasks');
  const nextMapping = mappings.find((m) => m.role === 'next_step');
  const stopMapping = mappings.find((m) => m.role === 'stop_points');

  let stageTitle = '已读取手动指定材料（状态待进一步映射）';
  let stageWording = '未指定状态段落';
  let stageStatus: ProjectItemStatus = 'unrecorded';
  let stageSummary = '';
  const stageCitations: EvidenceCitation[] = [];

  if (statusMapping) {
    const entry = parsedMap.get(statusMapping.relativePath);
    const sec = entry ? findMappedSection(entry.doc, statusMapping.sectionHeading) : null;
    if (entry && sec) {
      const sub = getSectionSubtree(entry.doc, sec);
      const bodyLines = sub.flatMap((s) => [
        ...s.paragraphs.map((p) => stripMarkdownFormatting(p.text)),
        ...s.bullets.map((b) => stripMarkdownFormatting(b.text)),
      ]);
      stageTitle = sec.title || statusMapping.relativePath;
      stageWording = bodyLines[0] ?? stageTitle;
      stageSummary = bodyLines.slice(0, 3).join(' ') || `已按手动映射定位 ${statusMapping.relativePath} 的「${stageTitle}」段落。`;
      stageStatus = inferConservativeStatusFromWording(stageWording);
      stageCitations.push(
        makeCitation(
          entry.file,
          entry.doc,
          `${statusMapping.relativePath} · ${sec.title || '顶层'} (L${sec.lineStart}-L${sec.lineEnd})`,
          sec.lineStart,
          Math.min(sec.lineStart + 10, sec.lineEnd),
          'project_record',
        ),
      );
    } else {
      gaps.push({
        id: `generic:mapping-missing:status`,
        kind: 'missing_material',
        severity: 'warn',
        title: `手动映射的状态段落未命中：${statusMapping.relativePath} / ${statusMapping.sectionHeading ?? '(顶层)'}`,
        reason: '指定文档或标题不存在，未猜测其他段落替代。',
        origin: 'local_observation',
        citations: [],
      });
    }
  } else {
    // No manual status mapping yet: report first readable doc's H1/summary conservatively as ambiguous/unmapped.
    const first = parsedMap.values().next().value!;
    const h1 = first.doc.sections.find((s) => s.level === 1 && !s.isNonAuthoritativeZone) ?? first.doc.sections[0];
    stageTitle = h1?.title || first.file.meta.relativePath;
    stageWording = h1?.paragraphs[0] ? stripMarkdownFormatting(h1.paragraphs[0].text).slice(0, 140) : stageTitle;
    stageSummary = '当前使用通用只读模式（未套用 Genesis 规则），尚未绑定具体状态段落；可在「范围与手动映射」指定各字段对应段落。';
    stageStatus = 'ambiguous';
    stageCitations.push(
      makeCitation(first.file, first.doc, `${first.file.meta.relativePath} · L${h1?.lineStart ?? 1}`, h1?.lineStart ?? 1, Math.min((h1?.lineStart ?? 1) + 6, first.doc.lines.length), 'project_record'),
    );
    confirmationPrompts.push({
      fieldKey: 'manual_mapping:generic_sections',
      kind: 'manual_mapping',
      title: '确认或调整该仓库的状态/任务/下一步段落映射',
      detail: '普通仓库未预设固定文档格式，可通过手动映射精确绑定权威段落。',
      boundPaths: readableFiles.map((f) => f.meta.relativePath),
      suggestedChoices: [
        { choice: 'adopt', label: '确认当前文档作为状态来源' },
        { choice: 'undecided', label: '暂不决定' },
      ],
    });
  }

  if (tasksMapping) {
    const entry = parsedMap.get(tasksMapping.relativePath);
    const sec = entry ? findMappedSection(entry.doc, tasksMapping.sectionHeading) : null;
    if (entry && sec) {
      const items = sec.bullets.length
        ? sec.bullets.map((b) => ({ text: stripMarkdownFormatting(b.text), line: b.line }))
        : sec.paragraphs.map((p) => ({ text: stripMarkdownFormatting(p.text), line: p.lineStart }));
      for (const item of items) {
        if (!item.text) continue;
        // Respect explicit negative/not-started phrasing!
        if (/无当前.*任务|暂无.*任务|尚未启动|未开工/.test(item.text)) {
          continue;
        }
        currentTasks.push({
          id: `generic:task:${item.line}`,
          title: item.text.slice(0, 80),
          projectWording: item.text,
          status: inferConservativeStatusFromWording(item.text),
          origin: 'project_record',
          ownerRole: null,
          detail: item.text,
          citations: [makeCitation(entry.file, entry.doc, `${tasksMapping.relativePath} · ${sec.title} (L${item.line})`, item.line, item.line, 'project_record')],
        });
      }
    }
  }

  if (nextMapping) {
    const entry = parsedMap.get(nextMapping.relativePath);
    const sec = entry ? findMappedSection(entry.doc, nextMapping.sectionHeading) : null;
    if (entry && sec) {
      const items = sec.bullets.length
        ? sec.bullets.map((b) => ({ text: stripMarkdownFormatting(b.text), line: b.line }))
        : sec.paragraphs.map((p) => ({ text: stripMarkdownFormatting(p.text), line: p.lineStart }));
      for (const item of items.slice(0, 5)) {
        if (!item.text) continue;
        const isSuggestion = /建议|可选/.test(item.text) || /建议|可选/.test(sec.title);
        nextSteps.push({
          id: `generic:next:${item.line}`,
          kind: isSuggestion ? 'optional_suggestion' : 'required_next',
          title: item.text.slice(0, 90),
          minimumAction: item.text,
          responsibleRole: null,
          preconditions: [],
          origin: 'project_record',
          status: isSuggestion ? 'suggested' : 'awaiting_owner',
          citations: [makeCitation(entry.file, entry.doc, `${nextMapping.relativePath} · ${sec.title} (L${item.line})`, item.line, item.line, 'project_record')],
        });
      }
    }
  }

  if (stopMapping) {
    const entry = parsedMap.get(stopMapping.relativePath);
    const sec = entry ? findMappedSection(entry.doc, stopMapping.sectionHeading) : null;
    if (entry && sec) {
      const items = sec.bullets.length
        ? sec.bullets.map((b) => ({ text: stripMarkdownFormatting(b.text), line: b.line }))
        : sec.paragraphs.map((p) => ({ text: stripMarkdownFormatting(p.text), line: p.lineStart }));
      for (const item of items.slice(0, 6)) {
        if (!item.text) continue;
        stopPoints.push({
          id: `generic:stop:${item.line}`,
          text: item.text,
          scope: `${stopMapping.relativePath}${sec.title ? ` · ${sec.title}` : ''}`,
          origin: 'project_record',
          citations: [makeCitation(entry.file, entry.doc, `${stopMapping.relativePath} · L${item.line}`, item.line, item.line, 'project_record')],
        });
      }
    }
  }

  for (const f of readableFiles) {
    localObservations.push({
      id: `generic:file:${f.meta.relativePath}`,
      title: `已核对只读文档：${f.meta.relativePath}`,
      status: 'verified',
      detail: `大小 ${f.meta.sizeBytes ?? 0} 字节，SHA-256 ${f.meta.sha256?.slice(0, 12)}（文档内命令与链接仅作文本数据，未执行）。`,
      citations: [makeCitation(f, parsedMap.get(f.meta.relativePath)?.doc ?? null, `${f.meta.relativePath} · L1`, 1, 1, 'local_observation')],
    });
  }

  return {
    profile: 'generic',
    sourceClass,
    projectName,
    checkedAt,
    versionContext,
    stage: {
      stageId: statusMapping?.sectionHeading ?? null,
      title: stageTitle,
      projectWording: stageWording,
      status: stageStatus,
      origin: statusMapping ? 'project_record' : 'rule_derivation',
      summary: stageSummary,
      stages: [],
      citations: stageCitations,
    },
    currentTasks,
    noActiveTaskReason:
      currentTasks.length === 0
        ? tasksMapping
          ? '所映射任务段落当前无生效任务。'
          : '尚未映射当前任务段落（不猜测活跃任务）。'
        : null,
    nextOwnerRole: {
      value: null,
      display: '未指定（通用文档未声明责任角色，不猜测）',
      origin: 'rule_derivation',
      citations: [],
    },
    nextSteps:
      nextSteps.length > 0
        ? nextSteps
        : [
            {
              id: 'generic:next-unclear',
              kind: 'unclear',
              title: '下一步暂不明确',
              minimumAction: '尚未在已选文档段落中定位到明确下一步，可在「范围与手动映射」指定对应段落。',
              responsibleRole: null,
              preconditions: [],
              origin: 'rule_derivation',
              status: 'unrecorded',
              citations: stageCitations,
            },
          ],
    stopPoints,
    gaps,
    localObservations,
    confirmationPrompts,
    hasBlockingConflict: false,
    promotionBlockedReason: null,
  };
}

function inferConservativeStatusFromWording(wording: string): ProjectItemStatus {
  if (/已退回|退回/.test(wording)) return 'rejected';
  if (/暂缓|搁置/.test(wording)) return 'deferred';
  if (/待独立验收|待复验/.test(wording)) return 'awaiting_verification';
  if (/待负责人|待本人|待裁决/.test(wording)) return 'awaiting_owner';
  if (/限定放行|限定接受|限定范围/.test(wording)) return 'limited_scope';
  if (/未启动|未开工|尚未启动/.test(wording)) return 'not_started';
  if (/建议|可选/.test(wording)) return 'suggested';
  if (/开发中|进行中|已进入/.test(wording)) return 'in_progress';
  if (/已通过|独立通过/.test(wording)) return 'passed';
  return 'ambiguous';
}

export function evaluateProjectBatch(
  batch: ProjectReadBatch,
  projectName: string,
  sourceClass: SourceClass,
): ProjectOverview {
  switch (batch.scopeConfig.profile) {
    case 'genesis':
      return evaluateGenesisProject(batch, projectName, sourceClass);
    case 'replaydelta':
      return evaluateReplayDeltaProject(batch, projectName, sourceClass);
    case 'tracedesk':
      return evaluateTraceDeskProject(batch, projectName, sourceClass);
    case 'generic':
    default:
      return evaluateGenericProject(batch, projectName, sourceClass);
  }
}

export function diffProjectSnapshots(
  before: ProjectSnapshot | null,
  after: ProjectSnapshot,
): ProjectSnapshotDiff {
  const beforeFiles = before?.sourceDigests ?? {};
  const afterFiles = after.sourceDigests ?? {};
  const allKeys = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort();

  const changedFiles: string[] = [];
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const k of allKeys) {
    const bv = beforeFiles[k] ?? null;
    const av = afterFiles[k] ?? null;
    if (bv === null && av !== null) addedFiles.push(k);
    else if (bv !== null && av === null) removedFiles.push(k);
    else if (bv !== av) changedFiles.push(k);
  }

  const beforeConflicts = new Set(
    (before?.overview.gaps ?? [])
      .filter((g) => g.kind === 'cross_source_conflict')
      .map((g) => g.title),
  );
  const afterConflicts = new Set(
    after.overview.gaps
      .filter((g) => g.kind === 'cross_source_conflict')
      .map((g) => g.title),
  );

  const newConflicts = [...afterConflicts].filter((c) => !beforeConflicts.has(c));
  const resolvedConflicts = [...beforeConflicts].filter((c) => !afterConflicts.has(c));

  const beforeStage = before ? `${before.overview.stage.title} (${before.overview.stage.projectWording})` : null;
  const afterStage = `${after.overview.stage.title} (${after.overview.stage.projectWording})`;
  const stageChanged = before !== null && beforeStage !== afterStage;
  const statusChanged = before !== null && before.overview.stage.status !== after.overview.stage.status;
  const headChanged =
    before !== null &&
    before.overview.versionContext.localHead !== after.overview.versionContext.localHead;

  const summaryLines: string[] = [];
  if (!before) {
    summaryLines.push(`初始项目概况快照：${afterStage}。`);
  } else {
    if (before.evaluatorVersion !== after.evaluatorVersion) {
      summaryLines.push(`评估器版本升级：${before.evaluatorVersion} → ${after.evaluatorVersion}`);
    }
    if (stageChanged || statusChanged) {
      summaryLines.push(`阶段/状态变化：${beforeStage} → ${afterStage}`);
    }
    if (headChanged) {
      summaryLines.push(
        `本地提交变化：${before.overview.versionContext.localHead?.slice(0, 7) ?? '无'} → ${after.overview.versionContext.localHead?.slice(0, 7) ?? '无'}`,
      );
    }
    if (changedFiles.length) summaryLines.push(`内容变更文件：${changedFiles.join(', ')}`);
    if (addedFiles.length) summaryLines.push(`新增可读文件：${addedFiles.join(', ')}`);
    if (removedFiles.length) summaryLines.push(`缺失/移除文件：${removedFiles.join(', ')}`);
    if (newConflicts.length) summaryLines.push(`新增跨来源冲突：${newConflicts.join('；')}`);
    if (resolvedConflicts.length) summaryLines.push(`已解除冲突：${resolvedConflicts.join('；')}`);
    if (summaryLines.length === 0) {
      summaryLines.push('两次快照关键字段与批准文件内容一致。');
    }
  }

  return {
    beforeId: before?.id ?? null,
    afterId: after.id,
    stageChanged,
    beforeStage,
    afterStage,
    statusChanged,
    beforeStatus: before?.overview.stage.status ?? null,
    afterStatus: after.overview.stage.status,
    headChanged,
    beforeHead: before?.overview.versionContext.localHead ?? null,
    afterHead: after.overview.versionContext.localHead ?? null,
    changedFiles,
    addedFiles,
    removedFiles,
    newConflicts,
    resolvedConflicts,
    summaryLines,
  };
}
