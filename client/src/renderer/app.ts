import type {
  AppStatePayload,
  CollectionCheck,
  DecisionRecord,
  ProjectScopePreview,
  ProjectSnapshot,
  RepoGitOverview,
  TaskRecord,
  TaskStatus,
  VerificationRunRecord,
  WorkspaceSummary,
} from '../shared/types.js';
import { renderDashboardView } from './dashboard-view.js';
import { renderDiffTab, type DiffViewState } from './diff-view.js';
import { openGitDiffModal, openGlobalSearchModal } from './inspect-modals.js';
import { renderMemoryTab, renderTasksTab, type MemoryFilterState } from './memory-view.js';
import { renderOverviewTab, renderScopeTab } from './overview-view.js';
import {
  openAddProjectModal,
  openEvidenceModal,
  openGlobalDigestModal,
  openHandoffModal,
  openSettingsModal,
} from './settings-modal.js';
import { askConfirm, askPromptText, esc, fmtTime, shortHash, wireDialogCloseButtons } from './shared.js';

type ProjectTabKey = 'overview' | 'diff' | 'tasks' | 'memory' | 'scope';

const api = window.tracedesk;

let appState: AppStatePayload | null = null;
let selectedWorkspaceId: string | null = null; // null = Dashboard Home
let activeTab: ProjectTabKey = 'overview';
let sidebarSearchQuery = '';
let taskStatusFilter: TaskStatus | 'all' = 'all';
let taskSearchQuery = '';
let memoryFilters: MemoryFilterState = {
  decisionStatus: 'all',
  decisionQuery: '',
  runFilter: 'all',
  runQuery: '',
};
let commitLimit = 40;

let cachedSnapshots: ProjectSnapshot[] = [];
let cachedChecks: CollectionCheck[] = [];
let cachedGitOverview: RepoGitOverview | null = null;
let cachedScopePreview: ProjectScopePreview | null = null;
let cachedTasks: TaskRecord[] = [];
let cachedDecisions: DecisionRecord[] = [];
let cachedRuns: VerificationRunRecord[] = [];
let diffState: DiffViewState = { beforeId: null, afterId: null, compareLive: true, result: null };
let diffUserCustomized = false;
let scopeFormDirty = false;
let deferredTabRender = false;
let detailsLoadSeq = 0;

let bannerTimer: number | undefined;

function hasActiveFormEdit(): boolean {
  const projectView = document.getElementById('projectView');
  if (!projectView || projectView.classList.contains('hidden')) return false;

  const activeEl = document.activeElement;
  if (
    activeEl &&
    projectView.contains(activeEl) &&
    (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')
  ) {
    return true;
  }

  if (activeTab === 'tasks') {
    const titleVal = (document.getElementById('taskTitle') as HTMLInputElement | null)?.value.trim() ?? '';
    const descVal = (document.getElementById('taskDesc') as HTMLTextAreaElement | null)?.value.trim() ?? '';
    if (titleVal || descVal) return true;
    if (document.querySelector('#panel-tasks .task-edit-panel:not(.hidden)')) return true;
  } else if (activeTab === 'memory') {
    if (document.querySelector('#panel-memory details[open]')) return true;
    if (document.querySelector('#panel-memory .dec-edit-panel:not(.hidden)')) return true;
    if (document.querySelector('#panel-memory .run-edit-panel:not(.hidden)')) return true;
  } else if (activeTab === 'scope') {
    if (scopeFormDirty) return true;
  }
  return false;
}

function flushDeferredRenderIfIdle(): void {
  if (!deferredTabRender) return;
  if (hasActiveFormEdit()) return;
  const summary = getSelectedSummary();
  if (!summary) return;
  deferredTabRender = false;
  renderActiveProjectTab(summary);
}

function showBanner(tone: 'ok' | 'warn' | 'error', text: string): void {
  const el = document.getElementById('globalBanner')!;
  el.className = `banner ${tone}`;
  el.textContent = text;
  if (bannerTimer) window.clearTimeout(bannerTimer);
  if (tone === 'ok') {
    bannerTimer = window.setTimeout(() => el.classList.add('hidden'), 4200);
  }
}

async function runAction(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    showBanner('error', err instanceof Error ? err.message : String(err));
  }
}

function applyTheme(theme: 'system' | 'light' | 'dark'): void {
  if (theme === 'system') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.dataset.theme = theme;
  }
}

function getSelectedSummary(): WorkspaceSummary | null {
  if (!appState || !selectedWorkspaceId) return null;
  return appState.workspaces.find((w) => w.workspace.workspaceId === selectedWorkspaceId) ?? null;
}

function renderTopBar(): void {
  const badge = document.getElementById('workerBadge')!;
  if (!appState) return;
  const st = appState.runtime.workerState;
  if (st === 'ready') {
    badge.className = 'pill green';
    badge.textContent = '就绪';
  } else if (st === 'degraded') {
    badge.className = 'pill red';
    badge.textContent = '降级（可恢复备份）';
    if (appState.runtime.workerLastError) {
      showBanner('error', appState.runtime.workerLastError);
    }
  } else {
    badge.className = 'pill amber';
    badge.textContent = st === 'restarting' ? '恢复中…' : '启动中…';
  }
  applyTheme(appState.runtime.preferences.theme);
}

