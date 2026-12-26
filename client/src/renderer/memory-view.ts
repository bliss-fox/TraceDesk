import type {
  DecisionRecord,
  DecisionStatus,
  LegacyArchiveBundle,
  LegacyVerdict,
  RunLinkRepairRecord,
  RunVerdict,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  VerificationRunRecord,
  WorkspaceSummary,
} from '../shared/types.js';
import {
  DECISION_STATUS_LABELS,
  esc,
  fmtTime,
  shortHash,
  TASK_PRIORITY_LABELS,
  TASK_STATUS_LABELS,
  VERDICT_LABELS,
} from './shared.js';

const LEGACY_VERDICT_BADGE: Record<LegacyVerdict, [string, string]> = {
  fail: ['历史失败 (FAIL)', 'red'],
  blocked: ['历史阻断 (BLOCKED)', 'amber'],
  unverified: ['历史未验 (UNVERIFIED)', 'gray'],
  pass: ['历史通过 (PASS)', 'green'],
};

function resolveValidFollowUpPassInView(
  run: VerificationRunRecord,
  runsById: Map<string, VerificationRunRecord>,
): VerificationRunRecord | null {
  if (run.verdict !== 'fail' || !run.resolvedByRunId || run.resolvedByRunId === run.runId) {
    return null;
  }
  const target = runsById.get(run.resolvedByRunId);
  if (!target || target.workspaceId !== run.workspaceId || target.verdict !== 'pass') {
    return null;
  }
  return target;
}

