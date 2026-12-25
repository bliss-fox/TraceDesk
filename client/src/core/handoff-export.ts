import type {
  AttentionFeedItem,
  CommitHistoryEntry,
  DecisionRecord,
  GlobalDigestOptions,
  HandoffExportOptions,
  LinkedWorktreeInfo,
  ProjectSnapshot,
  SnapshotDiffResult,
  TaskRecord,
  VerificationRunRecord,
  WorkspaceRecord,
  WorkspaceSummary,
} from './types.js';

export type HandoffBriefInput = {
  workspace: WorkspaceRecord;
  latestSnapshot: ProjectSnapshot | null;
  recentDiff: SnapshotDiffResult | null;
  commits: CommitHistoryEntry[];
  worktrees?: LinkedWorktreeInfo[];
  tasks: TaskRecord[];
  decisions: DecisionRecord[];
  runs: VerificationRunRecord[];
  options?: HandoffExportOptions;
};

const TASK_STATUS_LABEL: Record<TaskRecord['status'], string> = {
  in_progress: '进行中',
  blocked: '阻塞',
  open: '待办',
  done: '已完成',
  archived: '已归档',
};

const VERDICT_LABEL: Record<VerificationRunRecord['verdict'], string> = {
  pass: '通过 (PASS)',
  fail: '失败 (FAIL)',
  partial: '部分通过 (PARTIAL)',
};

/**
 * Generates a self-contained, copy/export-ready Markdown Handoff Brief for a real project.
 * Designed so another engineer (or Codex / Antigravity session) can resume immediately without old chat history.
 */
