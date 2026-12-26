import type { AttentionFeedItem, WorkspaceSummary } from '../shared/types.js';
import { esc, fmtTime, shortHash } from './shared.js';

export type DashboardHandlers = {
  onAddProject: () => void;
  onRefreshAll: () => void;
  onExportGlobalDigest: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onOpenAttentionItem: (item: AttentionFeedItem) => void;
  onPinWorkspace: (workspaceId: string, pinned: boolean) => void;
  onRenameWorkspace: (workspaceId: string, currentLabel: string) => void;
  onRefreshWorkspace: (workspaceId: string) => void;
  onOpenFolder: (workspaceId: string) => void;
  onRemoveWorkspace: (workspaceId: string, label: string) => void;
};

export function renderDashboardView(
  container: HTMLElement,
  workspaces: WorkspaceSummary[],
  attentionFeed: AttentionFeedItem[],
  handlers: DashboardHandlers,
): void {
  if (workspaces.length === 0) {
    container.innerHTML = `
      <div class="panel hero">
        <div class="eyebrow">LOCAL-FIRST PERSONAL ENGINEERING WORKBENCH</div>
        <h1 class="mt-xs">欢迎使用 TraceDesk</h1>
        <p class="muted mt-sm">
          离线管理任意本地 Git 仓库与 Markdown 文档：自动跟踪分支与未提交变更、查看逐行快照 Diff、记录工程决策并在关联文件修改时自动提醒重审、保留历史失败反证，并一键导出交接简报。
        </p>
        <div class="row mt-md">
          <button id="dashBtnAddFirst" class="btn primary" type="button">+ 添加第一个本地项目</button>
        </div>
      </div>
      <div class="cols-2">
        <div class="panel">
          <h3>通用 Markdown + Git 工作树</h3>
          <p class="small muted mt-xs">自动发现 README、TODO、ROADMAP、docs/、adr/、plans/ 下的文档与标题结构，并展示脏文件明细、最近提交与关联工作树。</p>
        </div>
        <div class="panel">
          <h3>工程记忆与失败反证</h3>
          <p class="small muted mt-xs">决策关联源码或文档后，一旦文件变更即自动标为「建议重审」而不覆盖原理由；所有失败反证与后续通过记录并排保留。</p>
        </div>
      </div>
    `;
    container.querySelector('#dashBtnAddFirst')?.addEventListener('click', handlers.onAddProject);
    return;
  }

  const dirtyRepos = workspaces.filter((w) => w.workspace.lastWorktree?.dirty).length;
  const activeTasks = workspaces.reduce((sum, w) => sum + w.openTaskCount + w.inProgressTaskCount + w.blockedTaskCount, 0);
  const revisitDecisions = workspaces.reduce((sum, w) => sum + w.revisitDecisionCount, 0);
  const unresolvedFails = workspaces.reduce((sum, w) => sum + w.unresolvedFailCount, 0);

  const cardsHtml = workspaces
    .map((s) => {
      const ws = s.workspace;
      const wt = s.latestSnapshot?.worktree ?? ws.lastWorktree;
      const branchLabel = wt?.isGitRepo
        ? wt.detached
          ? `detached @ ${shortHash(wt.head)}`
          : `${wt.branch ?? '(unborn)'} · ${shortHash(wt.head)}`
        : '纯文件模式';
      const dirtyCount = wt?.isGitRepo
        ? wt.stagedCount + wt.unstagedCount + wt.untrackedCount + wt.conflictedCount
        : 0;
      const openTasks = s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount;

      return `
        <article
          class="project-card ${ws.pinned ? 'pinned' : ''}"
          data-ws-id="${esc(ws.workspaceId)}"
          data-att="${s.needsAttention ? '1' : '0'}"
          data-dirty="${dirtyCount > 0 ? '1' : '0'}"
          data-pinned="${ws.pinned ? '1' : '0'}"
        >
          <div class="between">
            <div class="row">
              ${ws.pinned ? '<span class="pill amber">置顶</span>' : ''}
              <button type="button" class="link-btn project-card-title" data-action="open" data-id="${esc(ws.workspaceId)}">
                ${esc(ws.label)}
              </button>
            </div>
            <span class="pill ${ws.paused ? 'gray' : ws.lastCheckState === 'unknown' ? 'red' : s.needsAttention ? 'amber' : 'green'}">
              ${ws.paused ? '已暂停' : ws.lastCheckState === 'unknown' ? '读取异常' : s.needsAttention ? '待关注' : '正常'}
            </span>
          </div>

          <div class="mono xs muted" title="${esc(ws.rootPath)}">${esc(ws.rootPath)}</div>

          <div class="row">
            <span class="pill blue mono">${esc(branchLabel)}</span>
            ${dirtyCount > 0 ? `<span class="pill amber">脏文件 ${dirtyCount}</span>` : wt?.isGitRepo ? '<span class="pill green">干净</span>' : ''}
            ${openTasks > 0 ? `<span class="pill gray">未完任务 ${openTasks}</span>` : ''}
            ${s.revisitDecisionCount > 0 ? `<span class="pill amber">待重审决策 ${s.revisitDecisionCount}</span>` : ''}
            ${s.unresolvedFailCount > 0 ? `<span class="pill red">未解反证 ${s.unresolvedFailCount}</span>` : ''}
            ${s.legacyArchivedFailCount > 0 ? `<span class="pill gray">历史归档失败 ${s.legacyArchivedFailCount}</span>` : ''}
          </div>

          <div class="between xs muted">
            <span>快照：${s.snapshotCount} · 清单：${s.latestSnapshot ? `${s.latestSnapshot.overview.checklistDone}/${s.latestSnapshot.overview.checklistTotal}` : '—'}</span>
            <span>上次核对：${esc(fmtTime(ws.lastSuccessCheckAt))}</span>
          </div>

          <div class="row">
            <button type="button" class="btn primary btn-sm" data-action="open" data-id="${esc(ws.workspaceId)}">进入项目</button>
            <button type="button" class="btn quiet btn-sm" data-action="refresh" data-id="${esc(ws.workspaceId)}">刷新</button>
            <button type="button" class="btn quiet btn-sm" data-action="pin" data-id="${esc(ws.workspaceId)}" data-pinned="${ws.pinned ? '1' : '0'}">${ws.pinned ? '取消置顶' : '置顶'}</button>
            <button type="button" class="btn quiet btn-sm" data-action="rename" data-id="${esc(ws.workspaceId)}" data-label="${esc(ws.label)}">重命名</button>
            <button type="button" class="btn quiet btn-sm" data-action="explorer" data-id="${esc(ws.workspaceId)}">打开目录</button>
            <button type="button" class="btn danger btn-sm" data-action="remove" data-id="${esc(ws.workspaceId)}" data-label="${esc(ws.label)}">移出</button>
          </div>
        </article>
      `;
    })
    .join('');

  const attentionLabels: Record<AttentionFeedItem['kind'], string> = {
    unresolved_fail: '未解反证',
    check_error: '采集异常',
    revisit_decision: '建议重审',
    blocked_task: '阻塞任务',
  };

  const attentionHtml =
    attentionFeed.length > 0
      ? `
        <div class="panel mb-md">
          <div class="between">
            <div>
              <h3>跨项目待处理提醒 (${attentionFeed.length})</h3>
              <p class="xs muted mt-xs">聚合所有项目的未解决失败反证、关联文件变动的工程决策、阻塞任务与采集异常，点击直达处理。</p>
            </div>
          </div>
          <div class="attention-feed">
            ${attentionFeed
              .slice(0, 10)
              .map(
                (item, idx) => `
                  <div class="attention-row ${item.severity}">
                    <div>
                      <div class="row">
                        <span class="pill ${item.severity === 'error' ? 'red' : 'amber'}">${esc(attentionLabels[item.kind])}</span>
                        <span class="pill blue">${esc(item.workspaceLabel)}</span>
                        <strong>${esc(item.title)}</strong>
                      </div>
                      <div class="small muted mt-xs">${esc(item.detail)}</div>
                    </div>
                    <button type="button" class="btn quiet btn-sm" data-att-idx="${idx}">直达处理</button>
                  </div>
                `,
              )
              .join('')}
          </div>
        </div>
      `
      : '';

  container.innerHTML = `
    <div class="between mb-md">
      <div>
        <h2>多项目总览</h2>
        <p class="small muted">快捷键：Ctrl+K 全局检索 · Ctrl+R 立即刷新 · Ctrl+0 返回总览 · Ctrl+1–5 切换项目标签页</p>
      </div>
      <div class="row">
        <button id="dashGlobalDigest" class="btn quiet" type="button">导出全局简报</button>
        <button id="dashRefreshAll" class="btn quiet" type="button">全部立即刷新</button>
        <button id="dashAddProject" class="btn primary" type="button">+ 添加项目</button>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="xs muted">已接入项目</div>
        <div class="kpi-val">${workspaces.length}</div>
      </div>
      <div class="kpi-card ${dirtyRepos > 0 ? 'warn' : ''}">
        <div class="xs muted">有未提交变更</div>
        <div class="kpi-val">${dirtyRepos}</div>
      </div>
      <div class="kpi-card">
        <div class="xs muted">活跃跟踪任务</div>
        <div class="kpi-val">${activeTasks}</div>
      </div>
      <div class="kpi-card ${revisitDecisions > 0 ? 'warn' : ''}">
        <div class="xs muted">待重审工程决策</div>
        <div class="kpi-val">${revisitDecisions}</div>
      </div>
      <div class="kpi-card ${unresolvedFails > 0 ? 'alert' : ''}">
        <div class="xs muted">未解决失败反证</div>
        <div class="kpi-val">${unresolvedFails}</div>
      </div>
    </div>

    ${attentionHtml}

    ${
      workspaces.length > 1
        ? `
          <div class="toolbar-row mb-sm">
            <h3>已接入项目 (${workspaces.length})</h3>
            <div class="filter-pills">
              <button type="button" class="filter-pill active" data-dash-filter="all">全部 (${workspaces.length})</button>
              <button type="button" class="filter-pill" data-dash-filter="attention">待关注 (${workspaces.filter((w) => w.needsAttention).length})</button>
              <button type="button" class="filter-pill" data-dash-filter="dirty">有脏变更 (${dirtyRepos})</button>
              <button type="button" class="filter-pill" data-dash-filter="pinned">已置顶 (${workspaces.filter((w) => w.workspace.pinned).length})</button>
            </div>
          </div>
        `
        : ''
    }

    <div class="project-grid">${cardsHtml}</div>
    <p id="dashFilterEmpty" class="small muted mt-md hidden">当前筛选下没有匹配的项目。</p>
  `;

  const emptyDashEl = container.querySelector('#dashFilterEmpty');
  for (const pill of container.querySelectorAll<HTMLButtonElement>('[data-dash-filter]')) {
    pill.addEventListener('click', () => {
      const mode = pill.dataset.dashFilter!;
      for (const b of container.querySelectorAll<HTMLButtonElement>('[data-dash-filter]')) {
        b.classList.toggle('active', b === pill);
      }
      let visible = 0;
      for (const card of container.querySelectorAll<HTMLElement>('.project-card[data-ws-id]')) {
        const show =
          mode === 'all' ||
          (mode === 'attention' && card.dataset.att === '1') ||
          (mode === 'dirty' && card.dataset.dirty === '1') ||
          (mode === 'pinned' && card.dataset.pinned === '1');
        card.classList.toggle('hidden', !show);
        if (show) visible++;
      }
      emptyDashEl?.classList.toggle('hidden', visible > 0);
    });
  }

  container.querySelector('#dashGlobalDigest')?.addEventListener('click', handlers.onExportGlobalDigest);
  container.querySelector('#dashRefreshAll')?.addEventListener('click', handlers.onRefreshAll);
  container.querySelector('#dashAddProject')?.addEventListener('click', handlers.onAddProject);

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-att-idx]')) {
    btn.addEventListener('click', () => {
      const item = attentionFeed[Number(btn.dataset.attIdx)];
      if (item) handlers.onOpenAttentionItem(item);
    });
  }

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-action]')) {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      const id = btn.dataset.id!;
      if (action === 'open') handlers.onSelectWorkspace(id);
      else if (action === 'refresh') handlers.onRefreshWorkspace(id);
      else if (action === 'pin') handlers.onPinWorkspace(id, btn.dataset.pinned !== '1');
      else if (action === 'rename') handlers.onRenameWorkspace(id, btn.dataset.label ?? '');
      else if (action === 'explorer') handlers.onOpenFolder(id);
      else if (action === 'remove') handlers.onRemoveWorkspace(id, btn.dataset.label ?? '');
    });
  }
}
