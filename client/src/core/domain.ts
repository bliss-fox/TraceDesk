import type {
  DecisionRecord,
  Finding,
  Frame,
  ReviewSnapshot,
  Run,
  SnapshotDiff,
  WorkspaceRecord,
} from './types.js';

export function decode(target: string, manifest: string, matcher: string): Frame {
  const m = JSON.parse(manifest);
  const k = JSON.parse(matcher);
  if (
    m?.schema !== 1 ||
    m?.closed !== true ||
    !Array.isArray(m.runs) ||
    k?.schema !== 1 ||
    !['command', 'command+step'].includes(k.key)
  ) {
    throw new Error('unknown or incomplete export');
  }
  for (const r of m.runs) {
    if (
      typeof r?.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,48}$/.test(r.id) ||
      typeof r.loaded !== 'string' ||
      !/^[a-f0-9]{64}$/.test(r.loaded) ||
      ![r.rule, r.input, r.clock, r.command, r.kind].every((v) => typeof v === 'string') ||
      typeof r.complete !== 'boolean' ||
      !Number.isSafeInteger(r.issued) ||
      !(r.step === null || (Number.isSafeInteger(r.step) && r.step >= 0))
    ) {
      throw new Error('invalid observation');
    }
  }
  return { target, runs: m.runs, key: k.key };
}

function observationGap(r: Run): string {
  return r.rule !== 'delay-v1'
    ? 'rule'
    : r.clock !== 'physics-250us'
      ? 'clock'
      : r.command !== 'drive/1/A' || r.issued !== 16
        ? 'identity-or-trigger'
        : r.kind !== 'actuator.first-use'
          ? 'event-kind'
          : r.step === null
            ? 'step'
            : '';
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',') + '}';
}

// Identical repeated exports collapse regardless of JSON key order. A reused ID with a changed body stays disputed.
export function merge(known: Run[], incoming: Run[]): Run[] {
  return [...new Map([...known, ...incoming].map((r) => [canonicalJson(r), r])).values()];
}

export function evaluate(frame: Frame, history: Run[], historicalConflict: boolean): Finding {
  const all = merge(history, frame.runs);
  const current = merge([], frame.runs);
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  for (const r of all) {
    if (ids.has(r.id)) ambiguous.add(r.id);
    ids.add(r.id);
  }
  const relevant = all.filter((r) => r.loaded === frame.target);
  const present = new Set(current.map((r) => r.id));
  const comparable = relevant.filter(
    (r) => !observationGap(r) && r.input === 'fixed-A' && !ambiguous.has(r.id),
  );
  const historicalFailures = comparable
    .filter((r) => r.step !== 17)
    .map((r) => r.id)
    .sort();
  const everSupported = comparable.some((r) => r.step === 17 && r.complete);
  const missing = comparable
    .filter((r) => !present.has(r.id))
    .map((r) => r.id)
    .sort();
  const localViolations: string[] = [];
  const collisions = [...new Set(relevant.map((r) => r.id).filter((id) => ambiguous.has(id)))].sort();
  const holds: string[] = [];
  const fails: string[] = [];
  const gaps: string[] = [];
  const deltas: Finding['deltas'] = [];

  for (const r of current) {
    if (r.loaded !== frame.target || ambiguous.has(r.id)) continue;
    const reason = observationGap(r);
    if (reason || r.step === null) {
      gaps.push(r.id + '/' + reason);
      continue;
    }
    if (!r.complete) gaps.push(r.id + '/truncated');
    if (r.input !== 'fixed-A') {
      gaps.push(r.id + '/input');
      if (r.step !== 17) localViolations.push(r.id);
      continue;
    }
    if (r.step !== 17) fails.push(r.id);
    else if (r.complete) holds.push(r.id);
    if (frame.key === 'command') deltas.push({ id: r.id, steps: r.step - 17 });
  }

  holds.sort();
  fails.sort();
  gaps.sort();
  deltas.sort((a, b) => a.id.localeCompare(b.id, 'en'));

  const timing: Finding['timing'] = fails.length
    ? holds.length
      ? 'conflict'
      : 'violation'
    : holds.length
      ? 'supported'
      : 'unverified';
  const comparison: Finding['comparison'] =
    frame.key !== 'command' ? 'recompute' : deltas.length ? 'aligned' : 'unverified';
  const disputed = historicalConflict || (everSupported && historicalFailures.length > 0);
  const action = collisions.length
    ? '隔离同编号异文，核实来源'
    : missing.length
      ? '恢复缺失原件，保留历史争议与缺口'
      : disputed
        ? '保留反证，复查运行条件与记录器'
        : fails.length
          ? '核查实际生效步偏差'
          : localViolations.length
            ? '保留单侧违规，先对齐输入再比较'
            : timing === 'unverified'
              ? '补齐当前产物的实际生效证据'
              : comparison === 'recompute'
                ? '保留单侧观察，按命令身份重算比较'
                : '仅此时序有依据，等待负责人决定';

  return {
    timing,
    comparison,
    holds,
    fails,
    gaps,
    missing,
    collisions,
    historicalConflict: disputed,
    localViolations: localViolations.sort(),
    historicalFailures,
    deltas,
    action,
  };
}