function normalizePathSetForCompare(paths: string[]): string[] {
  return [
    ...new Set(
      paths
        .map((p) => p.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
        .filter(Boolean),
    ),
  ].sort();
}

export type TasksTabHandlers = {
  onCreateTask: (input: {
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    branchName: string | null;
    commitOid: string | null;
  }) => void;
  onUpdateTask: (input: {
    taskId: string;
    title?: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchName?: string | null;
    commitOid?: string | null;
  }) => void;
  onDeleteTask: (taskId: string, title: string) => void;
  onFilterChange: (filter: TaskStatus | 'all') => void;
  onSearchChange: (query: string) => void;
  onFormCancel?: () => void;
};

export function renderTasksTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  tasks: TaskRecord[],
  statusFilter: TaskStatus | 'all',
  searchQuery: string,
  handlers: TasksTabHandlers,
): void {
  const wt = summary.latestSnapshot?.worktree ?? summary.workspace.lastWorktree;

  const filterButtons: { key: TaskStatus | 'all'; label: string }[] = [
    { key: 'all', label: `全部 (${tasks.length})` },
    { key: 'in_progress', label: `进行中 (${tasks.filter((t) => t.status === 'in_progress').length})` },
    { key: 'open', label: `待办 (${tasks.filter((t) => t.status === 'open').length})` },
    { key: 'blocked', label: `阻塞 (${tasks.filter((t) => t.status === 'blocked').length})` },
    { key: 'done', label: `已完成 (${tasks.filter((t) => t.status === 'done').length})` },
    { key: 'archived', label: `已归档 (${tasks.filter((t) => t.status === 'archived').length})` },
  ];

  const renderTaskCards = (rawQuery: string): string => {
    const q = rawQuery.trim().toLowerCase();
    const filtered = tasks.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        (t.branchName ?? '').toLowerCase().includes(q) ||
        (t.sourceFile ?? '').toLowerCase().includes(q)
      );
    });
    if (filtered.length === 0) {
      return '<p class="small muted mt-sm">该筛选下暂无跟踪任务。可在上方新建，或在「概览与提交」页从文档 <code>- [ ]</code> 复选框一键转入。</p>';
    }
    return filtered
      .map((t) => {
        const [sLabel, sTone] = TASK_STATUS_LABELS[t.status];
        const [pLabel, pTone] = TASK_PRIORITY_LABELS[t.priority];
        const statusOpts = (Object.keys(TASK_STATUS_LABELS) as TaskStatus[])
          .map((k) => `<option value="${k}" ${k === t.status ? 'selected' : ''}>${TASK_STATUS_LABELS[k][0]}</option>`)
          .join('');
        return `
          <div class="item-card ${t.status === 'blocked' ? 'fail' : ''}" data-task-id="${esc(t.taskId)}">
            <div class="between">
              <div class="row">
                <span class="pill ${sTone}">${esc(sLabel)}</span>
                ${t.priority !== 'normal' ? `<span class="pill ${pTone}">${esc(pLabel)}</span>` : ''}
                <strong>${esc(t.title)}</strong>
              </div>
              <div class="row">
                <select class="task-status-sel select-inline" aria-label="切换任务状态">
                  ${statusOpts}
                </select>
                <button type="button" class="btn quiet btn-sm task-edit-btn">编辑</button>
                <button type="button" class="btn danger btn-sm task-del-btn">删除</button>
              </div>
            </div>
            ${t.description ? `<p class="small mt-xs">${esc(t.description)}</p>` : ''}
            <div class="row xs muted mt-xs mono">
              ${t.branchName ? `<span>分支：${esc(t.branchName)}</span>` : ''}
              ${t.commitOid ? `<span>提交：${esc(shortHash(t.commitOid))}</span>` : ''}
              ${t.sourceFile ? `<span>文档来源：${esc(t.sourceFile)}${t.sourceLine ? `:L${t.sourceLine}` : ''}</span>` : ''}
              <span>更新于 ${esc(fmtTime(t.updatedAt))}</span>
            </div>
            <div class="task-edit-panel hidden mt-sm">
              <div class="stack">
                <div class="form-grid">
                  <input type="text" class="input task-edit-title" value="${esc(t.title)}" maxlength="200" aria-label="任务标题">
                  <select class="task-edit-priority" aria-label="任务优先级">
                    <option value="high" ${t.priority === 'high' ? 'selected' : ''}>高优先级</option>
                    <option value="normal" ${t.priority === 'normal' ? 'selected' : ''}>常规</option>
                    <option value="low" ${t.priority === 'low' ? 'selected' : ''}>低</option>
                  </select>
                </div>
                <div class="form-grid">
                  <input type="text" class="input mono task-edit-branch" value="${esc(t.branchName ?? '')}" placeholder="关联分支（可选）" aria-label="关联分支">
                  <input type="text" class="input mono task-edit-commit" value="${esc(t.commitOid ?? '')}" placeholder="关联提交（可选）" aria-label="关联提交">
                </div>
                <textarea class="task-edit-desc" placeholder="任务说明或验收条件">${esc(t.description)}</textarea>
                <div class="row">
                  <button type="button" class="btn primary btn-sm task-save-btn">保存修改</button>
                  <button type="button" class="btn quiet btn-sm task-cancel-btn">取消</button>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  };

  container.innerHTML = `
    <div class="panel">
      <h3>新建跟踪任务</h3>
      <form id="createTaskForm" class="stack mt-sm">
        <div class="form-grid">
          <div>
            <label class="field-label" for="taskTitle">任务标题 *</label>
            <input id="taskTitle" class="input" type="text" maxlength="200" required placeholder="例如：完成 SQLite 迁移回归测试">
          </div>
          <div class="form-grid">
            <div>
              <label class="field-label" for="taskStatus">初始状态</label>
              <select id="taskStatus">
                <option value="open">待办</option>
                <option value="in_progress" selected>进行中</option>
                <option value="blocked">阻塞</option>
                <option value="done">已完成</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="taskPriority">优先级</label>
              <select id="taskPriority">
                <option value="normal" selected>常规</option>
                <option value="high">高优先级</option>
                <option value="low">低</option>
              </select>
            </div>
          </div>
        </div>
        <div class="form-grid">
          <div>
            <label class="field-label" for="taskBranch">关联分支（自动带入当前分支）</label>
            <input id="taskBranch" class="input mono" type="text" value="${esc(wt?.branch ?? '')}" placeholder="例如：main">
          </div>
          <div>
            <label class="field-label" for="taskCommit">关联提交（自动带入当前 HEAD）</label>
            <input id="taskCommit" class="input mono" type="text" value="${esc(wt?.head ?? '')}" placeholder="可选 commit hash">
          </div>
        </div>
        <div>
          <label class="field-label" for="taskDesc">详细说明 / 停点备注</label>
          <textarea id="taskDesc" placeholder="描述交付目标、依赖或下一步操作…"></textarea>
        </div>
        <div>
          <button type="submit" class="btn primary">+ 创建任务</button>
        </div>
      </form>
    </div>

    <div class="panel">
      <div class="toolbar-row">
        <h3>项目任务列表</h3>
        <div class="row">
          <input
            id="taskSearchInput"
            class="input input-compact"
            type="search"
            value="${esc(searchQuery)}"
            placeholder="筛选任务标题、分支或来源…"
            aria-label="筛选任务"
          >
          <div class="filter-pills">
            ${filterButtons
              .map(
                (f) =>
                  `<button type="button" class="filter-pill ${statusFilter === f.key ? 'active' : ''}" data-filter="${f.key}">${esc(f.label)}</button>`,
              )
              .join('')}
          </div>
        </div>
      </div>
      <div id="taskListContainer" class="stack mt-sm"></div>
    </div>
  `;

  const listEl = container.querySelector('#taskListContainer') as HTMLElement;
  const wireTaskListEvents = () => {
    for (const card of listEl.querySelectorAll<HTMLElement>('[data-task-id]')) {
      const taskId = card.dataset.taskId!;
      const titleText = card.querySelector('strong')?.textContent ?? '';
      card.querySelector<HTMLSelectElement>('.task-status-sel')?.addEventListener('change', (e) => {
        handlers.onUpdateTask({ taskId, status: (e.target as HTMLSelectElement).value as TaskStatus });
      });
      card.querySelector<HTMLButtonElement>('.task-del-btn')?.addEventListener('click', () => {
        handlers.onDeleteTask(taskId, titleText);
      });
      const editPanel = card.querySelector<HTMLElement>('.task-edit-panel')!;
      card.querySelector<HTMLButtonElement>('.task-edit-btn')?.addEventListener('click', () => {
        const willClose = !editPanel.classList.contains('hidden');
        editPanel.classList.toggle('hidden');
        if (willClose) handlers.onFormCancel?.();
      });
      card.querySelector<HTMLButtonElement>('.task-cancel-btn')?.addEventListener('click', () => {
        editPanel.classList.add('hidden');
        handlers.onFormCancel?.();
      });
      card.querySelector<HTMLButtonElement>('.task-save-btn')?.addEventListener('click', () => {
        const nextTitle = (card.querySelector('.task-edit-title') as HTMLInputElement).value.trim();
        const nextDesc = (card.querySelector('.task-edit-desc') as HTMLTextAreaElement).value.trim();
        const nextPriority = (card.querySelector('.task-edit-priority') as HTMLSelectElement).value as TaskPriority;
        const nextBranch = (card.querySelector('.task-edit-branch') as HTMLInputElement).value.trim() || null;
        const nextCommit = (card.querySelector('.task-edit-commit') as HTMLInputElement).value.trim() || null;
        if (!nextTitle) return;
        handlers.onUpdateTask({
          taskId,
          title: nextTitle,
          description: nextDesc,
          priority: nextPriority,
          branchName: nextBranch,
          commitOid: nextCommit,
        });
      });
    }
  };

  const paintTasks = (q: string) => {
    listEl.innerHTML = renderTaskCards(q);
    wireTaskListEvents();
  };
  paintTasks(searchQuery);

  container.querySelector('#createTaskForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = (container.querySelector('#taskTitle') as HTMLInputElement).value.trim();
    if (!title) return;
    handlers.onCreateTask({
      title,
      description: (container.querySelector('#taskDesc') as HTMLTextAreaElement).value.trim(),
      status: (container.querySelector('#taskStatus') as HTMLSelectElement).value as TaskStatus,
      priority: (container.querySelector('#taskPriority') as HTMLSelectElement).value as TaskPriority,
      branchName: (container.querySelector('#taskBranch') as HTMLInputElement).value.trim() || null,
      commitOid: (container.querySelector('#taskCommit') as HTMLInputElement).value.trim() || null,
    });
  });

  const searchInput = container.querySelector('#taskSearchInput') as HTMLInputElement;
  searchInput.addEventListener('input', () => {
    handlers.onSearchChange(searchInput.value);
    paintTasks(searchInput.value);
  });

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
    btn.addEventListener('click', () => handlers.onFilterChange(btn.dataset.filter as TaskStatus | 'all'));
  }
}

export type RunFilterKey = 'all' | 'unresolved_fail' | RunVerdict;

export type MemoryFilterState = {
  decisionStatus: DecisionStatus | 'all';
  decisionQuery: string;
  runFilter: RunFilterKey;
  runQuery: string;
};

export type MemoryTabHandlers = {
  onCreateDecision: (input: {
    title: string;
    rationale: string;
    alternativesRejected: string;
    constraints: string;
    linkedFiles: string[];
    linkedCommit: string | null;
  }) => void;
  onUpdateDecision: (input: {
    decisionId: string;
    title?: string;
    rationale?: string;
    alternativesRejected?: string;
    constraints?: string;
    status?: DecisionStatus;
    linkedFiles?: string[];
    linkedCommit?: string | null;
    reconfirmActive?: boolean;
    acknowledgementReason?: string | null;
  }) => void;
  onReconfirmDecision: (decisionId: string, title: string) => void;
  onDeleteDecision: (decisionId: string, title: string) => void;
  onInspectLinkedFileDiff: (decisionId: string, relativePath: string) => void;
  onCreateRun: (input: {
    title: string;
    verdict: RunVerdict;
    command: string;
    commitOid: string | null;
    branchName: string | null;
    artifactRef: string;
    outputExcerpt: string;
    conclusion: string;
    isCounterexample: boolean;
    relatedDecisionId: string | null;
    resolvesRunId?: string | null;
  }) => void;
  onUpdateRun: (input: {
    runId: string;
    title?: string;
    command?: string;
    commitOid?: string | null;
    branchName?: string | null;
    artifactRef?: string;
    outputExcerpt?: string;
    conclusion?: string;
    relatedDecisionId?: string | null;
  }) => void;
  onMarkRunResolved: (runId: string, resolvedByRunId: string | null) => void;
  onDeleteRun: (runId: string, title: string) => void;
  onFilterChange: (patch: Partial<MemoryFilterState>) => void;
  onFormCancel?: () => void;
};

export function renderMemoryTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  decisions: DecisionRecord[],
  runs: VerificationRunRecord[],
  filters: MemoryFilterState,
  handlers: MemoryTabHandlers,
  extras?: {
    legacyArchive?: LegacyArchiveBundle | null;
    runLinkRepairs?: RunLinkRepairRecord[];
  },
): void {
  const ws = summary.workspace;
  const wt = summary.latestSnapshot?.worktree ?? ws.lastWorktree;
  const trackedPaths = ws.projectScope.allowedPaths;
  const revisitCount = decisions.filter((d) => d.status === 'needs_revisit').length;
  const runsById = new Map(runs.map((r) => [r.runId, r]));
  const passRuns = runs.filter((r) => r.verdict === 'pass');
  const unresolvedFailCount = runs.filter(
    (r) => r.verdict === 'fail' && resolveValidFollowUpPassInView(r, runsById) === null,
  ).length;
  const legacyArchive = extras?.legacyArchive ?? { candidates: [], runs: [] };
  const runLinkRepairs = extras?.runLinkRepairs ?? [];

  const decFilterButtons: { key: DecisionStatus | 'all'; label: string }[] = [
    { key: 'all', label: `全部 (${decisions.length})` },
    { key: 'needs_revisit', label: `建议重审 (${revisitCount})` },
    { key: 'active', label: `有效 (${decisions.filter((d) => d.status === 'active').length})` },
    { key: 'superseded', label: `已替代 (${decisions.filter((d) => d.status === 'superseded').length})` },
  ];

  const runFilterButtons: { key: RunFilterKey; label: string }[] = [
    { key: 'all', label: `全部 (${runs.length})` },
    { key: 'unresolved_fail', label: `未解反证 (${unresolvedFailCount})` },
    { key: 'fail', label: `FAIL (${runs.filter((r) => r.verdict === 'fail').length})` },
    { key: 'pass', label: `PASS (${passRuns.length})` },
    { key: 'partial', label: `PARTIAL (${runs.filter((r) => r.verdict === 'partial').length})` },
  ];

  const renderDecisionCards = (rawQuery: string): string => {
    const q = rawQuery.trim().toLowerCase();
    const filtered = decisions.filter((d) => {
      if (filters.decisionStatus !== 'all' && d.status !== filters.decisionStatus) return false;
      if (!q) return true;
      return (
        d.title.toLowerCase().includes(q) ||
        d.rationale.toLowerCase().includes(q) ||
        d.alternativesRejected.toLowerCase().includes(q) ||
        d.constraints.toLowerCase().includes(q) ||
        d.linkedFiles.some((p) => p.toLowerCase().includes(q))
      );
    });
    if (filtered.length === 0) {
      return '<p class="small muted mt-sm">该筛选下暂无工程决策。记录为什么选这个方案、放弃了什么替代方案并关联代码/文档路径后，后续文件变更会自动高亮提醒重审。</p>';
    }
    return filtered
      .map((d) => {
        const [sLabel, sTone] = DECISION_STATUS_LABELS[d.status];
        const changedSet = new Set(d.changedLinkedFiles);
        const firstChanged = d.changedLinkedFiles[0] ?? null;
        return `
          <div class="item-card ${d.status === 'needs_revisit' ? 'revisit' : ''}" data-dec-id="${esc(d.decisionId)}">
            <div class="between">
              <div class="row">
                <span class="pill ${sTone}">${esc(sLabel)}</span>
                <strong>${esc(d.title)}</strong>
              </div>
              <div class="row">
                ${
                  d.status === 'needs_revisit' && firstChanged
                    ? `<button type="button" class="btn quiet btn-sm" data-dec-diff-path="${esc(firstChanged)}">查看变更差异</button>`
                    : ''
                }
                ${
                  d.status === 'needs_revisit'
                    ? '<button type="button" class="btn primary btn-sm dec-reconfirm">重新确认仍有效</button>'
                    : ''
                }
                <button type="button" class="btn quiet btn-sm dec-edit-btn">编辑</button>
                ${
                  d.status !== 'superseded'
                    ? '<button type="button" class="btn quiet btn-sm dec-supersede">标为已替代</button>'
                    : '<button type="button" class="btn quiet btn-sm dec-reconfirm">恢复有效</button>'
                }
                <button type="button" class="btn danger btn-sm dec-del">删除</button>
              </div>
            </div>

            ${
              d.revisitReason
                ? `<div class="small mt-xs text-warn-strong">⚠ ${esc(d.revisitReason)}（原决策理由与放弃方案已完整保留）</div>`
                : ''
            }

            <div class="small mt-xs"><strong>为什么这样设计：</strong>${esc(d.rationale)}</div>
            ${d.alternativesRejected ? `<div class="small mt-xs"><strong>放弃的替代方案：</strong>${esc(d.alternativesRejected)}</div>` : ''}
            ${d.constraints ? `<div class="small mt-xs"><strong>前提与约束：</strong>${esc(d.constraints)}</div>` : ''}
            ${
              d.lastAcknowledgementReason
                ? `<div class="xs muted mt-xs"><strong>最近确认理由${d.lastAcknowledgedAt ? `（${esc(fmtTime(d.lastAcknowledgedAt))}）` : ''}：</strong>${esc(d.lastAcknowledgementReason)}</div>`
                : ''
            }

            <div class="row xs mt-xs">
              ${d.linkedFiles
                .map((p) => {
                  const missingBaseline = d.baselineDigests[p] === null;
                  return `<button type="button" class="pill pill-btn ${changedSet.has(p) ? 'amber' : 'gray'} mono" data-dec-diff-path="${esc(p)}" title="点击查看此关联文件的最新差异">${changedSet.has(p) ? 'Δ ' : ''}${esc(p)}${missingBaseline ? ' (未找到基线)' : ''}</button>`;
                })
                .join('')}
              ${d.linkedCommit ? `<span class="pill blue mono">@ ${esc(shortHash(d.linkedCommit))}</span>` : ''}
              <span class="muted">更新于 ${esc(fmtTime(d.updatedAt))}</span>
            </div>

            <div class="dec-edit-panel hidden mt-sm">
              <div class="stack">
                <div class="form-grid">
                  <div>
                    <label class="field-label">决策标题 *</label>
                    <input type="text" class="input dec-edit-title" value="${esc(d.title)}" maxlength="200">
                  </div>
                  <div>
                    <label class="field-label">关联提交</label>
                    <input type="text" class="input mono dec-edit-commit" value="${esc(d.linkedCommit ?? '')}" placeholder="可选 commit hash">
                  </div>
                </div>
                <div>
                  <label class="field-label">为什么这样设计 *</label>
                  <textarea class="dec-edit-rationale">${esc(d.rationale)}</textarea>
                </div>
                <div class="form-grid">
                  <div>
                    <label class="field-label">放弃的替代方案</label>
                    <textarea class="dec-edit-alt">${esc(d.alternativesRejected)}</textarea>
                  </div>
                  <div>
                    <label class="field-label">前提与约束</label>
                    <textarea class="dec-edit-constraints">${esc(d.constraints)}</textarea>
                  </div>
                </div>
                <div>
                  <label class="field-label">关联文件相对路径（逗号分隔）</label>
                  <input type="text" class="input mono dec-edit-files" value="${esc(d.linkedFiles.join(', '))}">
                </div>
                <div class="row">
                  <button type="button" class="btn primary btn-sm dec-save-btn">保存修改</button>
                  <button type="button" class="btn quiet btn-sm dec-cancel-btn">取消</button>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  };

  const renderRunCards = (rawQuery: string): string => {
    const q = rawQuery.trim().toLowerCase();
    const filtered = runs.filter((r) => {
      const validFollowUp = resolveValidFollowUpPassInView(r, runsById);
      if (filters.runFilter === 'unresolved_fail') {
        if (r.verdict !== 'fail' || validFollowUp !== null) return false;
      } else if (filters.runFilter !== 'all' && r.verdict !== filters.runFilter) {
        return false;
      }
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.command.toLowerCase().includes(q) ||
        r.conclusion.toLowerCase().includes(q) ||
        r.outputExcerpt.toLowerCase().includes(q) ||
        r.artifactRef.toLowerCase().includes(q)
      );
    });
    if (filtered.length === 0) {
      return '<p class="small muted mt-sm">该筛选下暂无验证运行或失败反证。所有历史失败反证会与后续通过记录并排保留，绝不因新的一次通过而覆盖旧反证。</p>';
    }
    return filtered
      .map((r) => {
        const [vLabel, vTone] = VERDICT_LABELS[r.verdict];
        const relatedDec = r.relatedDecisionId
          ? decisions.find((d) => d.decisionId === r.relatedDecisionId)
          : null;
        const resolvedBy = resolveValidFollowUpPassInView(r, runsById);
        return `
          <div class="item-card ${r.verdict === 'fail' && !resolvedBy ? 'fail' : ''}" data-run-id="${esc(r.runId)}">
            <div class="between">
              <div class="row">
                <span class="pill ${vTone}">${esc(vLabel)}</span>
                ${r.isCounterexample ? '<span class="pill red">反证</span>' : ''}
                ${resolvedBy ? `<span class="pill blue">已有后续验证：${esc(resolvedBy.title)}</span>` : ''}
                <strong>${esc(r.title)}</strong>
              </div>
              <div class="row">
                ${
                  r.verdict === 'fail' && !resolvedBy
                    ? '<button type="button" class="btn primary btn-sm run-followup-btn">登记后续验证</button>'
                    : ''
                }
                ${
                  r.verdict === 'fail' && passRuns.length > 0
                    ? `
                      <select class="run-resolve-sel select-inline" aria-label="关联后续通过验证">
                        <option value="">（未关联后续通过）</option>
                        ${passRuns
                          .map(
                            (p) =>
                              `<option value="${esc(p.runId)}" ${resolvedBy?.runId === p.runId ? 'selected' : ''}>后续通过：${esc(p.title.slice(0, 28))}</option>`,
                          )
                          .join('')}
                      </select>
                    `
                    : ''
                }
                <button type="button" class="btn quiet btn-sm run-edit-btn">编辑</button>
                <button type="button" class="btn danger btn-sm run-del">删除</button>
              </div>
            </div>
            ${r.command ? `<div class="xs mono mt-xs">命令：<code>${esc(r.command)}</code></div>` : ''}
            ${r.conclusion ? `<div class="small mt-xs"><strong>结论：</strong>${esc(r.conclusion)}</div>` : ''}
            ${r.outputExcerpt ? `<pre class="code-box code-box-sm mt-xs">${esc(r.outputExcerpt)}</pre>` : ''}
            <div class="row xs muted mt-xs mono">
              ${r.branchName ? `<span>分支：${esc(r.branchName)}</span>` : ''}
              ${r.commitOid ? `<span>提交：${esc(shortHash(r.commitOid))}</span>` : ''}
              ${r.artifactRef ? `<span>产物：${esc(r.artifactRef)}</span>` : ''}
              ${relatedDec ? `<span>关联决策：${esc(relatedDec.title)}</span>` : ''}
              <span>记录于 ${esc(fmtTime(r.createdAt))}</span>
            </div>

            <div class="run-edit-panel hidden mt-sm">
              <div class="stack">
                <div class="xs muted">原始判定 <strong>${esc(vLabel)}</strong> 已锁定不可改写（保护历史反证诚实性）；仅允许补充说明、命令或日志摘录。</div>
                <div class="form-grid">
                  <div>
                    <label class="field-label">验证标题 *</label>
                    <input type="text" class="input run-edit-title" value="${esc(r.title)}" maxlength="200">
                  </div>
                  <div>
                    <label class="field-label">关联工程决策</label>
                    <select class="run-edit-rel-dec">
                      <option value="">（不关联）</option>
                      ${decisions
                        .map(
                          (d) =>
                            `<option value="${esc(d.decisionId)}" ${r.relatedDecisionId === d.decisionId ? 'selected' : ''}>${esc(d.title)}</option>`,
                        )
                        .join('')}
                    </select>
                  </div>
                </div>
                <div class="form-grid">
                  <div>
                    <label class="field-label">执行命令</label>
                    <input type="text" class="input mono run-edit-cmd" value="${esc(r.command)}">
                  </div>
                  <div>
                    <label class="field-label">关联产物 / 环境</label>
                    <input type="text" class="input run-edit-art" value="${esc(r.artifactRef)}">
                  </div>
                </div>
                <div class="form-grid">
                  <div>
                    <label class="field-label">分支</label>
                    <input type="text" class="input mono run-edit-branch" value="${esc(r.branchName ?? '')}">
                  </div>
                  <div>
                    <label class="field-label">提交号</label>
                    <input type="text" class="input mono run-edit-commit" value="${esc(r.commitOid ?? '')}">
                  </div>
                </div>
                <div>
                  <label class="field-label">结论与边界说明</label>
                  <textarea class="run-edit-conclusion">${esc(r.conclusion)}</textarea>
                </div>
                <div>
                  <label class="field-label">关键日志摘录</label>
                  <textarea class="mono run-edit-output">${esc(r.outputExcerpt)}</textarea>
                </div>
                <div class="row">
                  <button type="button" class="btn primary btn-sm run-save-btn">保存修改</button>
                  <button type="button" class="btn quiet btn-sm run-cancel-btn">取消</button>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  };

  container.innerHTML = `
    ${
      revisitCount > 0
        ? `<div class="banner warn banner-inline">有 ${revisitCount} 条工程决策的关联文件在最新快照中发生了变化，请核对下方高亮条目、点击关联路径查看差异并确认是否仍然成立。</div>`
        : ''
    }

    <div class="panel">
      <div class="toolbar-row">
        <div>
          <h3>工程决策与约束（Engineering Decisions）</h3>
          <p class="small muted mt-xs">关联仓库内的文档或源码文件（如 <code>client/src/core/store.ts</code>），文件变更时自动标为「建议重审」，点击关联路径可直达差异。</p>
        </div>
        <div class="row">
          <input
            id="decSearchInput"
            class="input input-compact"
            type="search"
            value="${esc(filters.decisionQuery)}"
            placeholder="筛选决策标题、理由或路径…"
            aria-label="筛选工程决策"
          >
          <div class="filter-pills">
            ${decFilterButtons
              .map(
                (f) =>
                  `<button type="button" class="filter-pill ${filters.decisionStatus === f.key ? 'active' : ''}" data-dec-filter="${f.key}">${esc(f.label)}</button>`,
              )
              .join('')}
          </div>
        </div>
      </div>

      <details class="mt-sm memory-create-details">
        <summary class="link-btn">+ 记录新的工程决策</summary>
        <form id="createDecisionForm" class="stack mt-sm">
          <div class="form-grid">
            <div>
              <label class="field-label" for="decTitle">决策标题 *</label>
              <input id="decTitle" class="input" type="text" maxlength="200" required placeholder="例如：使用纯 Node 词法状态机校验仓库 Git 配置">
            </div>
            <div>
              <label class="field-label" for="decCommit">关联提交</label>
              <input id="decCommit" class="input mono" type="text" value="${esc(wt?.head ?? '')}">
            </div>
          </div>
          <div>
            <label class="field-label" for="decRationale">为什么这样设计 *</label>
            <textarea id="decRationale" required placeholder="写明核心理由与要保护的边界…"></textarea>
          </div>
          <div class="form-grid">
            <div>
              <label class="field-label" for="decAlt">放弃了什么替代方案</label>
              <textarea id="decAlt" placeholder="例如：放弃行首正则，因为同行多节头可绕过…"></textarea>
            </div>
            <div>
              <label class="field-label" for="decConstraints">前提与约束条件</label>
              <textarea id="decConstraints" placeholder="什么条件变化时应重新审视该决定？"></textarea>
            </div>
          </div>
          <div>
            <label class="field-label">关联跟踪文档（勾选）</label>
            <div class="row">
              ${
                trackedPaths.length
                  ? trackedPaths
                      .map(
                        (p) =>
                          `<label class="check-row small"><input type="checkbox" class="dec-file-cb" value="${esc(p)}"><code>${esc(p)}</code></label>`,
                      )
                      .join('')
                  : '<span class="xs muted">无已跟踪文档</span>'
              }
            </div>
          </div>
          <div>
            <label class="field-label" for="decExtraFiles">附加关联源码/文件相对路径（逗号分隔，可选）</label>
            <input id="decExtraFiles" class="input mono" type="text" placeholder="例如：src/core/scope.ts, docs/design.md">
          </div>
          <div>
            <button type="submit" class="btn primary">保存工程决策</button>
          </div>
        </form>
      </details>

      <div id="decisionListContainer" class="stack mt-md"></div>
    </div>

    <div class="panel">
      <div class="toolbar-row">
        <div>
          <h3>验证运行与失败反证（Verification Runs & Counterexamples）</h3>
          <p class="small muted mt-xs">失败反证与后续通过并排保留，绝不覆写历史失败记录。</p>
        </div>
        <div class="row">
          <input
            id="runSearchInput"
            class="input input-compact"
            type="search"
            value="${esc(filters.runQuery)}"
            placeholder="筛选验证标题、命令或结论…"
            aria-label="筛选验证记录"
          >
          <div class="filter-pills">
            ${runFilterButtons
              .map(
                (f) =>
                  `<button type="button" class="filter-pill ${filters.runFilter === f.key ? 'active' : ''}" data-run-filter="${f.key}">${esc(f.label)}</button>`,
              )
              .join('')}
          </div>
        </div>
      </div>

      <details id="createRunDetails" class="mt-sm memory-create-details">
        <summary class="link-btn">+ 登记验证运行 / 失败反证</summary>
        <form id="createRunForm" class="stack mt-sm">
          <div id="runFollowupNotice" class="followup-banner hidden">
            <span id="runFollowupText" class="small"></span>
            <button id="runFollowupClear" type="button" class="btn quiet btn-sm">取消关联</button>
          </div>
          <input id="runResolvesId" type="hidden" value="">
          <div class="form-grid">
            <div>
              <label class="field-label" for="runTitle">验证标题 *</label>
              <input id="runTitle" class="input" type="text" maxlength="200" required placeholder="例如：Windows 符号链接拦截回归测试">
            </div>
            <div class="form-grid">
              <div>
                <label class="field-label" for="runVerdict">结论 *</label>
                <select id="runVerdict">
                  <option value="fail">FAIL 失败 / 反证</option>
                  <option value="pass">PASS 通过</option>
                  <option value="partial">PARTIAL 部分通过</option>
                </select>
              </div>
              <div class="flex-end-pad">
                <label class="check-row small"><input id="runCounterex" type="checkbox" checked> 标记为反证 (Counterexample)</label>
              </div>
            </div>
          </div>
          <div class="form-grid">
            <div>
              <label class="field-label" for="runCommand">执行命令</label>
              <input id="runCommand" class="input mono" type="text" placeholder="例如：npm --prefix client test">
            </div>
            <div>
              <label class="field-label" for="runArtifact">关联产物 / 环境</label>
              <input id="runArtifact" class="input" type="text" placeholder="例如：TraceDesk-win32-x64 / Node 24">
            </div>
          </div>
          <div class="form-grid">
            <div>
              <label class="field-label" for="runBranch">分支</label>
              <input id="runBranch" class="input mono" type="text" value="${esc(wt?.branch ?? '')}">
            </div>
            <div>
              <label class="field-label" for="runCommit">提交号</label>
              <input id="runCommit" class="input mono" type="text" value="${esc(wt?.head ?? '')}">
            </div>
          </div>
          <div>
            <label class="field-label" for="runRelatedDec">关联工程决策（可选）</label>
            <select id="runRelatedDec">
              <option value="">（不关联）</option>
              ${decisions.map((d) => `<option value="${esc(d.decisionId)}">${esc(d.title)}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="field-label" for="runConclusion">结论与边界说明</label>
            <textarea id="runConclusion" placeholder="记录观察到的现象、覆盖范围或复现条件…"></textarea>
          </div>
          <div>
            <label class="field-label" for="runOutput">关键日志摘录（仅作文本数据）</label>
            <textarea id="runOutput" class="mono" placeholder="粘贴关键断言或报错输出…"></textarea>
          </div>
          <div>
            <button type="submit" class="btn primary">登记运行记录</button>
          </div>
        </form>
      </details>

      <div id="runListContainer" class="stack mt-md"></div>
      ${
        runLinkRepairs.length > 0
          ? `
            <details class="mt-md">
              <summary class="link-btn">已自动修复的悬空后续关联记录 (${runLinkRepairs.length})</summary>
              <div class="stack mt-xs">
                ${runLinkRepairs
                  .map(
                    (rep) =>
                      `<div class="xs muted mono">运行 ${esc(rep.runId)} 原指向无效目标 ${esc(rep.invalidResolvedByRunId)}（${esc(rep.reason)}），已于 ${esc(fmtTime(rep.repairedAt))} 解除关联并保留原始结论。</div>`,
                  )
                  .join('')}
              </div>
            </details>
          `
          : ''
      }
    </div>

    ${
      legacyArchive.candidates.length > 0 || legacyArchive.runs.length > 0
        ? (() => {
            const legFails = legacyArchive.runs.filter((r) => r.originalVerdict === 'fail').length;
            const legBlocked = legacyArchive.runs.filter((r) => r.originalVerdict === 'blocked').length;
            const legUnverified = legacyArchive.runs.filter((r) => r.originalVerdict === 'unverified').length;
            return `
              <div class="panel">
                <div class="between">
                  <div>
                    <h3>历史归档证据（只读档案 · 与本轮未解失败分列）</h3>
                    <p class="xs muted mt-xs">从旧版数据库迁移保留的只读候选与运行记录，阻断 (BLOCKED) 与未验 (UNVERIFIED) 独立留存，不与本轮未解反证混算。</p>
                  </div>
                  <div class="row">
                    <span class="pill gray">历史候选 ${legacyArchive.candidates.length}</span>
                    ${legFails > 0 ? `<span class="pill red">历史失败 ${legFails}</span>` : ''}
                    ${legBlocked > 0 ? `<span class="pill amber">阻断 ${legBlocked}</span>` : ''}
                    ${legUnverified > 0 ? `<span class="pill gray">未验 ${legUnverified}</span>` : ''}
                  </div>
                </div>
                ${
                  legacyArchive.candidates.length > 0
                    ? `
                      <div class="stack mt-sm">
                        ${legacyArchive.candidates
                          .map(
                            (c) => `
                              <div class="item-card" data-legacy-id="${esc(c.archiveId)}">
                                <div class="between">
                                  <div class="row">
                                    <span class="pill blue">历史候选 (v${c.sourceSchemaVersion})</span>
                                    <strong>${esc(c.candidateLabel || c.candidateId)}</strong>
                                    ${c.revisionLabel ? `<span class="pill gray mono">${esc(c.revisionLabel)}</span>` : ''}
                                  </div>
                                  <span class="xs muted mono">${esc(c.candidateId)}</span>
                                </div>
                                <div class="row xs muted mt-xs mono">
                                  ${c.roundLabel ? `<span>轮次：${esc(c.roundLabel)}</span>` : ''}
                                  ${c.workingCopyScope ? `<span>范围：${esc(c.workingCopyScope)}</span>` : ''}
                                  ${c.baselineCommit ? `<span>基线：${esc(shortHash(c.baselineCommit))}</span>` : ''}
                                  <span>原时间：${esc(fmtTime(c.originalUpdatedAt))}</span>
                                </div>
                              </div>
                            `,
                          )
                          .join('')}
                      </div>
                    `
                    : ''
                }
                ${
                  legacyArchive.runs.length > 0
                    ? `
                      <div class="stack mt-sm">
                        ${legacyArchive.runs
                          .map((lr) => {
                            const [lLabel, lTone] = LEGACY_VERDICT_BADGE[lr.originalVerdict];
                            return `
                              <div class="item-card ${lr.originalVerdict === 'fail' ? 'fail' : lr.conflictFlag || lr.originalVerdict === 'blocked' ? 'revisit' : ''}" data-legacy-id="${esc(lr.archiveId)}">
                                <div class="between">
                                  <div class="row">
                                    <span class="pill ${lTone}">${esc(lLabel)}</span>
                                    ${lr.conflictFlag ? '<span class="pill amber">冲突标记</span>' : ''}
                                    <strong>${esc(lr.runId || lr.candidateLabel || lr.archiveId)}</strong>
                                  </div>
                                  <span class="xs muted mono">schema v${lr.sourceSchemaVersion} · ${esc(lr.sourceTable)}</span>
                                </div>
                                <div class="row xs muted mt-xs mono">
                                  ${lr.candidateLabel || lr.candidateId ? `<span>候选：${esc(lr.candidateLabel || lr.candidateId)}${lr.revisionLabel ? ` (${esc(lr.revisionLabel)})` : ''}</span>` : ''}
                                  ${lr.sourceNs ? `<span>来源：${esc(lr.sourceNs)}</span>` : ''}
                                  ${lr.batchId ? `<span>批次：${esc(lr.batchId)}</span>` : ''}
                                  ${lr.contentSha256 ? `<span>摘要：${esc(shortHash(lr.contentSha256))}</span>` : ''}
                                  <span>原时间：${esc(fmtTime(lr.originalCreatedAt))}</span>
                                </div>
                                ${lr.loadedArtifacts.length > 0 ? `<div class="xs muted mt-xs mono">加载产物：${esc(lr.loadedArtifacts.join(', '))}</div>` : ''}
                                ${lr.scopeNote ? `<div class="small mt-xs">${esc(lr.scopeNote)}</div>` : ''}
                                ${lr.conflictDetail ? `<div class="xs text-warn-strong mt-xs">冲突详情：${esc(lr.conflictDetail)}</div>` : ''}
                              </div>
                            `;
                          })
                          .join('')}
                      </div>
                    `
                    : ''
                }
              </div>
            `;
          })()
        : ''
    }
  `;

  const decListEl = container.querySelector('#decisionListContainer') as HTMLElement;
  const runListEl = container.querySelector('#runListContainer') as HTMLElement;

  const wireDecisionEvents = () => {
    for (const card of decListEl.querySelectorAll<HTMLElement>('[data-dec-id]')) {
      const decisionId = card.dataset.decId!;
      const decObj = decisions.find((d) => d.decisionId === decisionId);
      const titleText = card.querySelector('strong')?.textContent ?? '';
      card.querySelector('.dec-reconfirm')?.addEventListener('click', () => {
        handlers.onReconfirmDecision(decisionId, titleText);
      });
      card.querySelector('.dec-supersede')?.addEventListener('click', () => {
        handlers.onUpdateDecision({ decisionId, status: 'superseded' });
      });
      card.querySelector('.dec-del')?.addEventListener('click', () => {
        handlers.onDeleteDecision(decisionId, titleText);
      });

      const editPanel = card.querySelector<HTMLElement>('.dec-edit-panel')!;
      card.querySelector('.dec-edit-btn')?.addEventListener('click', () => {
        const willClose = !editPanel.classList.contains('hidden');
        editPanel.classList.toggle('hidden');
        if (willClose) handlers.onFormCancel?.();
      });
      card.querySelector('.dec-cancel-btn')?.addEventListener('click', () => {
        editPanel.classList.add('hidden');
        handlers.onFormCancel?.();
      });
      card.querySelector('.dec-save-btn')?.addEventListener('click', () => {
        const nextTitle = (card.querySelector('.dec-edit-title') as HTMLInputElement).value.trim();
        const nextRationale = (card.querySelector('.dec-edit-rationale') as HTMLTextAreaElement).value.trim();
        if (!nextTitle || !nextRationale) return;
        const nextAlt = (card.querySelector('.dec-edit-alt') as HTMLTextAreaElement).value.trim();
        const nextConstraints = (card.querySelector('.dec-edit-constraints') as HTMLTextAreaElement).value.trim();
        const nextCommit = (card.querySelector('.dec-edit-commit') as HTMLInputElement).value.trim() || null;
        const nextFiles = normalizePathSetForCompare(
          (card.querySelector('.dec-edit-files') as HTMLInputElement).value
            .split(/[,;\n]/)
            .map((s) => s.trim())
            .filter(Boolean),
        );
        const prevFiles = normalizePathSetForCompare(decObj?.linkedFiles ?? []);
        const filesChanged =
          nextFiles.length !== prevFiles.length || nextFiles.some((p, i) => p !== prevFiles[i]);
        handlers.onUpdateDecision({
          decisionId,
          title: nextTitle,
          rationale: nextRationale,
          alternativesRejected: nextAlt,
          constraints: nextConstraints,
          ...(filesChanged ? { linkedFiles: nextFiles } : {}),
          linkedCommit: nextCommit,
        });
      });

      for (const diffBtn of card.querySelectorAll<HTMLButtonElement>('[data-dec-diff-path]')) {
        diffBtn.addEventListener('click', () => {
          handlers.onInspectLinkedFileDiff(decisionId, diffBtn.dataset.decDiffPath!);
        });
      }
    }
  };

  const wireRunEvents = () => {
    for (const card of runListEl.querySelectorAll<HTMLElement>('[data-run-id]')) {
      const runId = card.dataset.runId!;
      const runObj = runs.find((r) => r.runId === runId);
      const titleText = card.querySelector('strong')?.textContent ?? '';
      card.querySelector('.run-followup-btn')?.addEventListener('click', () => {
        if (!runObj) return;
        const det = container.querySelector('#createRunDetails') as HTMLDetailsElement | null;
        if (det) {
          det.open = true;
          det.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        const titleInput = container.querySelector('#runTitle') as HTMLInputElement;
        const verdictEl = container.querySelector('#runVerdict') as HTMLSelectElement;
        const counterEl = container.querySelector('#runCounterex') as HTMLInputElement;
        const cmdEl = container.querySelector('#runCommand') as HTMLInputElement;
        const artEl = container.querySelector('#runArtifact') as HTMLInputElement;
        const relDecEl = container.querySelector('#runRelatedDec') as HTMLSelectElement;
        const resolvesInput = container.querySelector('#runResolvesId') as HTMLInputElement;
        const noticeEl = container.querySelector('#runFollowupNotice') as HTMLElement;
        const noticeText = container.querySelector('#runFollowupText') as HTMLElement;

        titleInput.value = `复测：${runObj.title}`.slice(0, 200);
        verdictEl.value = 'pass';
        counterEl.checked = false;
        cmdEl.value = runObj.command;
        artEl.value = runObj.artifactRef;
        relDecEl.value = runObj.relatedDecisionId ?? '';
        resolvesInput.value = runObj.runId;
        noticeText.textContent = `提交 PASS 后将自动关联为原失败反证「${runObj.title}」的后续通过记录（原失败反证完整保留，绝不覆写）。`;
        noticeEl.classList.remove('hidden');
        titleInput.focus();
        titleInput.select();
      });
      card.querySelector<HTMLSelectElement>('.run-resolve-sel')?.addEventListener('change', (e) => {
        const val = (e.target as HTMLSelectElement).value;
        handlers.onMarkRunResolved(runId, val || null);
      });
      const editPanel = card.querySelector<HTMLElement>('.run-edit-panel')!;
      card.querySelector('.run-edit-btn')?.addEventListener('click', () => {
        const willClose = !editPanel.classList.contains('hidden');
        editPanel.classList.toggle('hidden');
        if (willClose) handlers.onFormCancel?.();
      });
      card.querySelector('.run-cancel-btn')?.addEventListener('click', () => {
        editPanel.classList.add('hidden');
        handlers.onFormCancel?.();
      });
      card.querySelector('.run-save-btn')?.addEventListener('click', () => {
        const nextTitle = (card.querySelector('.run-edit-title') as HTMLInputElement).value.trim();
        if (!nextTitle) return;
        handlers.onUpdateRun({
          runId,
          title: nextTitle,
          command: (card.querySelector('.run-edit-cmd') as HTMLInputElement).value.trim(),
          artifactRef: (card.querySelector('.run-edit-art') as HTMLInputElement).value.trim(),
          branchName: (card.querySelector('.run-edit-branch') as HTMLInputElement).value.trim() || null,
          commitOid: (card.querySelector('.run-edit-commit') as HTMLInputElement).value.trim() || null,
          relatedDecisionId: (card.querySelector('.run-edit-rel-dec') as HTMLSelectElement).value || null,
          conclusion: (card.querySelector('.run-edit-conclusion') as HTMLTextAreaElement).value.trim(),
          outputExcerpt: (card.querySelector('.run-edit-output') as HTMLTextAreaElement).value.trim(),
        });
      });
      card.querySelector('.run-del')?.addEventListener('click', () => {
        handlers.onDeleteRun(runId, titleText);
      });
    }
  };

  const paintDecisions = (q: string) => {
    decListEl.innerHTML = renderDecisionCards(q);
    wireDecisionEvents();
  };
  const paintRuns = (q: string) => {
    runListEl.innerHTML = renderRunCards(q);
    wireRunEvents();
  };

  paintDecisions(filters.decisionQuery);
  paintRuns(filters.runQuery);

  for (const det of container.querySelectorAll<HTMLDetailsElement>('.memory-create-details')) {
    det.addEventListener('toggle', () => {
      if (!det.open) handlers.onFormCancel?.();
    });
  }

  const decSearch = container.querySelector('#decSearchInput') as HTMLInputElement;
  decSearch.addEventListener('input', () => {
    handlers.onFilterChange({ decisionQuery: decSearch.value });
    paintDecisions(decSearch.value);
  });
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-dec-filter]')) {
    btn.addEventListener('click', () =>
      handlers.onFilterChange({ decisionStatus: btn.dataset.decFilter as DecisionStatus | 'all' }),
    );
  }

  const runSearch = container.querySelector('#runSearchInput') as HTMLInputElement;
  runSearch.addEventListener('input', () => {
    handlers.onFilterChange({ runQuery: runSearch.value });
    paintRuns(runSearch.value);
  });
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-run-filter]')) {
    btn.addEventListener('click', () =>
      handlers.onFilterChange({ runFilter: btn.dataset.runFilter as RunFilterKey }),
    );
  }

  container.querySelector('#createDecisionForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = (container.querySelector('#decTitle') as HTMLInputElement).value.trim();
    const rationale = (container.querySelector('#decRationale') as HTMLTextAreaElement).value.trim();
    if (!title || !rationale) return;
    const checkedFiles = Array.from(container.querySelectorAll<HTMLInputElement>('.dec-file-cb:checked')).map(
      (cb) => cb.value,
    );
    const extraFiles = (container.querySelector('#decExtraFiles') as HTMLInputElement).value
      .split(/[,;\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    handlers.onCreateDecision({
      title,
      rationale,
      alternativesRejected: (container.querySelector('#decAlt') as HTMLTextAreaElement).value.trim(),
      constraints: (container.querySelector('#decConstraints') as HTMLTextAreaElement).value.trim(),
      linkedFiles: [...new Set([...checkedFiles, ...extraFiles])],
      linkedCommit: (container.querySelector('#decCommit') as HTMLInputElement).value.trim() || null,
    });
  });

  const verdictSel = container.querySelector('#runVerdict') as HTMLSelectElement | null;
  const counterCb = container.querySelector('#runCounterex') as HTMLInputElement | null;
  verdictSel?.addEventListener('change', () => {
    if (counterCb) counterCb.checked = verdictSel.value === 'fail';
  });

  container.querySelector('#runFollowupClear')?.addEventListener('click', () => {
    (container.querySelector('#runResolvesId') as HTMLInputElement).value = '';
    container.querySelector('#runFollowupNotice')?.classList.add('hidden');
  });

  container.querySelector('#createRunForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = (container.querySelector('#runTitle') as HTMLInputElement).value.trim();
    if (!title) return;
    const resolvesId = (container.querySelector('#runResolvesId') as HTMLInputElement).value.trim() || null;
    handlers.onCreateRun({
      title,
      verdict: (container.querySelector('#runVerdict') as HTMLSelectElement).value as RunVerdict,
      command: (container.querySelector('#runCommand') as HTMLInputElement).value.trim(),
      artifactRef: (container.querySelector('#runArtifact') as HTMLInputElement).value.trim(),
      branchName: (container.querySelector('#runBranch') as HTMLInputElement).value.trim() || null,
      commitOid: (container.querySelector('#runCommit') as HTMLInputElement).value.trim() || null,
      relatedDecisionId: (container.querySelector('#runRelatedDec') as HTMLSelectElement).value || null,
      conclusion: (container.querySelector('#runConclusion') as HTMLTextAreaElement).value.trim(),
      outputExcerpt: (container.querySelector('#runOutput') as HTMLTextAreaElement).value.trim(),
      isCounterexample: (container.querySelector('#runCounterex') as HTMLInputElement).checked,
      resolvesRunId: resolvesId,
    });
  });
}