function renderSidebar(): void {
  const listEl = document.getElementById('workspaceList')!;
  const navHome = document.getElementById('btnNavDashboard')!;
  const countPill = document.getElementById('totalProjectsPill')!;

  const all = appState?.workspaces ?? [];
  countPill.textContent = String(all.length);
  navHome.classList.toggle('active', selectedWorkspaceId === null);

  const q = sidebarSearchQuery.trim().toLowerCase();
  const filtered = q
    ? all.filter((s) => {
        const ws = s.workspace;
        const branch = (s.latestSnapshot?.worktree.branch ?? ws.lastWorktree?.branch ?? '').toLowerCase();
        return (
          ws.label.toLowerCase().includes(q) ||
          ws.rootPath.toLowerCase().includes(q) ||
          branch.includes(q)
        );
      })
    : all;

  if (filtered.length === 0) {
    listEl.innerHTML = `<p class="xs muted pad-sm">${all.length === 0 ? '尚未添加项目' : '无匹配项目'}</p>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((s) => {
      const ws = s.workspace;
      const wt = s.latestSnapshot?.worktree ?? ws.lastWorktree;
      const isSelected = ws.workspaceId === selectedWorkspaceId;
      const dirtyCount = wt?.isGitRepo
        ? wt.stagedCount + wt.unstagedCount + wt.untrackedCount + wt.conflictedCount
        : 0;
      const dotTone = ws.paused
        ? 'gray'
        : ws.lastCheckState === 'unknown' || s.unresolvedFailCount > 0
          ? 'red'
          : s.revisitDecisionCount > 0 || dirtyCount > 0
            ? 'amber'
            : 'green';

      return `
        <button type="button" class="ws-item ${isSelected ? 'active' : ''}" data-select-ws="${esc(ws.workspaceId)}">
          <div class="ws-title">
            <span>${ws.pinned ? '★ ' : ''}${esc(ws.label)}</span>
            <span class="pill ${dotTone}">${ws.paused ? '暂停' : s.revisitDecisionCount > 0 ? `重审 ${s.revisitDecisionCount}` : dirtyCount > 0 ? `脏 ${dirtyCount}` : '正常'}</span>
          </div>
          <div class="ws-sub mono">
            <span>${wt?.isGitRepo ? esc(wt.branch ?? 'detached') : '目录'}</span>
            ${s.unresolvedFailCount > 0 ? `<span class="text-danger">反证 ${s.unresolvedFailCount}</span>` : ''}
            ${s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount > 0 ? `<span>任务 ${s.openTaskCount + s.inProgressTaskCount + s.blockedTaskCount}</span>` : ''}
          </div>
        </button>
      `;
    })
    .join('');

  for (const btn of listEl.querySelectorAll<HTMLButtonElement>('[data-select-ws]')) {
    btn.addEventListener('click', () => void selectWorkspace(btn.dataset.selectWs!));
  }
}

function renderProjectHeader(summary: WorkspaceSummary): void {
  const el = document.getElementById('projectHeader')!;
  const ws = summary.workspace;
  const wt = summary.latestSnapshot?.worktree ?? ws.lastWorktree;

  el.innerHTML = `
    <div class="project-title-row">
      <div>
        <div class="row">
          ${ws.pinned ? '<span class="pill amber">置顶</span>' : ''}
          <h1>${esc(ws.label)}</h1>
          ${
            wt?.isGitRepo
              ? `<button type="button" class="pill blue mono" id="hdrCopyHead" title="点击复制完整 HEAD">${esc(wt.detached ? 'detached' : wt.branch ?? 'unborn')} · ${esc(shortHash(wt.head))}</button>`
              : '<span class="pill gray">纯文件快照</span>'
          }
          ${wt?.upstreamRef ? `<span class="pill gray mono">${esc(wt.upstreamRef)} +${wt.aheadCount ?? 0}/-${wt.behindCount ?? 0}</span>` : ''}
        </div>
        <div class="row xs muted mt-xs mono">
          <span>${esc(ws.rootPath)}</span>
          <button type="button" class="link-btn" id="hdrCopyPath">复制路径</button>
          <button type="button" class="link-btn" id="hdrOpenDir">打开目录</button>
          <span>最近核对：${esc(fmtTime(ws.lastSuccessCheckAt))}</span>
        </div>
      </div>
      <div class="row">
        <button id="hdrRefresh" class="btn primary btn-sm" type="button" title="Ctrl+R">立即刷新</button>
        <button id="hdrHandoff" class="btn quiet btn-sm" type="button">导出交接简报</button>
        <button id="hdrPin" class="btn quiet btn-sm" type="button">${ws.pinned ? '取消置顶' : '置顶'}</button>
        <button id="hdrRename" class="btn quiet btn-sm" type="button">重命名</button>
        <button id="hdrPause" class="btn quiet btn-sm" type="button">${ws.paused ? '恢复监听' : '暂停监听'}</button>
        <button id="hdrRemove" class="btn danger btn-sm" type="button">移出工作台</button>
      </div>
    </div>
  `;

  el.querySelector('#hdrCopyHead')?.addEventListener('click', () => {
    if (wt?.head) void copyWithToast(wt.head, '完整 HEAD 提交号');
  });
  el.querySelector('#hdrCopyPath')?.addEventListener('click', () => void copyWithToast(ws.rootPath, '项目路径'));
  el.querySelector('#hdrOpenDir')?.addEventListener('click', () =>
    void runAction(async () => {
      await api.openInExplorer({ workspaceId: ws.workspaceId });
    }),
  );
  el.querySelector('#hdrRefresh')?.addEventListener('click', () => void refreshCurrentWorkspace());
  el.querySelector('#hdrHandoff')?.addEventListener('click', () =>
    void runAction(async () => {
      await openHandoffModal(
        ws.label,
        async (opts) => (await api.buildHandoffBrief(ws.workspaceId, opts)).markdown,
        async (text) => copyWithToast(text, '交接简报 Markdown'),
        async (fileName, content) => {
          const res = await api.exportMarkdown({ defaultFileName: fileName, content });
          if (!res.canceled) showBanner('ok', `已导出交接简报：${res.filePath}`);
        },
        (msg) => showBanner('error', msg),
      );
    }),
  );
  el.querySelector('#hdrPin')?.addEventListener('click', () =>
    void runAction(async () => {
      await api.pinWorkspace(ws.workspaceId, !ws.pinned);
      await refreshAppState();
    }),
  );
  el.querySelector('#hdrRename')?.addEventListener('click', () => void renameWorkspaceFlow(ws.workspaceId, ws.label));
  el.querySelector('#hdrPause')?.addEventListener('click', () =>
    void runAction(async () => {
      await api.setPaused(ws.workspaceId, !ws.paused);
      await refreshAppState();
    }),
  );
  el.querySelector('#hdrRemove')?.addEventListener('click', () => void removeWorkspaceFlow(ws.workspaceId, ws.label));
}

function syncTabSelection(): void {
  const tabs = document.querySelectorAll<HTMLButtonElement>('#projectTablist [role="tab"]');
  for (const tab of tabs) {
    const key = tab.dataset.tab as ProjectTabKey;
    const selected = key === activeTab;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(`panel-${key}`);
    if (panel) panel.hidden = !selected;
  }
}

function renderActiveProjectTab(summary: WorkspaceSummary): void {
  const ws = summary.workspace;
  syncTabSelection();

  if (activeTab === 'overview') {
    renderOverviewTab(document.getElementById('panel-overview')!, summary, cachedGitOverview, cachedTasks, {
      onCopyText: (text, label) => void copyWithToast(text, label),
      onOpenExplorer: (opts) =>
        void runAction(async () => {
          await api.openInExplorer({ workspaceId: ws.workspaceId, ...opts });
        }),
      onOpenEvidence: (snapshotId, citation) =>
        void runAction(async () => {
          const ev = await api.getEvidence({
            workspaceId: ws.workspaceId,
            snapshotId,
            relativePath: citation.relativePath,
            locator: citation.locator,
            lineStart: citation.lineStart,
            lineEnd: citation.lineEnd,
          });
          openEvidenceModal(
            ev,
            (p) => void copyWithToast(p, '相对路径'),
            (rel) =>
              void runAction(async () => {
                await api.openInExplorer({ workspaceId: ws.workspaceId, relativePath: rel });
              }),
          );
        }),
      onConvertChecklistToTask: (item) =>
        void runAction(async () => {
          const wt = summary.latestSnapshot?.worktree ?? ws.lastWorktree;
          await api.createTask({
            workspaceId: ws.workspaceId,
            title: item.title,
            status: 'open',
            priority: 'normal',
            branchName: wt?.branch ?? null,
            commitOid: wt?.head ?? null,
            sourceFile: item.sourceFile,
            sourceLine: item.sourceLine,
          });
          showBanner('ok', `已将文档项转入跟踪任务：${item.title}`);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onBatchImportChecklists: (items) =>
        void runAction(async () => {
          const res = await api.importChecklistTasks({ workspaceId: ws.workspaceId, items });
          showBanner(
            'ok',
            `已批量转入 ${res.created.length} 项文档任务${res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 项已存在任务）` : ''}。`,
          );
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onLoadMoreCommits: () =>
        void runAction(async () => {
          commitLimit = Math.min(200, commitLimit + 40);
          cachedGitOverview = await api.getRepoGitOverview(ws.workspaceId, commitLimit);
          renderAll();
        }),
      onInspectDirtyFile: (relativePath) => void openDirtyFileDiffFlow(ws.workspaceId, relativePath),
      onInspectCommit: (oid) => void openCommitDiffFlow(ws.workspaceId, oid),
    });
  } else if (activeTab === 'diff') {
    renderDiffTab(
      document.getElementById('panel-diff')!,
      cachedSnapshots,
      diffState,
      { checks: cachedChecks, decisions: cachedDecisions, runs: cachedRuns },
      {
        onSelectCompare: (beforeId, afterId, compareLive) =>
          void runAction(async () => {
            diffUserCustomized = true;
            diffState = { beforeId, afterId, compareLive, result: null, fileFilter: diffState.fileFilter };
            renderActiveProjectTab(summary);
            const result = await api.diffSnapshots({
              workspaceId: ws.workspaceId,
              beforeSnapshotId: beforeId,
              afterSnapshotId: afterId,
              compareLive,
            });
            diffState = { beforeId, afterId, compareLive, result, fileFilter: diffState.fileFilter };
            renderActiveProjectTab(summary);
          }),
        onCopyDiff: (text) => void copyWithToast(text, '快照差异'),
        onFilterChange: (q) => {
          diffState = { ...diffState, fileFilter: q };
        },
        onJumpToMemoryItem: (itemId) => {
          activeTab = 'memory';
          memoryFilters = { decisionStatus: 'all', decisionQuery: '', runFilter: 'all', runQuery: '' };
          renderActiveProjectTab(summary);
          highlightItemCard(itemId);
        },
        onPruneSnapshots: (keepLatest) =>
          void runAction(async () => {
            const ok = await askConfirm({
              title: '精简历史快照',
              message: `将保留最近 ${keepLatest} 份快照（并自动保护所有待重审决策引用的快照），清理其余历史快照以释放本地 SQLite 空间。任务、工程决策和验证记录不会受任何影响。是否继续？`,
              confirmLabel: '确认精简',
              danger: false,
            });
            if (!ok) return;
            const res = await api.pruneSnapshots(ws.workspaceId, keepLatest);
            diffUserCustomized = false;
            showBanner(
              'ok',
              res.deletedCount > 0
                ? `已精简 ${res.deletedCount} 份旧快照，当前保留 ${res.remainingCount} 份快照。`
                : `无需清理，当前全部 ${res.remainingCount} 份快照均在保留范围内。`,
            );
            await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: true });
          }),
      },
    );
  } else if (activeTab === 'tasks') {
    renderTasksTab(document.getElementById('panel-tasks')!, summary, cachedTasks, taskStatusFilter, taskSearchQuery, {
      onCreateTask: (input) =>
        void runAction(async () => {
          await api.createTask({ workspaceId: ws.workspaceId, ...input });
          showBanner('ok', `已创建任务：${input.title}`);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onUpdateTask: (input) =>
        void runAction(async () => {
          await api.updateTask({ workspaceId: ws.workspaceId, ...input });
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onDeleteTask: (taskId, title) =>
        void runAction(async () => {
          const ok = await askConfirm({
            title: '删除任务',
            message: `确认删除任务「${title}」吗？`,
            confirmLabel: '删除任务',
          });
          if (!ok) return;
          await api.deleteTask(ws.workspaceId, taskId);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onFilterChange: (next) => {
        taskStatusFilter = next;
        renderActiveProjectTab(summary);
      },
      onSearchChange: (q) => {
        taskSearchQuery = q;
      },
      onFormCancel: () => flushDeferredRenderIfIdle(),
    });
  } else if (activeTab === 'memory') {
    renderMemoryTab(document.getElementById('panel-memory')!, summary, cachedDecisions, cachedRuns, memoryFilters, {
      onCreateDecision: (input) =>
        void runAction(async () => {
          await api.createDecision({ workspaceId: ws.workspaceId, ...input });
          showBanner('ok', `已保存工程决策：${input.title}`);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onUpdateDecision: (input) =>
        void runAction(async () => {
          await api.updateDecision({ workspaceId: ws.workspaceId, ...input });
          showBanner(
            'ok',
            input.reconfirmActive
              ? '已重新确认该决策有效并更新文件基线。'
              : input.title !== undefined
                ? '已保存工程决策修改。'
                : '已更新决策状态。',
          );
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onDeleteDecision: (decisionId, title) =>
        void runAction(async () => {
          const ok = await askConfirm({
            title: '删除工程决策',
            message: `确认删除决策「${title}」吗？`,
            confirmLabel: '删除决策',
          });
          if (!ok) return;
          await api.deleteDecision(ws.workspaceId, decisionId);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onInspectLinkedFileDiff: (relativePath) => void inspectDecisionFileDiffFlow(summary, relativePath),
      onCreateRun: (input) =>
        void runAction(async () => {
          await api.createRun({ workspaceId: ws.workspaceId, ...input });
          showBanner(
            'ok',
            input.resolvesRunId && input.verdict === 'pass'
              ? `已登记后续通过验证并关联原失败反证：${input.title}`
              : `已登记验证记录：${input.title}`,
          );
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onUpdateRun: (input) =>
        void runAction(async () => {
          await api.updateRun({ workspaceId: ws.workspaceId, ...input });
          showBanner('ok', '已保存验证记录修改（原始 verdict 保持不变）。');
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onMarkRunResolved: (runId, resolvedByRunId) =>
        void runAction(async () => {
          await api.markRunResolved({ workspaceId: ws.workspaceId, runId, resolvedByRunId });
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onDeleteRun: (runId, title) =>
        void runAction(async () => {
          const ok = await askConfirm({
            title: '删除运行记录',
            message: `确认删除验证记录「${title}」吗？`,
            confirmLabel: '删除记录',
          });
          if (!ok) return;
          await api.deleteRun(ws.workspaceId, runId);
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: false, includeDiff: false });
        }),
      onFilterChange: (patch) => {
        const needsRerender = patch.decisionStatus !== undefined || patch.runFilter !== undefined;
        memoryFilters = { ...memoryFilters, ...patch };
        if (needsRerender) renderActiveProjectTab(summary);
      },
      onFormCancel: () => flushDeferredRenderIfIdle(),
    });
  } else if (activeTab === 'scope') {
    scopeFormDirty = false;
    renderScopeTab(document.getElementById('panel-scope')!, summary, cachedScopePreview, {
      onReloadDiscovery: () =>
        void runAction(async () => {
          cachedScopePreview = await api.previewProjectScope(ws.workspaceId);
          scopeFormDirty = false;
          showBanner('ok', `已重新扫描目录，发现 ${cachedScopePreview.availableDocs.length} 份文档。`);
          renderActiveProjectTab(summary);
        }),
      onDirty: () => {
        scopeFormDirty = true;
      },
      onSaveScope: (payload) =>
        void runAction(async () => {
          await api.updateProjectScope({ workspaceId: ws.workspaceId, ...payload });
          scopeFormDirty = false;
          showBanner('ok', '项目范围与章节映射已保存并重新核对。');
          await refreshAndReloadDetails(ws.workspaceId, { includeGit: true, includeDiff: true });
        }),
    });
  }
}

function renderAll(options: { preserveActiveForm?: boolean } = {}): void {
  renderTopBar();
  renderSidebar();

  const dashEl = document.getElementById('dashboardView')!;
  const projEl = document.getElementById('projectView')!;
  const summary = getSelectedSummary();

  if (!summary) {
    selectedWorkspaceId = null;
    deferredTabRender = false;
    dashEl.classList.remove('hidden');
    projEl.classList.add('hidden');
    renderDashboardView(dashEl, appState?.workspaces ?? [], appState?.attentionFeed ?? [], {
      onAddProject: () => void addProjectFlow(),
      onRefreshAll: () =>
        void runAction(async () => {
          const results = await api.reconcileAll();
          await refreshAppState();
          const failed = results.filter((r) => r.state !== 'readable');
          if (failed.length > 0) {
            showBanner('warn', `已完成全部项目刷新，其中 ${failed.length} 个读取异常。`);
          } else {
            showBanner('ok', '已完成全部项目刷新。');
          }
        }),
      onExportGlobalDigest: () =>
        void runAction(async () => {
          await openGlobalDigestModal(
            async (opts) => (await api.buildGlobalHandoffDigest(opts)).markdown,
            async (text) => copyWithToast(text, '跨项目总览简报 Markdown'),
            async (fileName, content) => {
              const res = await api.exportMarkdown({ defaultFileName: fileName, content });
              if (!res.canceled) showBanner('ok', `已导出跨项目总览简报：${res.filePath}`);
            },
            (msg) => showBanner('error', msg),
          );
        }),
      onSelectWorkspace: (id) => void selectWorkspace(id),
      onOpenAttentionItem: (item) =>
        void navigateToTarget({
          workspaceId: item.workspaceId,
          targetTab: item.targetTab,
          itemId: item.itemId,
        }),
      onPinWorkspace: (id, pinned) =>
        void runAction(async () => {
          await api.pinWorkspace(id, pinned);
          await refreshAppState();
        }),
      onRenameWorkspace: (id, label) => void renameWorkspaceFlow(id, label),
      onRefreshWorkspace: (id) =>
        void runAction(async () => {
          const res = await api.reconcileNow(id);
          await refreshAppState();
          if (res.state !== 'readable') {
            showBanner(res.reason === 'workspace_paused' ? 'warn' : 'error', `刷新未完成：${res.reason ?? '读取异常'}`);
          } else {
            showBanner('ok', '项目已刷新。');
          }
        }),
      onOpenFolder: (id) =>
        void runAction(async () => {
          await api.openInExplorer({ workspaceId: id });
        }),
      onRemoveWorkspace: (id, label) => void removeWorkspaceFlow(id, label),
    });
    return;
  }

  dashEl.classList.add('hidden');
  projEl.classList.remove('hidden');
  renderProjectHeader(summary);
  if (options.preserveActiveForm && hasActiveFormEdit()) {
    deferredTabRender = true;
    return;
  }
  deferredTabRender = false;
  renderActiveProjectTab(summary);
}

async function copyWithToast(text: string, label: string): Promise<void> {
  await runAction(async () => {
    await api.copyText(text);
    showBanner('ok', `已复制${label}到剪贴板。`);
  });
}

async function openCommitDiffFlow(workspaceId: string, oid: string): Promise<void> {
  await runAction(async () => {
    const view = await api.getCommitDiff(workspaceId, oid);
    openGitDiffModal(view, {
      onCopy: (text, label) => void copyWithToast(text, label),
    });
  });
}

async function openDirtyFileDiffFlow(workspaceId: string, relativePath: string): Promise<void> {
  await runAction(async () => {
    const view = await api.getDirtyFileDiff(workspaceId, relativePath);
    openGitDiffModal(view, {
      onCopy: (text, label) => void copyWithToast(text, label),
      onRevealFile: (rel) =>
        void runAction(async () => {
          await api.openInExplorer({ workspaceId, relativePath: rel });
        }),
    });
  });
}

async function inspectDecisionFileDiffFlow(summary: WorkspaceSummary, relativePath: string): Promise<void> {
  const ws = summary.workspace;
  const wt = summary.latestSnapshot?.worktree ?? ws.lastWorktree;
  const isDirtyInGit = Boolean(
    ws.projectScope.allowGit && wt?.isGitRepo && wt.dirtyFiles.some((f) => f.path === relativePath),
  );

  if (isDirtyInGit) {
    await openDirtyFileDiffFlow(ws.workspaceId, relativePath);
    return;
  }

  if (ws.projectScope.allowedPaths.includes(relativePath) && cachedSnapshots.length > 0) {
    activeTab = 'diff';
    diffUserCustomized = true;
    const latest = cachedSnapshots[cachedSnapshots.length - 1];
    const prev = cachedSnapshots.length >= 2 ? cachedSnapshots[cachedSnapshots.length - 2] : null;
    const beforeId = prev ? prev.id : latest.id;
    const afterId = prev ? latest.id : null;
    const compareLive = !prev;
    diffState = { beforeId, afterId, compareLive, result: null, fileFilter: relativePath };
    renderActiveProjectTab(summary);
    await runAction(async () => {
      const result = await api.diffSnapshots({
        workspaceId: ws.workspaceId,
        beforeSnapshotId: beforeId,
        afterSnapshotId: afterId,
        compareLive,
      });
      if (selectedWorkspaceId !== ws.workspaceId) return;
      diffState = { beforeId, afterId, compareLive, result, fileFilter: relativePath };
      renderActiveProjectTab(summary);
      showBanner('ok', `已定位到关联文件快照差异：${relativePath}`);
    });
    return;
  }

  if (ws.projectScope.allowGit && wt?.isGitRepo) {
    await openDirtyFileDiffFlow(ws.workspaceId, relativePath);
    return;
  }

  showBanner('warn', `文件「${relativePath}」未纳入文档快照且未启用 Git，无法直接比对差异。`);
}

function highlightItemCard(itemId: string): void {
  const selector = `[data-dec-id="${CSS.escape(itemId)}"], [data-run-id="${CSS.escape(itemId)}"], [data-task-id="${CSS.escape(itemId)}"]`;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('highlight-flash');
  void el.offsetWidth;
  el.classList.add('highlight-flash');
}

async function navigateToTarget(target: {
  workspaceId: string;
  targetTab: ProjectTabKey;
  itemId?: string | null;
  snapshotId?: number | null;
  relativePath?: string | null;
  lineStart?: number | null;
}): Promise<void> {
  if (selectedWorkspaceId !== target.workspaceId) {
    selectedWorkspaceId = target.workspaceId;
    commitLimit = 40;
    cachedSnapshots = [];
    cachedChecks = [];
    cachedGitOverview = null;
    cachedScopePreview = null;
    cachedTasks = [];
    cachedDecisions = [];
    cachedRuns = [];
    diffUserCustomized = false;
    scopeFormDirty = false;
    deferredTabRender = false;
    taskStatusFilter = 'all';
    taskSearchQuery = '';
    memoryFilters = { decisionStatus: 'all', decisionQuery: '', runFilter: 'all', runQuery: '' };
    diffState = { beforeId: null, afterId: null, compareLive: true, result: null };
  }
  activeTab = target.targetTab;
  // Clear restrictive status filters when jumping straight to an item so the card is visible
  if (target.itemId && target.targetTab === 'memory') {
    memoryFilters = { decisionStatus: 'all', decisionQuery: '', runFilter: 'all', runQuery: '' };
  } else if (target.itemId && target.targetTab === 'tasks') {
    taskStatusFilter = 'all';
    taskSearchQuery = '';
  }

  renderAll();
  await runAction(async () => {
    const ok = await loadWorkspaceDetails(target.workspaceId, {
      includeGit: target.targetTab === 'overview',
      includeDiff: target.targetTab === 'diff',
    });
    if (!ok) return;
    renderAll();

    if (target.snapshotId && target.relativePath) {
      const ev = await api.getEvidence({
        workspaceId: target.workspaceId,
        snapshotId: target.snapshotId,
        relativePath: target.relativePath,
        locator: target.relativePath,
        lineStart: target.lineStart ?? 1,
        lineEnd: (target.lineStart ?? 1) + 25,
      });
      openEvidenceModal(
        ev,
        (p) => void copyWithToast(p, '相对路径'),
        (rel) =>
          void runAction(async () => {
            await api.openInExplorer({ workspaceId: target.workspaceId, relativePath: rel });
          }),
      );
      return;
    }

    if (target.itemId) {
      highlightItemCard(target.itemId);
    }
  });
}

function openGlobalSearchFlow(): void {
  openGlobalSearchModal({
    onSearch: (q) => api.searchGlobal(q, 40),
    onSelect: (hit) =>
      void navigateToTarget({
        workspaceId: hit.workspaceId,
        targetTab: hit.targetTab,
        itemId: hit.itemId,
        snapshotId: hit.snapshotId,
        relativePath: hit.relativePath,
        lineStart: hit.lineStart,
      }),
  });
}

async function addProjectFlow(): Promise<void> {
  await runAction(async () => {
    const picked = await api.pickFolderForPreview();
    if (picked.canceled || !picked.previewToken || !picked.preview) return;
    openAddProjectModal(
      picked.previewToken,
      picked.preview,
      async (payload) => {
        const added = await api.addProject(payload);
        await refreshAppState();
        await selectWorkspace(added.workspace.workspaceId);
        showBanner('ok', `已添加项目：${added.workspace.label}`);
      },
      (msg) => showBanner('error', msg),
    );
  });
}

async function renameWorkspaceFlow(workspaceId: string, currentLabel: string): Promise<void> {
  const next = await askPromptText({
    title: '重命名项目',
    label: '请输入新的工作台显示名称（不修改磁盘目录名）',
    initialValue: currentLabel,
  });
  if (!next || next === currentLabel) return;
  await runAction(async () => {
    await api.renameWorkspace(workspaceId, next);
    await refreshAppState();
    showBanner('ok', `已重命名为：${next}`);
  });
}

async function removeWorkspaceFlow(workspaceId: string, label: string): Promise<void> {
  const ok = await askConfirm({
    title: '从 TraceDesk 移出项目',
    message: `确定将「${label}」从工作台移出吗？此操作仅删除 TraceDesk 本地 SQLite 中的快照、任务、决策和运行记录，绝不修改目标仓库磁盘上的任何文件。`,
    confirmLabel: '确认移出',
  });
  if (!ok) return;
  await runAction(async () => {
    await api.removeWorkspace(workspaceId);
    if (selectedWorkspaceId === workspaceId) selectedWorkspaceId = null;
    await refreshAppState();
    showBanner('ok', `已从工作台移出：${label}`);
  });
}

async function loadWorkspaceDetails(
  workspaceId: string,
  options: { includeGit?: boolean; includeDiff?: boolean } = {},
): Promise<boolean> {
  const includeGit = options.includeGit ?? true;
  const includeDiff = options.includeDiff ?? (activeTab === 'diff' || !diffState.result);
  const mySeq = ++detailsLoadSeq;

  const [snapshots, checks, tasks, decisions, runs, gitOverview] = await Promise.all([
    api.listSnapshots(workspaceId),
    api.listChecks(workspaceId),
    api.listTasks(workspaceId),
    api.listDecisions(workspaceId),
    api.listRuns(workspaceId),
    includeGit ? api.getRepoGitOverview(workspaceId, commitLimit) : Promise.resolve(cachedGitOverview),
  ]);
  if (selectedWorkspaceId !== workspaceId || mySeq !== detailsLoadSeq) return false;

  cachedSnapshots = snapshots;
  cachedChecks = checks;
  cachedTasks = tasks;
  cachedDecisions = decisions;
  cachedRuns = runs;
  if (includeGit) cachedGitOverview = gitOverview;

  // Initialize, auto-advance, or recover diff view selection cleanly
  if (snapshots.length > 0) {
    const snapIds = new Set(snapshots.map((s) => s.id));
    const latest = snapshots[snapshots.length - 1];
    const prev = snapshots.length >= 2 ? snapshots[snapshots.length - 2] : null;
    const beforeInvalid = diffState.beforeId !== null && !snapIds.has(diffState.beforeId);
    const afterInvalid = !diffState.compareLive && (diffState.afterId === null || !snapIds.has(diffState.afterId));

    if (!diffUserCustomized || beforeInvalid || afterInvalid) {
      diffUserCustomized = false;
      diffState = {
        beforeId: prev ? prev.id : latest.id,
        afterId: prev ? latest.id : null,
        compareLive: !prev,
        result: null,
      };
    }

    if (includeDiff) {
      const diffRes = await api.diffSnapshots({
        workspaceId,
        beforeSnapshotId: diffState.beforeId,
        afterSnapshotId: diffState.afterId,
        compareLive: diffState.compareLive,
      });
      if (selectedWorkspaceId !== workspaceId || mySeq !== detailsLoadSeq) return false;
      diffState = { ...diffState, result: diffRes };
    }
  } else {
    diffState = { beforeId: null, afterId: null, compareLive: true, result: null };
  }

  if (activeTab === 'scope' && !cachedScopePreview) {
    const preview = await api.previewProjectScope(workspaceId);
    if (selectedWorkspaceId !== workspaceId || mySeq !== detailsLoadSeq) return false;
    cachedScopePreview = preview;
  }
  return true;
}

async function selectWorkspace(workspaceId: string): Promise<void> {
  selectedWorkspaceId = workspaceId;
  activeTab = 'overview';
  commitLimit = 40;
  cachedSnapshots = [];
  cachedChecks = [];
  cachedGitOverview = null;
  cachedScopePreview = null;
  cachedTasks = [];
  cachedDecisions = [];
  cachedRuns = [];
  diffUserCustomized = false;
  scopeFormDirty = false;
  deferredTabRender = false;
  taskStatusFilter = 'all';
  taskSearchQuery = '';
  memoryFilters = { decisionStatus: 'all', decisionQuery: '', runFilter: 'all', runQuery: '' };
  diffState = { beforeId: null, afterId: null, compareLive: true, result: null };
  renderAll();
  await runAction(async () => {
    const ok = await loadWorkspaceDetails(workspaceId, { includeGit: true, includeDiff: false });
    if (ok) renderAll();
  });
}

async function refreshCurrentWorkspace(): Promise<void> {
  if (!selectedWorkspaceId) {
    await runAction(async () => {
      const results = await api.reconcileAll();
      await refreshAppState();
      const failed = results.filter((r) => r.state !== 'readable');
      if (failed.length > 0) {
        showBanner('warn', `已刷新全部项目，其中 ${failed.length} 个读取异常，请查看项目详情。`);
      } else {
        showBanner('ok', '已刷新全部项目。');
      }
    });
    return;
  }
  const id = selectedWorkspaceId;
  await runAction(async () => {
    const res = await api.reconcileNow(id);
    await refreshAndReloadDetails(id, { includeGit: true, includeDiff: activeTab === 'diff' });
    if (res.state !== 'readable') {
      if (res.reason === 'workspace_paused') {
        showBanner('warn', '当前项目处于暂停监听状态，未执行刷新。请先点击「恢复监听」。');
      } else {
        showBanner('error', `刷新读取失败：${res.reason ?? 'unknown'}`);
      }
    } else if (res.decisionsFlaggedForRevisit > 0) {
      showBanner('warn', `刷新完成：${res.decisionsFlaggedForRevisit} 条工程决策的关联文件已变动，建议重审。`);
    } else if (res.snapshotAdded) {
      showBanner('ok', '检测到变更并生成新快照。');
    } else {
      showBanner('ok', '刷新完成，跟踪文件与当前快照一致。');
    }
  });
}

async function refreshAppState(): Promise<void> {
  appState = await api.getState();
  renderAll();
}

async function refreshAndReloadDetails(
  workspaceId: string,
  options: { includeGit?: boolean; includeDiff?: boolean } = {},
): Promise<void> {
  appState = await api.getState();
  if (selectedWorkspaceId === workspaceId) {
    const ok = await loadWorkspaceDetails(workspaceId, options);
    if (!ok) return;
  }
  renderAll();
}

function wireEvents(): void {
  wireDialogCloseButtons();

  document.getElementById('btnBrandHome')?.addEventListener('click', () => {
    selectedWorkspaceId = null;
    renderAll();
  });
  document.getElementById('btnNavDashboard')?.addEventListener('click', () => {
    selectedWorkspaceId = null;
    renderAll();
  });
  document.getElementById('btnGlobalSearch')?.addEventListener('click', () => openGlobalSearchFlow());
  document.getElementById('btnAddProject')?.addEventListener('click', () => void addProjectFlow());
  document.getElementById('btnOpenSettings')?.addEventListener('click', () => {
    if (!appState) return;
    void openSettingsModal(appState.runtime, {
      loadBackups: () => api.listBackups(),
      onSavePreferences: async (patch) => {
        await api.updatePreferences(patch);
        await refreshAppState();
        showBanner('ok', '工作台偏好设置已保存。');
      },
      onCreateBackup: async () => {
        const res = await api.createBackup();
        await refreshAppState();
        showBanner('ok', `备份已创建并通过完整性校验：${res.manifest.backupFile}`);
      },
      onRestoreManaged: async (fileName) => {
        const res = await api.restoreManagedBackup(fileName);
        if (!res.ok) throw new Error(res.reason ?? '恢复失败');
        selectedWorkspaceId = null;
        await refreshAppState();
        showBanner('ok', `已成功恢复备份：${fileName}`);
      },
      onDeleteBackup: async (fileName) => {
        await api.deleteBackup(fileName);
        await refreshAppState();
        showBanner('ok', `已删除备份：${fileName}`);
      },
      onOpenBackupDir: async () => {
        await api.openBackupDir();
      },
      onPickRestore: async () => {
        const res = await api.pickAndRestoreBackup();
        if (res.canceled) return;
        if (!res.ok) throw new Error(res.reason ?? '恢复失败');
        selectedWorkspaceId = null;
        await refreshAppState();
        showBanner('ok', '已成功从外部备份恢复数据库。');
      },
      onRestartWorker: async () => {
        appState = await api.restartWorker();
        renderAll();
        showBanner('ok', '工作进程已重启。');
      },
      onError: (msg) => showBanner('error', msg),
    });
  });

  const searchInput = document.getElementById('sidebarSearch') as HTMLInputElement;
  searchInput.addEventListener('input', () => {
    sidebarSearchQuery = searchInput.value;
    renderSidebar();
  });

  // Accessible tab click & arrow-key navigation
  const tablist = document.getElementById('projectTablist')!;
  const tabButtons = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const activateTab = async (tabBtn: HTMLButtonElement) => {
    const prevTab = activeTab;
    activeTab = tabBtn.dataset.tab as ProjectTabKey;
    tabBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (prevTab !== activeTab) scopeFormDirty = false;
    if (activeTab === 'overview' && selectedWorkspaceId && !cachedGitOverview) {
      const wsId = selectedWorkspaceId;
      await runAction(async () => {
        const git = await api.getRepoGitOverview(wsId, commitLimit);
        if (selectedWorkspaceId === wsId) cachedGitOverview = git;
      });
    } else if (activeTab === 'scope' && selectedWorkspaceId && !cachedScopePreview) {
      await runAction(async () => {
        cachedScopePreview = await api.previewProjectScope(selectedWorkspaceId!);
      });
    } else if (activeTab === 'diff' && selectedWorkspaceId && cachedSnapshots.length > 0 && !diffState.result) {
      const wsId = selectedWorkspaceId;
      await runAction(async () => {
        const result = await api.diffSnapshots({
          workspaceId: wsId,
          beforeSnapshotId: diffState.beforeId,
          afterSnapshotId: diffState.afterId,
          compareLive: diffState.compareLive,
        });
        if (selectedWorkspaceId === wsId) {
          diffState = { ...diffState, result };
        }
      });
    }
    const summary = getSelectedSummary();
    if (summary) {
      deferredTabRender = false;
      renderActiveProjectTab(summary);
    }
  };

  for (const btn of tabButtons) {
    btn.addEventListener('click', () => void activateTab(btn));
  }
  tablist.addEventListener('keydown', (e) => {
    const curIdx = tabButtons.findIndex((b) => b === document.activeElement);
    if (curIdx < 0) return;
    let nextIdx = curIdx;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabButtons.length;
    else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabButtons.length) % tabButtons.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabButtons.length - 1;
    else return;
    e.preventDefault();
    tabButtons[nextIdx].focus();
    void activateTab(tabButtons[nextIdx]);
  });

  // Global keyboard shortcuts: Ctrl+K global search, Ctrl+R refresh, Ctrl+0 dashboard, Ctrl+1..5 tabs, Esc clear filter
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openGlobalSearchFlow();
    } else if (mod && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      void refreshCurrentWorkspace();
    } else if (mod && e.key === '0') {
      e.preventDefault();
      selectedWorkspaceId = null;
      renderAll();
    } else if (mod && ['1', '2', '3', '4', '5'].includes(e.key) && selectedWorkspaceId) {
      const idx = Number(e.key) - 1;
      const targetBtn = tabButtons[idx];
      if (targetBtn) {
        e.preventDefault();
        void activateTab(targetBtn);
      }
    } else if (e.key === 'Escape' && document.activeElement === searchInput && searchInput.value) {
      searchInput.value = '';
      sidebarSearchQuery = '';
      renderSidebar();
    }
  });

  api.onNavigate((payload) => {
    if (!payload.workspaceId) {
      selectedWorkspaceId = null;
      renderAll();
      return;
    }
    void navigateToTarget({
      workspaceId: payload.workspaceId,
      targetTab: payload.targetTab ?? 'overview',
      itemId: payload.itemId,
    });
  });

  api.onStateUpdated((nextState) => {
    const prevSelectedSnapId = selectedWorkspaceId
      ? appState?.workspaces.find((w) => w.workspace.workspaceId === selectedWorkspaceId)?.latestSnapshot?.id ?? null
      : null;
    appState = nextState;
    if (selectedWorkspaceId) {
      const wsId = selectedWorkspaceId;
      const nextSummary = nextState.workspaces.find((w) => w.workspace.workspaceId === wsId);
      if (!nextSummary) {
        selectedWorkspaceId = null;
        renderAll();
        return;
      }
      const snapshotChanged = (nextSummary.latestSnapshot?.id ?? null) !== prevSelectedSnapId;
      void loadWorkspaceDetails(wsId, {
        includeGit: snapshotChanged || activeTab === 'overview',
        includeDiff: activeTab === 'diff',
      })
        .then((ok) => {
          if (!ok) return;
          renderAll({ preserveActiveForm: true });
          if (deferredTabRender && snapshotChanged) {
            showBanner('warn', '后台检测到项目更新，已保护你当前正在编辑的表单内容；保存或切换标签页后自动刷新视图。');
          }
        })
        .catch((err) => {
          showBanner('error', err instanceof Error ? err.message : String(err));
        });
      return;
    }
    renderAll();
  });
}

async function bootstrap(): Promise<void> {
  wireEvents();
  await runAction(async () => {
    await refreshAppState();
  });
}

void bootstrap();