export function diffSnapshots(before: ReviewSnapshot | null, after: ReviewSnapshot): SnapshotDiff {
  const beforeRunIds = new Set(before ? before.frame.runs.map((r) => r.id) : []);
  const afterRunIds = new Set(after.frame.runs.map((r) => r.id));
  const addedRuns = [...afterRunIds].filter((id) => !beforeRunIds.has(id)).sort();
  const removedRuns = [...beforeRunIds].filter((id) => !afterRunIds.has(id)).sort();

  const beforeMissing = new Set(before ? before.result.missing : []);
  const afterMissing = new Set(after.result.missing);
  const newMissing = [...afterMissing].filter((id) => !beforeMissing.has(id)).sort();
  const resolvedMissing = [...beforeMissing].filter((id) => !afterMissing.has(id)).sort();

  const beforeFails = new Set(before ? before.result.fails : []);
  const newFailures = after.result.fails.filter((id) => !beforeFails.has(id)).sort();

  const beforeCollisions = new Set(before ? before.result.collisions : []);
  const newCollisions = after.result.collisions.filter((id) => !beforeCollisions.has(id)).sort();

  const beforeGaps = new Set(before ? before.result.gaps : []);
  const newGaps = after.result.gaps.filter((g) => !beforeGaps.has(g)).sort();

  const artifactChanged = before ? before.target !== after.target : true;
  const matcherKeyChanged = before ? before.frame.key !== after.frame.key : false;
  const beforeBranch = before?.worktree.branch ?? null;
  const afterBranch = after.worktree.branch ?? null;
  const beforeHead = before?.worktree.head ?? null;
  const afterHead = after.worktree.head ?? null;
  const worktreeDirtyChanged = before
    ? before.worktree.dirty !== after.worktree.dirty ||
      before.worktree.conflictedCount !== after.worktree.conflictedCount ||
      before.worktree.statusDigest !== after.worktree.statusDigest
    : Boolean(after.worktree.isGitRepo && (after.worktree.dirty || after.worktree.conflictedCount > 0));
  const worktreeChanged = before
    ? beforeBranch !== afterBranch ||
      beforeHead !== afterHead ||
      before.worktree.detached !== after.worktree.detached ||
      worktreeDirtyChanged
    : Boolean(after.worktree.isGitRepo);
  const timingChanged = before ? before.result.timing !== after.result.timing : true;
  const comparisonChanged = before ? before.result.comparison !== after.result.comparison : true;
  const historicalConflictAppeared = Boolean(
    after.result.historicalConflict && !(before?.result.historicalConflict ?? false),
  );
  const historicalConflictPersisted = Boolean(
    after.result.historicalConflict && (before?.result.historicalConflict ?? false),
  );
  const actionChanged = before ? before.result.action !== after.result.action : true;

  const summaryLines: string[] = [];
  if (!before) {
    summaryLines.push(`建立基线快照 #${after.id}（产物 ${after.target.slice(0, 12)}…）`);
  } else {
    if (artifactChanged) {
      summaryLines.push(
        `实际产物已替换：${before.target.slice(0, 12)}… → ${after.target.slice(0, 12)}…`,
      );
    }
    if (worktreeChanged) {
      const beforeTag = before.worktree.detached
        ? `DETACHED@${beforeHead?.slice(0, 7) ?? '-'}`
        : `${beforeBranch ?? '无分支'}@${beforeHead?.slice(0, 7) ?? '-'}`;
      const afterTag = after.worktree.detached
        ? `DETACHED@${afterHead?.slice(0, 7) ?? '-'}`
        : `${afterBranch ?? '无分支'}@${afterHead?.slice(0, 7) ?? '-'}`;
      const dirtyNote = after.worktree.conflictedCount
        ? `（含 ${after.worktree.conflictedCount} 处合并冲突）`
        : after.worktree.dirty
          ? `（存在未提交改动：staged ${after.worktree.stagedCount}, unstaged ${after.worktree.unstagedCount}, untracked ${after.worktree.untrackedCount}）`
          : '（工作区干净）';
      summaryLines.push(`工作树变化：${beforeTag} → ${afterTag}${dirtyNote}`);
    }
    if (matcherKeyChanged) {
      summaryLines.push(`比较匹配键变化：${before.frame.key} → ${after.frame.key}`);
    }
    if (addedRuns.length) summaryLines.push(`清单新增运行：${addedRuns.join(', ')}`);
    if (removedRuns.length) summaryLines.push(`清单移出运行：${removedRuns.join(', ')}`);
    if (newFailures.length) summaryLines.push(`新增违例反证：${newFailures.join(', ')}`);
    if (newMissing.length) summaryLines.push(`历史反证原件暂缺：${newMissing.join(', ')}`);
    if (resolvedMissing.length) summaryLines.push(`已找回原件：${resolvedMissing.join(', ')}`);
    if (newCollisions.length) summaryLines.push(`新增同编号异文冲突：${newCollisions.join(', ')}`);
    if (newGaps.length) summaryLines.push(`新增观察缺口：${newGaps.join(', ')}`);
    if (historicalConflictAppeared) summaryLines.push('首次出现同条件历史冲突');
    else if (historicalConflictPersisted) summaryLines.push('历史冲突仍未解决');
    if (timingChanged) summaryLines.push(`时序状态：${before.result.timing} → ${after.result.timing}`);
    if (comparisonChanged) {
      summaryLines.push(`比较状态：${before.result.comparison} → ${after.result.comparison}`);
    }
  }
  if (!summaryLines.length) {
    summaryLines.push('两次快照内容一致，无新增工程变化');
  }

  return {
    beforeId: before?.id ?? null,
    afterId: after.id,
    artifactChanged,
    beforeTarget: before?.target ?? null,
    afterTarget: after.target,
    matcherKeyChanged,
    beforeKey: before?.frame.key ?? null,
    afterKey: after.frame.key,
    worktreeChanged,
    beforeBranch,
    afterBranch,
    beforeHead,
    afterHead,
    timingChanged,
    beforeTiming: before?.result.timing ?? null,
    afterTiming: after.result.timing,
    comparisonChanged,
    beforeComparison: before?.result.comparison ?? null,
    afterComparison: after.result.comparison,
    addedRuns,
    removedRuns,
    newMissing,
    resolvedMissing,
    newFailures,
    newCollisions,
    newGaps,
    historicalConflictAppeared,
    historicalConflictPersisted,
    actionChanged,
    beforeAction: before?.result.action ?? null,
    afterAction: after.result.action,
    summaryLines,
  };
}

