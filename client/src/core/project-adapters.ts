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

    // If M2.6 signoff passed at prereqRow and no explicit signoff_commit was stated in handoff (e.g. 89fff27 itself),
    // record tested_commit from prereqRow.releaseCommit if missing, and note signoff_commit cleanly.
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
    if (
      prereqRow?.stageId === 'M2.6' &&
      prereqRow.status === 'passed' &&
      !versionContext.identities.some((x) => x.role === 'signoff_commit') &&
      versionContext.localHead
    ) {
      versionContext.identities.push({
        role: 'signoff_commit',
        label: '签署记录版本',
        value: versionContext.localHead,
        origin: 'local_observation',
        note: '当前阅读提交即为签署文档所在版本（与受测提交分开记录）。',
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
  const nextSec = findSection(handoffDoc, { headingPattern: /下一项建议与停点/i, excludeNonAuthoritative: true });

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
          note: '2026-12-18 离线复现四组探针所用提交（交接说明本次未重新执行探针）。',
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
      title: '尚未交付（统一引擎仍在设计中）',
      reason: stripMarkdownFormatting(undeliveredPara.text),
      origin: 'project_record',
      citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${undeliveredPara.lineStart}`, undeliveredPara.lineStart, undeliveredPara.lineEnd, 'project_record')],
    });
  }

  // Parse suggestion next step (MUST be optional_suggestion, NOT active task!).
  const suggestionItems: string[] = [];
  if (nextSec) {
    for (const b of nextSec.bullets) {
      suggestionItems.push(stripMarkdownFormatting(b.text));
    }
    const leadSuggest = nextSec.paragraphs.find((p) => !/停点/.test(p.text));
    const stopPara = nextSec.paragraphs.find((p) => /停点/.test(p.text));

    const notStartedExplicit =
      /尚未启动/.test(leadSuggest?.text ?? '') || /尚未启动/.test(nextSec.paragraphs.map((p) => p.text).join(' '));

    nextSteps.push({
      id: 'replaydelta:suggested-four-order-report',
      kind: 'optional_suggestion',
      title: '可选下一步（仅建议，尚未启动）：首份四笔订单差异报告（三组可手算对照）',
      minimumAction:
        (leadSuggest ? stripMarkdownFormatting(leadSuggest.text) : '建议先交付能区分输入重排与实现错误的四笔订单差异报告。') +
        (suggestionItems.length
          ? ` 三组对照：${suggestionItems.map((t, i) => `(${i + 1}) ${t}`).join(' ')}`
          : ''),
      responsibleRole: null,
      preconditions: [
        notStartedExplicit ? '当前尚未启动此开发，仅作下次确定任务范围时的建议' : '需先明确任务范围与实施者',
      ],
      origin: 'project_record',
      status: 'suggested',
      citations: [
        makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · ${nextSec.title} (L${nextSec.lineStart}-L${nextSec.lineEnd})`,
          nextSec.lineStart,
          nextSec.lineEnd,
          'project_record',
        ),
      ],
    });

    confirmationPrompts.push({
      fieldKey: 'suggestion:replaydelta-four-order-report',
      kind: 'optional_suggestion',
      title: '是否将「四笔订单差异报告（三组对照）」记入我的本机安排？',
      detail: '项目交接仅列为建议且未指定实施者。此处确认仅保存在本机作为个人优先级参考，不等同于项目已开工或 Agent 已接单。',
      boundPaths: ['docs/CURRENT_HANDOFF.md'],
      suggestedChoices: [
        { choice: 'adopt', label: '采纳为本机优先安排' },
        { choice: 'defer', label: '暂缓 / 稍后决定' },
        { choice: 'reject', label: '不采纳该建议' },
      ],
    });

    if (stopPara) {
      stopPoints.push({
        id: 'replaydelta:stop-point',
        text: stripMarkdownFormatting(stopPara.text),
        scope: 'docs/CURRENT_HANDOFF.md',
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${stopPara.lineStart}`, stopPara.lineStart, stopPara.lineEnd, 'project_record')],
      });
    }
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
      stageId: 'probes-reproduced-engine-in-design',
      title: '四组探针已有复现记录；统一回放引擎处于设计阶段',
      projectWording: h1 ? stripMarkdownFormatting(h1.title) : '四组探针已复现，统一回放引擎处于设计阶段',
      status: 'limited_scope',
      origin: 'project_record',
      summary: '无阶段放行表；四组独立探针有离线复现记录，统一录制/回放/差分引擎仍在设计中，首份四笔订单差异报告尚未启动（无分母，不计算百分比）。',
      stages: [],
      citations: stageCitations,
    },
    currentTasks: [],
    noActiveTaskReason: '当前无已开工的开发任务：首份四笔订单差异报告尚未启动，下方仅列可选建议。',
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
    hasBlockingConflict: false,
    promotionBlockedReason: null,
  };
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

  const h1 = handoffDoc.sections.find((s) => s.level === 1);
  const h1Text = stripMarkdownFormatting(h1?.title ?? '');
  const ownerDecisionSec = findSection(handoffDoc, { headingPattern: /负责人裁决与\s*P1\s*归档结论/i, excludeNonAuthoritative: true });
  const nextSec = findSection(handoffDoc, { headingPattern: /下一项操作与停点/i, excludeNonAuthoritative: true });

  const allAuthText = handoffDoc.sections
    .filter((s) => !s.isNonAuthoritativeZone)
    .map((s) =>
      [s.title, ...s.paragraphs.map((p) => p.text), ...s.bullets.map((b) => b.text)].join('\n'),
    )
    .join('\n');

  const isArchivedAccepted = Boolean(
    ownerDecisionSec && /负责人\*\*接受\*\*|负责人接受|已验收归档/.test(
      [ownerDecisionSec.title, ...ownerDecisionSec.paragraphs.map((p) => p.text), ...ownerDecisionSec.bullets.map((b) => b.text)].join(' '),
    ),
  );
  const isAwaitingOwner =
    !isArchivedAccepted && /待负责人裁决|停在负责人裁决之前/.test(allAuthText);

  // Extract tested code commit (`8eb7e6b`) separately from reading commit & Candidate #2 (`b4cc808`).
  const c3CodeMatch = allAuthText.match(/候选\s*#3[^。\n]*?代码提交\s*`([0-9a-f]{7,40})`/i);
  if (c3CodeMatch) {
    versionContext.identities.push({
      role: 'tested_commit',
      label: 'P1 候选 #3 rev 2 受测代码提交',
      value: c3CodeMatch[1],
      origin: 'project_record',
      note: '独立复验给出 ACCEPT 结论所对应的冻结代码提交。',
      citation: makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md', 1, Math.min(20, handoffDoc.lines.length), 'project_record'),
    });
  }

  // Always check & preserve the Candidate #2 30-min soak attribution boundary!
  if (/30\s*分钟|1815\.6/.test(allAuthText)) {
    const soakLine = handoffDoc.lines.findIndex((l) => /30\s*分钟|1815\.6/.test(l)) + 1;
    gaps.push({
      id: 'tracedesk:c2-soak-boundary',
      kind: 'scope_limitation',
      severity: 'info',
      title: '历史性能数据边界：30 分钟长测仅属于候选 #2 (b4cc808)',
      reason: '候选 #3 rev 2 未重跑 30 分钟空闲长测，候选 #2 的内存与 CPU 性能数据仅作历史参考，绝不归入候选 #3。',
      origin: 'project_record',
      citations: [
        makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${soakLine || 1}`, soakLine || 1, soakLine || 1, 'project_record'),
      ],
    });
  }

  if (isArchivedAccepted && ownerDecisionSec) {
    // 35ba83a state: P1 accepted with limited scope & archived; P2 NOT started coding!
    const scopeBullet = ownerDecisionSec.bullets.find((b) => /验收范围/.test(b.text));
    const stopBullet = ownerDecisionSec.bullets.find((b) => /停点/.test(b.text));

    if (nextSec) {
      for (const b of nextSec.bullets) {
        stopPoints.push({
          id: `tracedesk:stop:${b.line}`,
          text: stripMarkdownFormatting(b.text),
          scope: 'docs/CURRENT_HANDOFF.md',
          origin: 'project_record',
          citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${b.line}`, b.line, b.line, 'project_record')],
        });
      }
    } else if (stopBullet) {
      stopPoints.push({
        id: `tracedesk:stop:${stopBullet.line}`,
        text: stripMarkdownFormatting(stopBullet.text),
        scope: 'docs/CURRENT_HANDOFF.md',
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${stopBullet.line}`, stopBullet.line, stopBullet.line, 'project_record')],
      });
    }

    nextSteps.push({
      id: 'tracedesk:p2-planning-first',
      kind: 'optional_suggestion',
      title: 'P2 前置步骤：先开展独立产品规划与真实工程需求分析（暂不启动功能开发）',
      minimumAction: '先明确真实项目只读范围、材料格式契约、签署权边界与价值对照指标，经负责人确认规划后再安排 P2 实现。',
      responsibleRole: '项目负责人',
      preconditions: ['P1 已验收归档停止', '不得从 P2 规划表述推断 P2 已开工'],
      origin: 'project_record',
      status: 'not_started',
      citations: [
        makeCitation(
          handoffFile,
          handoffDoc,
          `docs/CURRENT_HANDOFF.md · ${ownerDecisionSec.title} (L${ownerDecisionSec.lineStart})`,
          ownerDecisionSec.lineStart,
          ownerDecisionSec.lineEnd,
          'project_record',
        ),
      ],
    });

    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: 'P1-archived-limited-scope',
        title: 'P1 限定接受归档（候选 #3 rev 2）',
        projectWording: h1Text || 'P1 已验收归档',
        status: 'limited_scope',
        origin: 'project_record',
        summary: scopeBullet
          ? `负责人已接受 P1 候选 #3 rev 2 并归档。${stripMarkdownFormatting(scopeBullet.text)} P2 尚未启动功能开发。`
          : '负责人已接受 P1 候选 #3 rev 2（限定 Windows 本地单用户、合成工程环境）并完成归档；P2 尚未启动功能开发。',
        stages: [
          {
            stageId: 'P1',
            prerequisite: 'P0',
            projectWording: '负责人限定接受归档（候选 #3 rev 2）',
            status: 'limited_scope',
            releaseRecordRef: 'docs/CURRENT_HANDOFF.md',
            releaseCommit: null,
            citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${ownerDecisionSec.lineStart}`, ownerDecisionSec.lineStart, ownerDecisionSec.lineStart + 4, 'project_record'),
          },
          {
            stageId: 'P2',
            prerequisite: 'P1',
            projectWording: '未启动功能开发（先做独立产品规划）',
            status: 'not_started',
            releaseRecordRef: null,
            releaseCommit: null,
            citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${stopBullet?.line ?? ownerDecisionSec.lineStart}`, stopBullet?.line ?? ownerDecisionSec.lineStart, stopBullet?.line ?? ownerDecisionSec.lineEnd, 'project_record'),
          },
        ],
        citations: [
          makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · ${ownerDecisionSec.title} (L${ownerDecisionSec.lineStart})`, ownerDecisionSec.lineStart, Math.min(ownerDecisionSec.lineStart + 6, ownerDecisionSec.lineEnd), 'project_record'),
        ],
      },
      currentTasks: [],
      noActiveTaskReason: 'P1 已按限定范围接受归档；P2 尚未启动功能开发（不得从 P2 规划推断已开工）。',
      nextOwnerRole: {
        value: '项目负责人',
        display: '项目负责人（决定何时启动 P2 独立规划）',
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${ownerDecisionSec.lineStart}`, ownerDecisionSec.lineStart, ownerDecisionSec.lineStart + 3, 'project_record')],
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

  if (isAwaitingOwner) {
    // f340507 state: Independent verification PASSED (ACCEPT), awaiting owner decision!
    if (nextSec) {
      for (const b of nextSec.bullets) {
        stopPoints.push({
          id: `tracedesk:stop:${b.line}`,
          text: stripMarkdownFormatting(b.text),
          scope: 'docs/CURRENT_HANDOFF.md',
          origin: 'project_record',
          citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${b.line}`, b.line, b.line, 'project_record')],
        });
      }
    }
    nextSteps.push({
      id: 'tracedesk:owner-ruling',
      kind: 'required_next',
      title: '等待负责人对 P1 候选 #3 作出最终裁决',
      minimumAction: '负责人基于独立复验结论（ACCEPT）与已知未验范围，决定接受、补验或退回 P1 候选 #3，并明确是否授权推送与合入 main。',
      responsibleRole: '项目负责人',
      preconditions: ['独立复验结论为 ACCEPT，工作台不能代负责人签署'],
      origin: 'project_record',
      status: 'awaiting_owner',
      citations: [
        makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${nextSec?.lineStart ?? 1}`, nextSec?.lineStart ?? 1, nextSec?.lineEnd ?? 5, 'project_record'),
      ],
    });
    gaps.push({
      id: 'tracedesk:awaiting-owner-ruling',
      kind: 'unverified_item',
      severity: 'info',
      title: '待负责人最终裁决（尚未归档）',
      reason: '独立复验已通过，但负责人尚未签署接受、补验或退回裁决；不得将其等同于已接受归档。',
      origin: 'project_record',
      citations: [makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md · L1', 1, Math.min(5, handoffDoc.lines.length), 'project_record')],
    });

    return {
      profile: 'tracedesk',
      sourceClass,
      projectName,
      checkedAt,
      versionContext,
      stage: {
        stageId: 'P1-candidate-3-awaiting-owner',
        title: 'P1 候选 #3 独立复验通过，待负责人裁决',
        projectWording: h1Text || '候选 #3 独立复验通过，待负责人裁决',
        status: 'awaiting_owner',
        origin: 'project_record',
        summary: 'P1 候选 #3 rev 2 已通过独立复验（ACCEPT），当前停在负责人裁决之前，尚未归档或合入主线，P2 未启动。',
        stages: [
          {
            stageId: 'P1',
            prerequisite: 'P0',
            projectWording: '候选 #3 独立复验通过，待负责人裁决',
            status: 'awaiting_owner',
            releaseRecordRef: 'docs/CURRENT_HANDOFF.md',
            releaseCommit: null,
            citation: makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md · L1', 1, Math.min(5, handoffDoc.lines.length), 'project_record'),
          },
          {
            stageId: 'P2',
            prerequisite: 'P1',
            projectWording: '未启动',
            status: 'not_started',
            releaseRecordRef: null,
            releaseCommit: null,
            citation: makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${nextSec?.lineStart ?? 1}`, nextSec?.lineStart ?? 1, nextSec?.lineEnd ?? 5, 'project_record'),
          },
        ],
        citations: [makeCitation(handoffFile, handoffDoc, 'docs/CURRENT_HANDOFF.md · L1', 1, Math.min(5, handoffDoc.lines.length), 'project_record')],
      },
      currentTasks: [],
      noActiveTaskReason: '开发与独立复验均已完成，当前无活跃开发任务，停在负责人裁决之前。',
      nextOwnerRole: {
        value: '项目负责人',
        display: '项目负责人',
        origin: 'project_record',
        citations: [makeCitation(handoffFile, handoffDoc, `docs/CURRENT_HANDOFF.md · L${nextSec?.lineStart ?? 1}`, nextSec?.lineStart ?? 1, nextSec?.lineEnd ?? 5, 'project_record')],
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

  // Fallback for other TraceDesk revisions (format drift or earlier handoff).
  gaps.push({
    id: 'tracedesk:unrecognized-state',
    kind: 'unsupported_structure',
    severity: 'warn',
    title: '未匹配到明确的 TraceDesk 裁决或归档标记，依据待确认',
    reason: 'docs/CURRENT_HANDOFF.md 既无明确的负责人接受归档区块，也未见「待负责人裁决」标记。',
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
