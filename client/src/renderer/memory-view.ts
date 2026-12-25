import type {
  DecisionRecord,
  DecisionStatus,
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
};

export function renderTasksTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  tasks: TaskRecord[],
  statusFilter: TaskStatus | 'all',
  handlers: TasksTabHandlers,
): void {
  const wt = summary.latestSnapshot?.worktree ?? summary.workspace.lastWorktree;
  const filtered = statusFilter === 'all' ? tasks : tasks.filter((t) => t.status === statusFilter);

  const filterButtons: { key: TaskStatus | 'all'; label: string }[] = [
    { key: 'all', label: `全部 (${tasks.length})` },
    { key: 'in_progress', label: `进行中 (${tasks.filter((t) => t.status === 'in_progress').length})` },
    { key: 'open', label: `待办 (${tasks.filter((t) => t.status === 'open').length})` },
    { key: 'blocked', label: `阻塞 (${tasks.filter((t) => t.status === 'blocked').length})` },
    { key: 'done', label: `已完成 (${tasks.filter((t) => t.status === 'done').length})` },
    { key: 'archived', label: `已归档 (${tasks.filter((t) => t.status === 'archived').length})` },
  ];

  const listHtml =
    filtered.length === 0
      ? '<p class="small muted mt-sm">该筛选下暂无跟踪任务。可在上方新建，或在「概览与提交」页从文档 <code>- [ ]</code> 复选框一键转入。</p>'
      : filtered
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
      <div class="between">
        <h3>项目任务列表</h3>
        <div class="filter-pills">
          ${filterButtons
            .map(
              (f) =>
                `<button type="button" class="filter-pill ${statusFilter === f.key ? 'active' : ''}" data-filter="${f.key}">${esc(f.label)}</button>`,
            )
            .join('')}
        </div>
      </div>
      <div class="stack mt-sm">${listHtml}</div>
    </div>
  `;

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

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
    btn.addEventListener('click', () => handlers.onFilterChange(btn.dataset.filter as TaskStatus | 'all'));
  }

  for (const card of container.querySelectorAll<HTMLElement>('[data-task-id]')) {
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
      editPanel.classList.toggle('hidden');
    });
    card.querySelector<HTMLButtonElement>('.task-cancel-btn')?.addEventListener('click', () => {
      editPanel.classList.add('hidden');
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
}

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
    status?: DecisionStatus;
    reconfirmActive?: boolean;
  }) => void;
  onDeleteDecision: (decisionId: string, title: string) => void;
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
  }) => void;
  onMarkRunResolved: (runId: string, resolvedByRunId: string | null) => void;
  onDeleteRun: (runId: string, title: string) => void;
};

export function renderMemoryTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  decisions: DecisionRecord[],
  runs: VerificationRunRecord[],
  handlers: MemoryTabHandlers,
): void {
  const ws = summary.workspace;
  const wt = summary.latestSnapshot?.worktree ?? ws.lastWorktree;
  const trackedPaths = ws.projectScope.allowedPaths;
  const revisitCount = decisions.filter((d) => d.status === 'needs_revisit').length;
  const passRuns = runs.filter((r) => r.verdict === 'pass');

  const decisionsHtml =
    decisions.length === 0
      ? '<p class="small muted mt-sm">暂未记录工程决策。记录为什么选这个方案、放弃了什么替代方案并关联代码/文档路径后，后续文件变更会自动高亮提醒重审。</p>'
      : decisions
          .map((d) => {
            const [sLabel, sTone] = DECISION_STATUS_LABELS[d.status];
            const changedSet = new Set(d.changedLinkedFiles);
            return `
              <div class="item-card ${d.status === 'needs_revisit' ? 'revisit' : ''}" data-dec-id="${esc(d.decisionId)}">
                <div class="between">
                  <div class="row">
                    <span class="pill ${sTone}">${esc(sLabel)}</span>
                    <strong>${esc(d.title)}</strong>
                  </div>
                  <div class="row">
                    ${
                      d.status === 'needs_revisit'
                        ? '<button type="button" class="btn primary btn-sm dec-reconfirm">重新确认仍有效</button>'
                        : ''
                    }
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

                <div class="row xs mt-xs">
                  ${d.linkedFiles
                    .map((p) => {
                      const missingBaseline = d.baselineDigests[p] === null;
                      return `<span class="pill ${changedSet.has(p) ? 'amber' : 'gray'} mono">${changedSet.has(p) ? 'Δ ' : ''}${esc(p)}${missingBaseline ? ' (未找到基线)' : ''}</span>`;
                    })
                    .join('')}
                  ${d.linkedCommit ? `<span class="pill blue mono">@ ${esc(shortHash(d.linkedCommit))}</span>` : ''}
                  <span class="muted">更新于 ${esc(fmtTime(d.updatedAt))}</span>
                </div>
              </div>
            `;
          })
          .join('');

  const runsHtml =
    runs.length === 0
      ? '<p class="small muted mt-sm">暂未登记验证运行或失败反证。所有历史失败反证会与后续通过记录并排保留，绝不因新的一次通过而覆盖旧反证。</p>'
      : runs
          .map((r) => {
            const [vLabel, vTone] = VERDICT_LABELS[r.verdict];
            const relatedDec = r.relatedDecisionId
              ? decisions.find((d) => d.decisionId === r.relatedDecisionId)
              : null;
            const resolvedBy = r.resolvedByRunId ? runs.find((x) => x.runId === r.resolvedByRunId) : null;
            return `
              <div class="item-card ${r.verdict === 'fail' && !r.resolvedByRunId ? 'fail' : ''}" data-run-id="${esc(r.runId)}">
                <div class="between">
                  <div class="row">
                    <span class="pill ${vTone}">${esc(vLabel)}</span>
                    ${r.isCounterexample ? '<span class="pill red">反证</span>' : ''}
                    ${resolvedBy ? `<span class="pill blue">已有后续验证：${esc(resolvedBy.title)}</span>` : ''}
                    <strong>${esc(r.title)}</strong>
                  </div>
                  <div class="row">
                    ${
                      r.verdict === 'fail' && passRuns.length > 0
                        ? `
                          <select class="run-resolve-sel select-inline" aria-label="关联后续通过验证">
                            <option value="">（未关联后续通过）</option>
                            ${passRuns
                              .map(
                                (p) =>
                                  `<option value="${esc(p.runId)}" ${r.resolvedByRunId === p.runId ? 'selected' : ''}>后续通过：${esc(p.title.slice(0, 28))}</option>`,
                              )
                              .join('')}
                          </select>
                        `
                        : ''
                    }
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
              </div>
            `;
          })
          .join('');

  container.innerHTML = `
    ${
      revisitCount > 0
        ? `<div class="banner warn banner-inline">有 ${revisitCount} 条工程决策的关联文件在最新快照中发生了变化，请核对下方高亮条目并确认是否仍然成立。</div>`
        : ''
    }

    <div class="panel">
      <h3>工程决策与约束（Engineering Decisions）</h3>
      <p class="small muted mt-xs">关联仓库内的文档或源码文件（如 <code>client/src/core/store.ts</code>），文件变更时自动标为「建议重审」。</p>

      <details class="mt-sm">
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

      <div class="stack mt-md">${decisionsHtml}</div>
    </div>

    <div class="panel">
      <h3>验证运行与失败反证（Verification Runs & Counterexamples）</h3>
      <p class="small muted mt-xs">失败反证与后续通过并排保留，绝不覆写历史失败记录。</p>

      <details class="mt-sm">
        <summary class="link-btn">+ 登记验证运行 / 失败反证</summary>
        <form id="createRunForm" class="stack mt-sm">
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

      <div class="stack mt-md">${runsHtml}</div>
    </div>
  `;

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

  container.querySelector('#createRunForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = (container.querySelector('#runTitle') as HTMLInputElement).value.trim();
    if (!title) return;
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
    });
  });

  for (const card of container.querySelectorAll<HTMLElement>('[data-dec-id]')) {
    const decisionId = card.dataset.decId!;
    const titleText = card.querySelector('strong')?.textContent ?? '';
    card.querySelector('.dec-reconfirm')?.addEventListener('click', () => {
      handlers.onUpdateDecision({ decisionId, reconfirmActive: true });
    });
    card.querySelector('.dec-supersede')?.addEventListener('click', () => {
      handlers.onUpdateDecision({ decisionId, status: 'superseded' });
    });
    card.querySelector('.dec-del')?.addEventListener('click', () => {
      handlers.onDeleteDecision(decisionId, titleText);
    });
  }

  for (const card of container.querySelectorAll<HTMLElement>('[data-run-id]')) {
    const runId = card.dataset.runId!;
    const titleText = card.querySelector('strong')?.textContent ?? '';
    card.querySelector<HTMLSelectElement>('.run-resolve-sel')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      handlers.onMarkRunResolved(runId, val || null);
    });
    card.querySelector('.run-del')?.addEventListener('click', () => {
      handlers.onDeleteRun(runId, titleText);
    });
  }
}