export function describePendingReview(
  workspace: WorkspaceRecord,
  latestReview: ReviewSnapshot | null,
  latestDecision: DecisionRecord | null,
): { needsReview: boolean; pendingReason: string | null; decisionNeedsReevaluation: boolean } {
  if (workspace.revoked) {
    return {
      needsReview: false,
      pendingReason: workspace.retainSanitized ? '已撤权（仅保留脱敏争议引用）' : '已撤权',
      decisionNeedsReevaluation: false,
    };
  }
  if (workspace.reauthRequired) {
    return {
      needsReview: true,
      pendingReason: '从备份恢复的历史资料（只读），需重新授权目录访问后方可继续核对',
      decisionNeedsReevaluation: Boolean(latestDecision),
    };
  }
  if (workspace.lastCheckState === 'unknown') {
    return {
      needsReview: true,
      pendingReason: `当前来源未知（${workspace.lastCheckReason ?? '读取失败'}），仅保留上次完整快照`,
      decisionNeedsReevaluation: Boolean(latestDecision),
    };
  }
  if (!latestReview) {
    return {
      needsReview: true,
      pendingReason: '尚未建立首个可读复核快照',
      decisionNeedsReevaluation: false,
    };
  }
  const decisionNeedsReevaluation = Boolean(
    latestDecision &&
      (latestDecision.reviewId !== latestReview.id ||
        latestDecision.fingerprint !== latestReview.fingerprint ||
        latestDecision.authGeneration !== workspace.authGeneration),
  );
  const r = latestReview.result;
  if (latestReview.worktree.isGitRepo && latestReview.worktree.conflictedCount > 0) {
    return {
      needsReview: true,
      pendingReason: `Git 工作树存在 ${latestReview.worktree.conflictedCount} 处未解决合并冲突`,
      decisionNeedsReevaluation: Boolean(latestDecision),
    };
  }
  if (r.collisions.length) {
    return {
      needsReview: true,
      pendingReason: `同编号异文冲突：${r.collisions.join(', ')}`,
      decisionNeedsReevaluation,
    };
  }
  if (r.missing.length) {
    return {
      needsReview: true,
      pendingReason: `历史反证原件暂缺：${r.missing.join(', ')}`,
      decisionNeedsReevaluation,
    };
  }
  if (r.historicalConflict || r.timing === 'conflict') {
    return {
      needsReview: true,
      pendingReason: `存在同条件反证冲突（历史失败：${r.historicalFailures.join(', ') || '见快照'}）`,
      decisionNeedsReevaluation,
    };
  }
  if (r.timing === 'violation' || r.localViolations.length) {
    return {
      needsReview: true,
      pendingReason: r.action,
      decisionNeedsReevaluation,
    };
  }
  if (r.timing === 'unverified') {
    return {
      needsReview: true,
      pendingReason: '当前产物缺少有效实际生效证据',
      decisionNeedsReevaluation,
    };
  }
  if (r.comparison === 'recompute') {
    return {
      needsReview: true,
      pendingReason: '比较匹配键已变更，需要按命令身份重算比较',
      decisionNeedsReevaluation,
    };
  }
  if (decisionNeedsReevaluation) {
    return {
      needsReview: true,
      pendingReason: `自上次决定（复核 #${latestDecision!.reviewId}）后已产生新快照 #${latestReview.id}`,
      decisionNeedsReevaluation: true,
    };
  }
  if (!latestDecision) {
    return {
      needsReview: true,
      pendingReason: '时序有单次依据，等待负责人决定',
      decisionNeedsReevaluation: false,
    };
  }
  return {
    needsReview: false,
    pendingReason: null,
    decisionNeedsReevaluation: false,
  };
}