export function buildProjectHandoffBrief(input: HandoffBriefInput): string {
  const { workspace, latestSnapshot, recentDiff, commits, tasks, decisions, runs } = input;
  const opts = {
    includeRecentCommits: input.options?.includeRecentCommits ?? true,
    includeResolvedRuns: input.options?.includeResolvedRuns ?? true,
    includeDoneTasks: input.options?.includeDoneTasks ?? false,
  };

  const lines: string[] = [];
  const now = new Date().toISOString();
  const wt = latestSnapshot?.worktree ?? workspace.lastWorktree;

  lines.push(`# ${workspace.label} — 工程交接简报 (Handoff Brief)`);
  lines.push('');
  lines.push(`- **生成时间**：${now}`);
  lines.push(`- **本地路径**：\`${workspace.rootPath}\``);
  if (wt?.isGitRepo) {
    const branchText = wt.detached ? 'detached HEAD' : wt.branch ?? '(unborn)';
    const headText = wt.head ? `\`${wt.head.slice(0, 12)}\` (${wt.head})` : '无提交';
    const upstreamText = wt.upstreamRef
      ? ` · 上游 \`${wt.upstreamRef}\` (+${wt.aheadCount ?? 0} / -${wt.behindCount ?? 0})`
      : '';
    lines.push(`- **Git 状态**：分支 \`${branchText}\` · HEAD ${headText}${upstreamText}`);
    if (wt.dirty) {
      lines.push(
        `- **工作副本**：存在未提交变更（暂存 ${wt.stagedCount} / 未暂存 ${wt.unstagedCount} / 未跟踪 ${wt.untrackedCount} / 冲突 ${wt.conflictedCount}）`,
      );
    } else {
      lines.push('- **工作副本**：干净（无未提交变更）');
    }
  } else {
    lines.push('- **版本控制**：纯目录快照模式（未启用或非 Git 仓库）');
  }
  if (latestSnapshot) {
    lines.push(
      `- **最近快照**：#${latestSnapshot.id}（${latestSnapshot.createdAt}）· 文档清单进度 ${latestSnapshot.overview.checklistDone}/${latestSnapshot.overview.checklistTotal}`,
    );
  }
  lines.push('');

  // Dirty files
  if (wt?.isGitRepo && wt.dirtyFiles.length > 0) {
    lines.push('## 未提交文件清单');
    lines.push('');
    for (const f of wt.dirtyFiles.slice(0, 30)) {
      const renameNote = f.originalPath ? ` ← \`${f.originalPath}\`` : '';
      lines.push(`- \`[${f.code.trim() || f.status}]\` \`${f.path}\`${renameNote}`);
    }
    if (wt.dirtyFiles.length > 30 || wt.dirtyFilesTruncated) {
      lines.push(`- *（其余未提交文件已截断，详见工作台概览）*`);
    }
    lines.push('');
  }

  // Recent snapshot changes
  if (recentDiff && recentDiff.files.length > 0) {
    lines.push(`## 最近快照变更（${recentDiff.beforeLabel} → ${recentDiff.afterLabel}）`);
    lines.push('');
    lines.push(
      `共变更 ${recentDiff.files.length} 份跟踪文件（新增 ${recentDiff.addedCount} / 修改 ${recentDiff.modifiedCount} / 删除 ${recentDiff.removedCount}）：`,
    );
    lines.push('');
    for (const f of recentDiff.files) {
      lines.push(`- **${f.changeType.toUpperCase()}** \`${f.relativePath}\` (+${f.addedLines} / -${f.removedLines})`);
    }
    lines.push('');
  }

  // Tasks
  const activeTasks = tasks.filter(
    (t) =>
      t.status === 'blocked' ||
      t.status === 'in_progress' ||
      t.status === 'open' ||
      (opts.includeDoneTasks && t.status === 'done'),
  );
  lines.push('## 跟踪任务状态');
  lines.push('');
  if (activeTasks.length === 0) {
    lines.push('- 当前无进行中、阻塞或待办任务。');
  } else {
    const order: Record<TaskRecord['status'], number> = {
      blocked: 0,
      in_progress: 1,
      open: 2,
      done: 3,
      archived: 4,
    };
    activeTasks.sort((a, b) => order[a.status] - order[b.status]);
    for (const t of activeTasks) {
      const refBits: string[] = [];
      if (t.branchName) refBits.push(`分支 \`${t.branchName}\``);
      if (t.commitOid) refBits.push(`提交 \`${t.commitOid.slice(0, 7)}\``);
      if (t.sourceFile) refBits.push(`来源 \`${t.sourceFile}${t.sourceLine ? `:L${t.sourceLine}` : ''}\``);
      const meta = refBits.length ? ` (${refBits.join(' · ')})` : '';
      lines.push(`- **[${TASK_STATUS_LABEL[t.status]}]** ${t.title}${meta}`);
      if (t.description.trim()) {
        lines.push(`  - 说明：${t.description.trim().replace(/\r?\n/g, ' ')}`);
      }
    }
  }
  lines.push('');

  // Engineering decisions (highlight needs_revisit first!)
  const revisitDecisions = decisions.filter((d) => d.status === 'needs_revisit');
  const activeDecisions = decisions.filter((d) => d.status === 'active');
  lines.push('## 工程决策与重审提醒');
  lines.push('');
  if (revisitDecisions.length > 0) {
    lines.push('### ⚠️ 关联文件已变更，建议重审的决策');
    lines.push('');
    for (const d of revisitDecisions) {
      lines.push(`- **${d.title}**`);
      if (d.revisitReason) lines.push(`  - 重审触发：${d.revisitReason}`);
      lines.push(`  - 原理由：${d.rationale.replace(/\r?\n/g, ' ')}`);
      if (d.alternativesRejected.trim()) {
        lines.push(`  - 当初放弃的方案：${d.alternativesRejected.replace(/\r?\n/g, ' ')}`);
      }
      if (d.constraints.trim()) {
        lines.push(`  - 前提约束：${d.constraints.replace(/\r?\n/g, ' ')}`);
      }
      if (d.linkedFiles.length > 0) {
        lines.push(`  - 关联文件：${d.linkedFiles.map((p) => `\`${p}\``).join(', ')}`);
      }
    }
    lines.push('');
  }

  if (activeDecisions.length > 0) {
    lines.push('### 有效工程决策');
    lines.push('');
    for (const d of activeDecisions) {
      const filesText = d.linkedFiles.length ? ` · 关联 ${d.linkedFiles.map((p) => `\`${p}\``).join(', ')}` : '';
      lines.push(`- **${d.title}**${filesText}`);
      lines.push(`  - 理由：${d.rationale.replace(/\r?\n/g, ' ')}`);
      if (d.alternativesRejected.trim()) {
        lines.push(`  - 放弃方案：${d.alternativesRejected.replace(/\r?\n/g, ' ')}`);
      }
      if (d.constraints.trim()) {
        lines.push(`  - 约束：${d.constraints.replace(/\r?\n/g, ' ')}`);
      }
    }
    lines.push('');
  } else if (revisitDecisions.length === 0) {
    lines.push('- 暂未记录工程决策。');
    lines.push('');
  }

  // Verification runs & counterexamples
  const unresolvedFails = runs.filter((r) => r.verdict === 'fail' && !r.resolvedByRunId);
  const recentRuns = opts.includeResolvedRuns ? runs.slice(0, 12) : runs.filter((r) => !r.resolvedByRunId).slice(0, 12);

  lines.push('## 验证运行与失败反证');
  lines.push('');
  if (unresolvedFails.length > 0) {
    lines.push('### 未解决的失败反证（原失败记录已保留，不可被后续单次通过覆盖）');
    lines.push('');
    for (const r of unresolvedFails) {
      const commitBit = r.commitOid ? ` · \`${r.commitOid.slice(0, 7)}\`` : '';
      lines.push(`- **[FAIL${r.isCounterexample ? ' · 反证' : ''}]** ${r.title}${commitBit} (${r.createdAt})`);
      if (r.command.trim()) lines.push(`  - 命令：\`${r.command.trim()}\``);
      if (r.conclusion.trim()) lines.push(`  - 结论：${r.conclusion.trim().replace(/\r?\n/g, ' ')}`);
      if (r.outputExcerpt.trim()) {
        lines.push(`  - 摘录：${r.outputExcerpt.trim().replace(/\r?\n/g, ' ').slice(0, 220)}`);
      }
    }
    lines.push('');
  }

  if (recentRuns.length > 0) {
    lines.push('### 最近验证记录');
    lines.push('');
    for (const r of recentRuns) {
      const commitBit = r.commitOid ? ` · \`${r.commitOid.slice(0, 7)}\`` : '';
      const resolvedBit = r.resolvedByRunId ? ` · 已有后续关联运行` : '';
      lines.push(`- **[${VERDICT_LABEL[r.verdict]}]** ${r.title}${commitBit}${resolvedBit} (${r.createdAt})`);
      if (r.conclusion.trim()) lines.push(`  - 结论：${r.conclusion.trim().replace(/\r?\n/g, ' ')}`);
    }
    lines.push('');
  } else if (unresolvedFails.length === 0) {
    lines.push('- 暂未登记验证运行记录。');
    lines.push('');
  }

  // Linked worktrees (when multiple worktrees exist)
  if (input.worktrees && input.worktrees.length > 1) {
    lines.push('## 关联 Git Worktrees');
    lines.push('');
    for (const w of input.worktrees) {
      const br = w.branch ?? (w.detached ? 'detached' : 'unborn');
      const ab =
        w.aheadOfMain !== null && w.behindMain !== null ? ` (+${w.aheadOfMain}/-${w.behindMain} vs 主线)` : '';
      const dirtyBit =
        w.dirty === null
          ? '状态未知'
          : w.dirty
            ? `脏 (${w.stagedCount + w.unstagedCount + w.untrackedCount})`
            : '干净';
      lines.push(
        `- \`${br}\`${w.isCurrent ? ' *(当前)*' : ''}${w.isMain ? ' *(主树)*' : ''} · \`${w.shortHead ?? '—'}\`${ab} · ${dirtyBit} · \`${w.path}\``,
      );
    }
    lines.push('');
  }

  // Recent Git commits
  if (opts.includeRecentCommits && commits.length > 0) {
    lines.push('## 最近提交历史');
    lines.push('');
    for (const c of commits.slice(0, 10)) {
      lines.push(`- \`${c.shortOid}\` ${c.subject} *(${c.authorName || 'unknown'}, ${c.authoredAt.slice(0, 10)})*`);
    }
    lines.push('');
  }

  // Open gaps
  const openGaps = latestSnapshot?.overview.gaps ?? [];
  if (openGaps.length > 0) {
    lines.push('## 当前文档/仓库告警与缺口');
    lines.push('');
    for (const g of openGaps) {
      lines.push(`- **[${g.severity.toUpperCase()}]** ${g.title}：${g.detail}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

export type GlobalHandoffDigestInput = {
  summaries: WorkspaceSummary[];
  attentionFeed: AttentionFeedItem[];
  tasksByWorkspace: Map<string, TaskRecord[]>;
  decisionsByWorkspace: Map<string, DecisionRecord[]>;
  options?: GlobalDigestOptions;
};

const ATTENTION_KIND_LABEL: Record<AttentionFeedItem['kind'], string> = {
  unresolved_fail: '未解反证',
  check_error: '采集异常',
  revisit_decision: '建议重审',
  blocked_task: '阻塞任务',
};

/**
 * Generates a cross-project daily standup / multi-repository Markdown handoff digest
 * summarizing all workspaces, global attention items, active tasks, and revisit decisions.
 */
export function buildGlobalHandoffDigest(input: GlobalHandoffDigestInput): string {
  const { summaries, attentionFeed, tasksByWorkspace, decisionsByWorkspace } = input;
  const opts = {
    includeCleanRepos: input.options?.includeCleanRepos ?? true,
    includeDoneTasks: input.options?.includeDoneTasks ?? false,
  };

  const lines: string[] = [];
  const now = new Date().toISOString();
  const dirtyCount = summaries.filter((s) => s.workspace.lastWorktree?.dirty).length;
  const activeTasks = summaries.reduce(
    (sum, s) => sum + s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount,
    0,
  );
  const revisitTotal = summaries.reduce((sum, s) => sum + s.revisitDecisionCount, 0);
  const failTotal = summaries.reduce((sum, s) => sum + s.unresolvedFailCount, 0);

  lines.push('# TraceDesk — 跨项目工程总览简报 (Global Engineering Digest)');
  lines.push('');
  lines.push(`- **生成时间**：${now}`);
  lines.push(
    `- **全局概览**：已接入项目 ${summaries.length} · 有未提交变更 ${dirtyCount} · 活跃任务 ${activeTasks} · 待重审决策 ${revisitTotal} · 未解决反证 ${failTotal}`,
  );
  lines.push('');

  if (summaries.length === 0) {
    lines.push('当前工作台尚未接入本地项目。');
    lines.push('');
    return lines.join('\n');
  }

  lines.push('## 跨项目优先待处理清单');
  lines.push('');
  if (attentionFeed.length === 0) {
    lines.push('- 当前所有项目无未解反证、待重审决策、阻塞任务或采集异常。');
  } else {
    for (const item of attentionFeed) {
      lines.push(
        `- **[${ATTENTION_KIND_LABEL[item.kind]} · ${item.workspaceLabel}]** ${item.title} — ${item.detail}`,
      );
    }
  }
  lines.push('');

  lines.push('## 全部项目状态矩阵');
  lines.push('');
  lines.push('| 项目 | 分支 / HEAD | 工作副本 | 活跃任务 | 待重审 | 未解反证 | 文档清单 |');
  lines.push('| --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const s of summaries) {
    const ws = s.workspace;
    const wt = s.latestSnapshot?.worktree ?? ws.lastWorktree;
    const branchCol = wt?.isGitRepo
      ? `\`${wt.detached ? 'detached' : wt.branch ?? 'unborn'}\` @ \`${wt.head ? wt.head.slice(0, 7) : '—'}\``
      : '纯文件';
    const dirtyCol = !wt?.isGitRepo
      ? '—'
      : wt.dirty
        ? `脏 (${wt.stagedCount + wt.unstagedCount + wt.untrackedCount + wt.conflictedCount})`
        : '干净';
    const tasksCol = s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount;
    const checkCol = s.latestSnapshot
      ? `${s.latestSnapshot.overview.checklistDone}/${s.latestSnapshot.overview.checklistTotal}`
      : '—';
    const pinPrefix = ws.pinned ? '★ ' : '';
    lines.push(
      `| ${pinPrefix}${ws.label} | ${branchCol} | ${dirtyCol} | ${tasksCol} | ${s.revisitDecisionCount} | ${s.unresolvedFailCount} | ${checkCol} |`,
    );
  }
  lines.push('');

  const detailSummaries = opts.includeCleanRepos
    ? summaries
    : summaries.filter(
        (s) =>
          s.needsAttention ||
          Boolean(s.workspace.lastWorktree?.dirty) ||
          s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount > 0,
      );

  if (detailSummaries.length > 0) {
    lines.push('## 分项目进展与待办摘要');
    lines.push('');
    for (const s of detailSummaries) {
      const ws = s.workspace;
      const tasks = (tasksByWorkspace.get(ws.workspaceId) ?? []).filter(
        (t) =>
          t.status === 'blocked' ||
          t.status === 'in_progress' ||
          t.status === 'open' ||
          (opts.includeDoneTasks && t.status === 'done'),
      );
      const revisits = (decisionsByWorkspace.get(ws.workspaceId) ?? []).filter(
        (d) => d.status === 'needs_revisit',
      );
      lines.push(`### ${ws.label} (\`${ws.rootPath}\`)`);
      lines.push('');
      if (revisits.length > 0) {
        for (const d of revisits) {
          lines.push(`- **[待重审决策]** ${d.title}${d.revisitReason ? ` — ${d.revisitReason}` : ''}`);
        }
      }
      if (tasks.length > 0) {
        for (const t of tasks.slice(0, 8)) {
          lines.push(`- **[${TASK_STATUS_LABEL[t.status]}]** ${t.title}`);
        }
        if (tasks.length > 8) {
          lines.push(`- *（另有 ${tasks.length - 8} 项任务，详见单项目简报）*`);
        }
      } else if (revisits.length === 0) {
        lines.push('- 无待处理任务或待重审决策。');
      }
      lines.push('');
    }
  }

  return lines.join('\n').trim() + '\n';
}