// Export minimal sanitized request (no private absolute paths, no executable shell commands).
export function buildSanitizedHandoffRequest(
  workspace: WorkspaceRecord,
  review: ReviewSnapshot,
  decisions: DecisionRecord[],
): string {
  const r = review.result;
  const lines: string[] = [
    `# TraceDesk 脱敏复核请求 · ${workspace.label}`,
    '',
    `- 工作区编号：\`${workspace.workspaceId}\`（授权代次 #${review.authGeneration}）`,
    `- 复核快照：\`#${review.id}\` · 评估器 \`${review.evaluatorVersion}\` · 时间 ${review.createdAt}`,
    `- 当前产物摘要：\`${review.target}\``,
    `- 比较匹配键：\`${review.frame.key}\``,
    `- 工作树状态：${
      review.worktree.isGitRepo
        ? `分支 \`${review.worktree.branch ?? 'DETACHED'}\` · HEAD \`${review.worktree.head?.slice(0, 12) ?? 'unknown'}\`${review.worktree.dirty ? '（存在本地改动）' : '（干净）'}`
        : '非 Git 目录（仅文件级核对）'
    }`,
    '',
    '## 已核对状态',
    `- Genesis 单侧时序：\`${r.timing}\`（通过：${r.holds.join(', ') || '无'}；违例：${r.fails.join(', ') || '无'}）`,
    `- ReplayDelta 比较：\`${r.comparison}\``,
    `- 历史冲突：${r.historicalConflict ? `是（历史失败：${r.historicalFailures.join(', ') || '见记录'}）` : '否'}`,
    `- 缺件原件：${r.missing.join(', ') || '无'}`,
    `- 同编号异文：${r.collisions.join(', ') || '无'}`,
    `- 观察缺口：${r.gaps.join(', ') || '无'}`,
    `- 异输入单侧违规：${r.localViolations.join(', ') || '无'}`,
    '',
    '## 最小下一步请求',
    `- 建议动作：${r.action}`,
    '- 说明：本请求不包含本机绝对路径或自动执行命令；请仅按项目授权补充对应观测或原件后重新导入。',
  ];
  const latestDecision = decisions[0];
  if (latestDecision) {
    lines.push(
      '',
      '## 最近人工决定（仅供参考，不自动跨快照生效）',
      `- 决定 #${latestDecision.id}：\`${latestDecision.kind}\`（责任人：${latestDecision.owner}，基准复核 #${latestDecision.reviewId}）`,
      `- 理由：${latestDecision.rationale}`,
    );
  }
  return lines.join('\n');
}
