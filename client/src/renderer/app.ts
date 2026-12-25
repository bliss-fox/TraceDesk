(() => {
  type MatcherKey = 'command' | 'command+step';
  type DecisionKind = 'accept' | 'reverify' | 'reject';

  interface Run {
    id: string;
    loaded: string;
    rule: string;
    input: string;
    clock: string;
    command: string;
    issued: number;
    kind: string;
    step: number | null;
    complete: boolean;
  }
  interface Finding {
    timing: 'supported' | 'violation' | 'conflict' | 'unverified';
    comparison: 'aligned' | 'recompute' | 'unverified';
    holds: string[];
    fails: string[];
    gaps: string[];
    missing: string[];
    collisions: string[];
    historicalConflict: boolean;
    localViolations: string[];
    historicalFailures: string[];
    deltas: { id: string; steps: number }[];
    action: string;
  }
  interface WorktreeIdentity {
    isGitRepo: boolean;
    gitAvailable: boolean;
    worktreeRoot: string | null;
    gitDir: string | null;
    head: string | null;
    branch: string | null;
    detached: boolean;
    dirty: boolean;
    stagedCount: number;
    unstagedCount: number;
    untrackedCount: number;
    conflictedCount: number;
    statusDigest: string;
    error: string | null;
  }
  interface ReviewSnapshot {
    id: number;
    workspaceId: string;
    authGeneration: number;
    fingerprint: string;
    target: string;
    via: string;
    evaluatorVersion: string;
    createdAt: string;
    worktree: WorktreeIdentity;
    frame: { target: string; runs: Run[]; key: MatcherKey };
    result: Finding;
    sanitizedOnly?: boolean;
  }
  interface CollectionCheck {
    id: number;
    workspaceId: string;
    authGeneration: number;
    via: string;
    state: 'readable' | 'unknown';
    reason: string | null;
    checkedAt: string;
    lastReviewId: number | null;
  }
  interface DecisionDraft {
    workspaceId: string;
    reviewId: number;
    fingerprint: string;
    authGeneration: number;
    worktreeHead: string | null;
    worktreeBranch: string | null;
    worktreeStatusDigest: string | null;
    decisionVersion: number;
    kind: DecisionKind;
    owner: string;
    scopeNote: string;
    rationale: string;
    expiresAt: string | null;
    updatedAt: string;
    staleReason: string | null;
  }
  interface DecisionRecord {
    id: number;
    workspaceId: string;
    reviewId: number;
    fingerprint: string;
    authGeneration: number;
    worktreeHead: string | null;
    worktreeBranch: string | null;
    decisionVersion: number;
    kind: DecisionKind;
    owner: string;
    scopeNote: string;
    rationale: string;
    expiresAt: string | null;
    opposedRefs: string[];
    createdAt: string;
    status: 'committed' | 'superseded';
    supersededBy: number | null;
  }
  interface SnapshotDiff {
    beforeId: number | null;
    afterId: number;
    artifactChanged: boolean;
    beforeTarget: string | null;
    afterTarget: string;
    matcherKeyChanged: boolean;
    beforeKey: MatcherKey | null;
    afterKey: MatcherKey;
    worktreeChanged: boolean;
    beforeBranch: string | null;
    afterBranch: string | null;
    beforeHead: string | null;
    afterHead: string | null;
    timingChanged: boolean;
    beforeTiming: string | null;
    afterTiming: string;
    comparisonChanged: boolean;
    beforeComparison: string | null;
    afterComparison: string;
    addedRuns: string[];
    removedRuns: string[];
    newMissing: string[];
    resolvedMissing: string[];
    newFailures: string[];
    newCollisions: string[];
    newGaps: string[];
    historicalConflictAppeared: boolean;
    historicalConflictPersisted: boolean;
    summaryLines: string[];
  }
  interface EvidenceFileView {
    workspaceId: string;
    relativePath: string;
    readable: boolean;
    sha256: string | null;
    sizeBytes: number | null;
    contentPreview: string | null;
    truncated: boolean;
    reason: string | null;
  }
  interface BackupManifest {
    createdAt: string;
    verifiedAt: string;
    dbSha256: string;
    workspaceCount: number;
    reviewCount: number;
    decisionCount: number;
    historicalDisputeCount: number;
    integrityCheck: string;
  }
  interface ManagedBackupItem {
    backupFile: string;
    manifest: BackupManifest;
    valid: boolean;
    reason: string | null;
  }
  interface WorkspaceSummary {
    workspace: {
      workspaceId: string;
      workspaceKind: 'synthetic_p1' | 'project_p2';
      sourceClass: 'real_project' | 'synthetic_sample';
      projectProfile: 'genesis' | 'replaydelta' | 'tracedesk' | 'generic' | null;
      projectScope: Record<string, unknown> | null;
      label: string;
      rootPath: string;
      authGeneration: number;
      paused: boolean;
      revoked: boolean;
      reauthRequired: boolean;
      retainSanitized: boolean;
      lastSignalAt: string | null;
      lastSuccessCheckAt: string | null;
      lastReviewAt: string | null;
      lastCheckState: string;
      lastCheckReason: string | null;
      lastWorktree: WorktreeIdentity | null;
    };
    latestReview: ReviewSnapshot | null;
    latestProjectSnapshot: Record<string, unknown> | null;
    latestWorktreeSnapshot?: Record<string, unknown> | null;
    latestCheck: CollectionCheck | null;
    reviewCount: number;
    projectSnapshotCount: number;
    projectConfirmationCount: number;
    invalidatedConfirmationCount: number;
    checkCount: number;
    decisionCount: number;
    needsReview: boolean;
    pendingReason: string | null;
    draft: DecisionDraft | null;
    latestDecision: DecisionRecord | null;
    decisionNeedsReevaluation: boolean;
  }
  interface AppStatePayload {
    runtime: {
      appVersion: string;
      electronVersion: string | null;
      nodeVersion: string;
      chromeVersion: string | null;
      sqliteVersion: string | null;
      journalMode: string | null;
      evaluatorVersion: string;
      schemaVersion: number;
      mainPid: number;
      workerPid: number | null;
      workerState: 'starting' | 'ready' | 'restarting' | 'degraded';
      workerRestartCount: number;
      workerLastError: string | null;
      windowOpen: boolean;
      backup: {
        verified: boolean;
        lastVerifiedAt: string | null;
        lastBackupPath: string | null;
        lastBackupSha256: string | null;
        verificationError?: string | null;
      };
    };
    workspaces: WorkspaceSummary[];
  }
  interface UnsavedFormBuffer {
    kind: DecisionKind;
    owner: string;
    scopeNote: string;
    rationale: string;
    expiresAt: string;
  }

  interface TraceDeskApi {
    getState(): Promise<AppStatePayload>;
    chooseWorkspace(): Promise<{ canceled: boolean; workspace?: { workspaceId: string } }>;
    pickProjectDirectory(): Promise<{ canceled: true } | { canceled: false; previewToken: string; preview: Record<string, unknown> }>;
    previewExistingProjectScope(workspaceId: string): Promise<Record<string, unknown>>;
    authorizeProjectWorkspace(payload: Record<string, unknown>): Promise<{ workspace: { workspaceId: string } }>;
    updateProjectScope(payload: Record<string, unknown>): Promise<{ workspace: { workspaceId: string } }>;
    listProjectSnapshots(workspaceId: string): Promise<Record<string, unknown>[]>;
    diffProjectSnapshots(workspaceId: string, beforeId: number | null, afterId: number): Promise<Record<string, unknown> | null>;
    getProjectEvidence(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    listProjectConfirmations(workspaceId: string): Promise<Record<string, unknown>[]>;
    saveProjectConfirmation(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    revokeProjectConfirmation(workspaceId: string, confirmationId: number): Promise<Record<string, unknown>>;
    reauthorizeWorkspace(workspaceId: string): Promise<{ canceled: boolean; workspace?: { workspaceId: string } }>;
    createSyntheticWorkspace(): Promise<{ workspace: { workspaceId: string } }>;
    reconcileNow(workspaceId: string): Promise<unknown>;
    setPaused(workspaceId: string, paused: boolean): Promise<unknown>;
    revokeWorkspace(workspaceId: string, retainSanitized: boolean): Promise<unknown>;
    listReviews(workspaceId: string): Promise<ReviewSnapshot[]>;
    diffReviews(workspaceId: string, beforeId: number | null, afterId: number): Promise<SnapshotDiff | null>;
    listChecks(workspaceId: string): Promise<CollectionCheck[]>;
    listDecisions(workspaceId: string): Promise<DecisionRecord[]>;
    getEvidenceFile(workspaceId: string, relativePath: string): Promise<EvidenceFileView>;
    saveDecisionDraft(payload: Record<string, unknown>): Promise<DecisionDraft>;
    commitDecision(payload: Record<string, unknown>): Promise<{
      ok: boolean;
      code?: string;
      message?: string;
      diff?: SnapshotDiff | null;
      decision?: DecisionRecord;
    }>;
    exportHandoffRequest(workspaceId: string, reviewId: number): Promise<{ markdown: string }>;
    createBackup(): Promise<{ backupPath: string; manifest: BackupManifest }>;
    listBackups(): Promise<ManagedBackupItem[]>;
    verifyBackup(backupFileName: string): Promise<{ ok: boolean; reason?: string; manifest?: BackupManifest }>;
    restoreBackup(backupFileName: string): Promise<{ ok: boolean; reason?: string; manifest?: BackupManifest }>;
    restoreBackupFromDialog(): Promise<{ canceled: boolean; ok?: boolean; reason?: string }>;
    restartWorker(): Promise<AppStatePayload>;
    previewWorktreeRegistry(workspaceId: string): Promise<Record<string, unknown>>;
    getWorktreeConfig(workspaceId: string): Promise<Record<string, unknown>>;
    saveWorktreeConfig(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    authorizeRegistryWorktree(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    pickSiblingWorktree(payload: Record<string, unknown>): Promise<{ canceled: boolean; warning?: string | null }>;
    revokeAuthorizedWorktree(workspaceId: string, worktreeKey: string): Promise<Record<string, unknown>>;
    reauthorizeSiblingWorktree(workspaceId: string, worktreeKey: string): Promise<{ canceled: boolean }>;
    listWorktreeSnapshots(workspaceId: string): Promise<Record<string, unknown>[]>;
    reconcileWorktrees(workspaceId: string): Promise<Record<string, unknown> | null>;
    compareCommits(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    reverseLookupDeliveryFile(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    pickAndReverseLookupDeliveryFile(workspaceId: string, worktreeKey: string): Promise<{ canceled: boolean; result?: Record<string, unknown> }>;
    createTask(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    handoffTaskWriter(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    saveTaskBinding(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    undoTaskBinding(workspaceId: string, bindingId: number): Promise<Record<string, unknown>>;
    freezeCandidate(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    recordDeliveryRun(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
    onStateUpdated(listener: (state: AppStatePayload) => void): () => void;
  }

  const api = (window as unknown as { tracedesk: TraceDeskApi }).tracedesk;
  const wv = (window as unknown as {
    __tdWorktreeView: {
      reset: () => void;
      setData: (cfg: Record<string, unknown> | null, snaps: Record<string, unknown>[]) => void;
      setRegistryPreview: (p: Record<string, unknown> | null) => void;
      setReverseLookup: (r: Record<string, unknown> | null) => void;
      renderWorktreesTab: (summary: WorkspaceSummary, workerDown: boolean, deps: Record<string, unknown>) => void;
    };
  }).__tdWorktreeView;
  const pv = (window as unknown as {
    __tdProjectView: {
      STATUS_LABELS: Record<string, [string, string]>;
      PROFILE_LABELS: Record<string, string>;
      getActiveTab: () => 'overview' | 'worktrees' | 'snapshots' | 'scope' | 'audit';
      setActiveTab: (t: 'overview' | 'worktrees' | 'snapshots' | 'scope' | 'audit') => void;
      resetSelection: () => void;
      setSnapshots: (snaps: Record<string, unknown>[], confs: Record<string, unknown>[]) => { beforeId: number | null; afterId: number | null };
      setDiff: (d: Record<string, unknown> | null) => void;
      setEvidenceDrawer: (ev: Record<string, unknown> | null) => void;
      setScopeEditPreview: (p: Record<string, unknown> | null) => void;
      renderScopePreviewModal: (token: string, preview: Record<string, unknown>, onConfirm: (payload: Record<string, unknown>) => Promise<void>) => void;
      renderProjectOverviewTab: (summary: WorkspaceSummary, workerDown: boolean, deps: Record<string, unknown>) => void;
      renderProjectSnapshotsTab: (summary: WorkspaceSummary, onSelectDiff: (b: number | null, a: number) => Promise<void>) => void;
      renderProjectScopeTab: (summary: WorkspaceSummary, deps: Record<string, unknown>, workerDown?: boolean) => void;
    };
  }).__tdProjectView;

  const VIA_LABELS: Record<string, string> = {
    start: '启动核对',
    watch: '文件通知',
    timer: '定时核对',
    manual: '手动核对',
    'pre-decision': '决定前复查',
  };
  const STATE_LABELS: Record<string, string> = {
    readable: '可读',
    unknown: '当前未知',
    paused: '已暂停',
    revoked: '已撤权',
    reauth_required: '待重新授权（历史只读）',
    idle: '待核对',
  };
  const TIMING_LABELS: Record<string, string> = {
    supported: '有单次依据',
    violation: '发现违规',
    conflict: '同条件冲突',
    unverified: '缺当前证据',
  };
  const COMP_LABELS: Record<string, string> = {
    aligned: '可按命令对齐',
    recompute: '需按命令重算',
    unverified: '缺少可比事件',
  };
  const DECISION_LABELS: Record<DecisionKind, string> = {
    accept: '接受（限定范围）',
    reverify: '要求补验',
    reject: '退回修改',
  };

  let appState: AppStatePayload | null = null;
  let selectedWorkspaceId: string | null = null;
  let selectedReviewId: number | null = null;
  let followLatestReview = true;
  let activeTab: 'review' | 'diff' | 'decision' | 'audit' = 'review';
  let reviewsCache: ReviewSnapshot[] = [];
  let checksCache: CollectionCheck[] = [];
  let decisionsCache: DecisionRecord[] = [];
  let backupsCache: ManagedBackupItem[] = [];
  let currentDiff: SnapshotDiff | null = null;
  let diffBeforeId: number | null = null;
  let diffAfterId: number | null = null;
  let diffPinned = false;
  let evidencePreview: EvidenceFileView | null = null;
  let handoffMarkdown: string | null = null;
  let decisionFeedback: { tone: 'ok' | 'danger' | 'warn'; text: string; diff?: SnapshotDiff | null } | null = null;
  let bannerMessage: { tone: 'ok' | 'warn' | 'error'; text: string } | null = null;
  const unsavedFormByWs = new Map<string, UnsavedFormBuffer>();

  function esc(v: unknown): string {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(iso: string | null | undefined): string {
    if (!iso) return '—';
    return iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  }

  function isWorkerDegraded(): boolean {
    return Boolean(appState && appState.runtime.workerState !== 'ready');
  }

  function reviewTone(r: Finding, unknown = false, conflictedCount = 0): ['green' | 'amber' | 'red', string] {
    if (unknown) return ['amber', '当前状态未知'];
    if (conflictedCount > 0) return ['red', '工作树合并冲突'];
    if (r.collisions.length) return ['red', '同编号异文'];
    if (r.missing.length) return ['red', '历史争议未解'];
    if (r.historicalConflict || r.timing === 'conflict') return ['red', '同条件冲突'];
    if (r.timing === 'violation' || r.localViolations.length) return ['red', '发现时序违规'];
    if (r.comparison === 'recompute') return ['amber', '需重算比较'];
    if (r.timing === 'unverified') return ['amber', '当前产物未验'];
    return ['green', '时序有依据'];
  }

  function showBanner(tone: 'ok' | 'warn' | 'error', text: string): void {
    bannerMessage = { tone, text };
    renderGlobalBanner();
  }

  async function runAction(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      showBanner('error', `操作失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function renderGlobalBanner(): void {
    const el = document.getElementById('globalBanner')!;
    const rt = appState?.runtime;
    if (rt && rt.workerState !== 'ready') {
      el.className = 'banner error';
      el.innerHTML = '';
      const msg = document.createElement('div');
      msg.textContent =
        rt.workerLastError || `独立工作进程状态：${rt.workerState}（当前状态未知，下方仅展示上次已提交记录）`;
      el.appendChild(msg);

      const actions = document.createElement('div');
      actions.className = 'recovery-actions';

      const btnRestart = document.createElement('button');
      btnRestart.type = 'button';
      btnRestart.className = 'btn quiet';
      btnRestart.textContent = '手动重启工作进程';
      btnRestart.addEventListener('click', () => {
        void runAction(async () => {
          appState = await api.restartWorker();
          showBanner('ok', '已触发工作进程重启。');
          await refreshAppState();
        });
      });
      actions.appendChild(btnRestart);

      const btnDialogRestore = document.createElement('button');
      btnDialogRestore.type = 'button';
      btnDialogRestore.className = 'btn primary';
      btnDialogRestore.textContent = '选择已验证备份文件恢复…';
      btnDialogRestore.addEventListener('click', () => {
        void runAction(async () => {
          const res = await api.restoreBackupFromDialog();
          if (res.canceled) return;
          if (res.ok) {
            showBanner('ok', '已从所选已验证备份恢复数据库。');
          } else {
            showBanner('error', `备份恢复失败：${res.reason}`);
          }
          await refreshAppState();
        });
      });
      actions.appendChild(btnDialogRestore);

      const latestValid = backupsCache.find((b) => b.valid);
      if (latestValid) {
        const btnQuickRestore = document.createElement('button');
        btnQuickRestore.type = 'button';
        btnQuickRestore.className = 'btn warn-outline';
        btnQuickRestore.textContent = `一键恢复最近有效备份 (${latestValid.backupFile})`;
        btnQuickRestore.addEventListener('click', () => {
          void runAction(async () => {
            const res = await api.restoreBackup(latestValid.backupFile);
            if (res.ok) {
              showBanner('ok', `已从 ${latestValid.backupFile} 恢复并重建状态。`);
            } else {
              showBanner('error', `恢复失败：${res.reason}`);
            }
            await refreshAppState();
          });
        });
        actions.appendChild(btnQuickRestore);
      }

      el.appendChild(actions);
      return;
    }
    if (!bannerMessage) {
      el.className = 'banner hidden';
      el.textContent = '';
      return;
    }
    el.className = `banner ${bannerMessage.tone}`;
    el.textContent = bannerMessage.text;
  }

  function getSelectedSummary(): WorkspaceSummary | null {
    if (!appState || !selectedWorkspaceId) return null;
    return appState.workspaces.find((w) => w.workspace.workspaceId === selectedWorkspaceId) ?? null;
  }

  async function refreshBackupsList(): Promise<void> {
    if (
      !appState ||
      (appState.runtime.workerState !== 'ready' &&
        !(appState.runtime.workerState === 'degraded' && appState.runtime.workerPid !== null))
    ) {
      return;
    }
    try {
      backupsCache = await api.listBackups();
    } catch {
      // keep previous list if worker is transiently unavailable
    }
  }

  async function loadWorkspaceDetails(wsId: string): Promise<void> {
    if (!appState) return;
    await refreshBackupsList();
    renderGlobalBanner();

    if (appState.runtime.workerState !== 'ready') {
      // Preserve last committed snapshot from cached AppState instead of hiding it (fixes STOP-SHIP-4).
      const summary = getSelectedSummary();
      if (summary?.workspace.workspaceKind === 'project_p2') {
        if (summary.latestProjectSnapshot) {
          pv.setSnapshots([summary.latestProjectSnapshot], []);
        }
      } else if (summary?.latestReview && reviewsCache.length === 0) {
        reviewsCache = [summary.latestReview];
        selectedReviewId = summary.latestReview.id;
      }
      renderMainTabs();
      return;
    }

    const summary = getSelectedSummary();
    if (summary?.workspace.workspaceKind === 'project_p2') {
      try {
        const [snaps, confs, checks, wtSnaps, wtCfg] = await Promise.all([
          api.listProjectSnapshots(wsId),
          api.listProjectConfirmations(wsId),
          api.listChecks(wsId),
          api.listWorktreeSnapshots(wsId).catch(() => []),
          summary.workspace.revoked ? Promise.resolve(null) : api.getWorktreeConfig(wsId).catch(() => null),
        ]);
        if (selectedWorkspaceId !== wsId) return;
        checksCache = checks;
        wv.setData(wtCfg, wtSnaps);
        const { beforeId, afterId } = pv.setSnapshots(snaps, confs);
        if (afterId !== null) {
          const d = await api.diffProjectSnapshots(wsId, beforeId, afterId);
          if (selectedWorkspaceId !== wsId) return;
          pv.setDiff(d);
        } else {
          pv.setDiff(null);
        }
        renderMainTabs();
      } catch (err) {
        showBanner('error', `加载项目概况失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    try {
      const [reviews, checks, decisions] = await Promise.all([
        api.listReviews(wsId),
        api.listChecks(wsId),
        api.listDecisions(wsId),
      ]);
      if (selectedWorkspaceId !== wsId) return;
      reviewsCache = reviews;
      checksCache = checks;
      decisionsCache = decisions;

      if (!reviewsCache.length) {
        selectedReviewId = null;
        diffBeforeId = null;
        diffAfterId = null;
        currentDiff = null;
      } else {
        const latestId = reviewsCache[reviewsCache.length - 1].id;
        // Auto-follow newest snapshot unless user explicitly pinned an older snapshot (fixes HIGH-3).
        if (followLatestReview || !selectedReviewId || !reviewsCache.some((r) => r.id === selectedReviewId)) {
          selectedReviewId = latestId;
          followLatestReview = true;
        }
        if (!diffPinned || !diffAfterId || !reviewsCache.some((r) => r.id === diffAfterId)) {
          diffAfterId = latestId;
          diffBeforeId = reviewsCache.length >= 2 ? reviewsCache[reviewsCache.length - 2].id : null;
        } else if (diffBeforeId !== null && !reviewsCache.some((r) => r.id === diffBeforeId)) {
          diffBeforeId = null;
        }
        const nextDiff = await api.diffReviews(wsId, diffBeforeId, diffAfterId);
        if (selectedWorkspaceId !== wsId) return;
        currentDiff = nextDiff;
      }
      renderMainTabs();
    } catch (err) {
      showBanner('error', `加载工作区明细失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function renderTopBar(): void {
    const badge = document.getElementById('workerBadge')!;
    const rt = appState?.runtime;
    if (!rt) return;
    if (rt.workerState === 'ready') {
      badge.className = 'pill green';
      badge.textContent = `工作进程就绪 · PID ${rt.workerPid ?? '-'} · SQLite ${rt.sqliteVersion ?? '-'}`;
    } else if (rt.workerState === 'restarting' || rt.workerState === 'starting') {
      badge.className = 'pill amber';
      badge.textContent = `工作进程${rt.workerState === 'starting' ? '启动中' : '重启恢复中'} (次:${rt.workerRestartCount})`;
    } else {
      badge.className = 'pill red';
      badge.textContent = '工作进程降级停止';
    }
  }

  function renderSidebar(): void {
    if (!appState) return;
    const workerDown = isWorkerDegraded();
    const pendingCount = appState.workspaces.filter((w) => !w.workspace.revoked && (workerDown || w.needsReview)).length;
    const counter = document.getElementById('pendingCounter')!;
    counter.className = workerDown ? 'pill red' : pendingCount > 0 ? 'pill amber' : 'pill green';
    counter.textContent = workerDown ? `当前未知 (${pendingCount})` : `待关注 ${pendingCount}`;

    const realProjects = appState.workspaces.filter(
      (w) => w.workspace.workspaceKind === 'project_p2' && w.workspace.sourceClass === 'real_project',
    );
    const syntheticItems = appState.workspaces.filter(
      (w) => w.workspace.workspaceKind === 'synthetic_p1' || w.workspace.sourceClass === 'synthetic_sample',
    );
    const countsEl = document.getElementById('sourceClassCounts')!;
    countsEl.textContent = `只读项目 ${realProjects.length} · 合成示例/对照 ${syntheticItems.length}（分开计数）`;

    const renderWsButton = (s: WorkspaceSummary): string => {
      const ws = s.workspace;
      const active = ws.workspaceId === selectedWorkspaceId ? 'active' : '';
      let pillClass = 'green';
      let pillLabel = '正常';
      if (ws.revoked) {
        pillClass = 'gray';
        pillLabel = ws.retainSanitized ? '已撤权·留摘要' : '已撤权';
      } else if (workerDown) {
        pillClass = 'amber';
        pillLabel = '当前未知（降级）';
      } else if (ws.reauthRequired) {
        pillClass = 'amber';
        pillLabel = '待重新授权';
      } else if (ws.paused) {
        pillClass = 'gray';
        pillLabel = '已暂停';
      } else if (ws.lastCheckState === 'unknown') {
        pillClass = 'amber';
        pillLabel = '当前未知';
      } else if (ws.workspaceKind === 'project_p2' && s.latestProjectSnapshot) {
        const ov = (s.latestProjectSnapshot as { overview: { hasBlockingConflict: boolean; stage: { status: string } } }).overview;
        if (ov.hasBlockingConflict) {
          pillClass = 'red';
          pillLabel = '来源冲突';
        } else {
          const [lbl, tone] = pv.STATUS_LABELS[ov.stage.status] ?? [ov.stage.status, 'gray'];
          pillClass = tone;
          pillLabel = lbl;
        }
      } else if (s.latestReview) {
        const [t, l] = reviewTone(
          s.latestReview.result,
          false,
          s.latestReview.worktree.conflictedCount,
        );
        pillClass = t;
        pillLabel = l;
      }
      const kindTag =
        ws.workspaceKind === 'project_p2'
          ? `${pv.PROFILE_LABELS[ws.projectProfile ?? 'generic'] ?? '项目'}${ws.sourceClass === 'synthetic_sample' ? ' · 合成对照' : ''}`
          : 'P0/P1 合成示例';
      const branchInfo = ws.lastWorktree?.isGitRepo
        ? `Git: ${ws.lastWorktree.detached ? 'DETACHED' : ws.lastWorktree.branch ?? '-'}@${ws.lastWorktree.head?.slice(0, 7) ?? '-'}${ws.lastWorktree.conflictedCount ? '!' : ws.lastWorktree.dirty ? '*' : ''}`
        : '文件快照';
      const snapCnt = ws.workspaceKind === 'project_p2' ? s.projectSnapshotCount : s.reviewCount;
      return `<button type="button" class="ws-item ${active}" data-ws="${esc(ws.workspaceId)}">
        <div class="ws-title"><span>${esc(ws.label)}</span><span class="pill ${pillClass}">${esc(pillLabel)}</span></div>
        <div class="ws-sub">${esc(kindTag)} · ${esc(branchInfo)} · 代次 #${ws.authGeneration} · 快照 ${snapCnt}</div>
      </button>`;
    };

    const listEl = document.getElementById('workspaceList')!;
    if (!appState.workspaces.length) {
      listEl.innerHTML = '<p class="muted small">暂无授权项目或合成示例。</p>';
    } else {
      const parts: string[] = [];
      if (realProjects.length) {
        parts.push(`<div class="ws-group-title">只读项目 (${realProjects.length})</div>`);
        parts.push(...realProjects.map(renderWsButton));
      }
      if (syntheticItems.length) {
        parts.push(`<div class="ws-group-title">合成示例与对照 (${syntheticItems.length})</div>`);
        parts.push(...syntheticItems.map(renderWsButton));
      }
      listEl.innerHTML = parts.join('');
    }

    listEl.querySelectorAll<HTMLButtonElement>('[data-ws]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedWorkspaceId = btn.dataset.ws || null;
        selectedReviewId = null;
        followLatestReview = true;
        diffBeforeId = null;
        diffAfterId = null;
        diffPinned = false;
        evidencePreview = null;
        handoffMarkdown = null;
        decisionFeedback = null;
        pv.resetSelection();
        wv.reset();
        renderAll();
        if (selectedWorkspaceId) void loadWorkspaceDetails(selectedWorkspaceId);
      });
    });

    const summary = getSelectedSummary();
    const scopePanel = document.getElementById('scopePanel')!;
    if (!summary) {
      scopePanel.classList.add('hidden');
      return;
    }
    scopePanel.classList.remove('hidden');
    const ws = summary.workspace;
    document.getElementById('authGenBadge')!.textContent = `代次 #${ws.authGeneration}`;

    const effectiveReadState = workerDown
      ? '当前未知（工作进程未就绪）'
      : `${STATE_LABELS[ws.lastCheckState] ?? ws.lastCheckState}${ws.lastCheckReason ? ' · ' + ws.lastCheckReason : ''}`;

    document.getElementById('timestampsBox')!.innerHTML = `
      <div class="kv"><span>最近变更信号</span><span class="mono">${esc(fmtTime(ws.lastSignalAt))}</span></div>
      <div class="kv"><span>最近成功核对</span><span class="mono">${esc(fmtTime(ws.lastSuccessCheckAt))}</span></div>
      <div class="kv"><span>最新复核快照</span><span class="mono">${esc(fmtTime(ws.lastReviewAt))}</span></div>
      <div class="kv"><span>当前读取状态</span><span>${esc(effectiveReadState)}</span></div>
    `;

    const disabled = ws.revoked || workerDown;
    const btnReauth = document.getElementById('btnReauthorize') as HTMLButtonElement;
    btnReauth.classList.toggle('hidden', !ws.reauthRequired || ws.revoked);
    btnReauth.disabled = disabled;
    (document.getElementById('btnReconcile') as HTMLButtonElement).disabled =
      disabled || ws.paused || ws.reauthRequired;
    const btnPause = document.getElementById('btnTogglePause') as HTMLButtonElement;
    btnPause.disabled = disabled || ws.reauthRequired;
    btnPause.textContent = ws.paused ? '恢复核对' : '暂停核对';
    (document.getElementById('btnBackupSide') as HTMLButtonElement).disabled = workerDown;
    (document.getElementById('btnRevokeFull') as HTMLButtonElement).disabled = disabled;
    (document.getElementById('btnRevokeSanitized') as HTMLButtonElement).disabled = disabled;
  }

  function renderReviewTab(summary: WorkspaceSummary): void {
    const el = document.getElementById('tab-review')!;
    const ws = summary.workspace;
    const workerDown = isWorkerDegraded();

    if (ws.revoked && !ws.retainSanitized) {
      el.innerHTML = `<div class="panel"><h2>该工作区已完全撤权</h2>
        <p class="muted">本地证据副本、观察记录和复核历史已按撤权要求清除，监听与定时核对均已停止。</p></div>`;
      return;
    }

    const effectiveReviews =
      reviewsCache.length > 0 ? reviewsCache : summary.latestReview ? [summary.latestReview] : [];

    if (!effectiveReviews.length) {
      el.innerHTML = `<div class="panel">
        <h2>尚无可读复核快照</h2>
        <p class="muted">当前状态：${esc(workerDown ? '当前未知（工作进程未就绪）' : STATE_LABELS[ws.lastCheckState] ?? ws.lastCheckState)}${ws.lastCheckReason ? `（${esc(ws.lastCheckReason)}）` : ''}。</p>
        <p class="muted small">提示：P1 工作区需包含 <code>Genesis/artifact.bin</code>、<code>Genesis/runs.json</code> 与 <code>ReplayDelta/matcher.json</code>。</p>
      </div>`;
      return;
    }

    const latestSnap = effectiveReviews[effectiveReviews.length - 1];
    const current = effectiveReviews.find((r) => r.id === selectedReviewId) ?? latestSnap;
    const isLatest = current.id === latestSnap.id;
    const isUnknown = workerDown || (isLatest && ws.lastCheckState === 'unknown');
    const r = current.result;
    const [tone, badgeText] = reviewTone(r, isUnknown, current.worktree.conflictedCount);

    // Search both historical failures AND historical passes so missing passing runs also link cleanly (fixes LOW-2).
    const findEvidenceSnap = (runId: string): { snapId: number; isFailure: boolean } | null => {
      for (let i = effectiveReviews.length - 1; i >= 0; i--) {
        if (effectiveReviews[i].result.fails.includes(runId)) {
          return { snapId: effectiveReviews[i].id, isFailure: true };
        }
      }
      for (let i = effectiveReviews.length - 1; i >= 0; i--) {
        if (effectiveReviews[i].result.holds.includes(runId)) {
          return { snapId: effectiveReviews[i].id, isFailure: false };
        }
      }
      return null;
    };

    const timelineHtml = [...effectiveReviews]
      .reverse()
      .map((snap) => {
        const [t, lbl] = reviewTone(snap.result, false, snap.worktree.conflictedCount);
        const isCurrent = snap.id === current.id;
        return `<button type="button" class="snap-btn ${isCurrent ? 'active' : ''}" data-snap="${snap.id}">
          <span class="snap-num ${t}">#${snap.id}</span>
          <span>
            <strong>${esc(lbl)}</strong><br>
            <small class="muted">${esc(VIA_LABELS[snap.via] ?? snap.via)} · ${esc(fmtTime(snap.createdAt))}</small>
          </span>
        </button>`;
      })
      .join('');

    const unknownNotice = isUnknown
      ? `<div class="callout danger"><strong>当前状态未知：</strong>${esc(
          workerDown
            ? appState?.runtime.workerLastError ?? '工作进程未就绪'
            : ws.lastCheckReason ?? '读取失败',
        )}。下方仅展示上次已提交快照 #${current.id}，不代表当前目录仍满足结论。</div>`
      : '';

    const viewingOlderNotice = !isLatest
      ? `<div class="callout"><strong>正在回看历史快照 #${current.id}：</strong>当前最新快照为 #${latestSnap.id}。<button type="button" class="link-btn" id="btnBackToLatest">回到最新快照 #${latestSnap.id} →</button></div>`
      : '';

    const revokedNotice = ws.revoked
      ? `<div class="callout"><strong>工作区已撤权（仅保留脱敏争议引用）：</strong>原件与原始运行内容已清除，以下仅用于追溯历史争议与已签署决定。</div>`
      : ws.reauthRequired
        ? `<div class="callout"><strong>从备份恢复的历史资料（只读）：</strong>未自动恢复目录监听与文件读取；请先检查历史快照与决定，确认后在左侧点击「重新授权目录访问…」。</div>`
        : '';

    const runsHtml = current.frame.runs
      .map((row) => {
        const label =
          row.loaded !== current.target
            ? '旧产物'
            : row.kind !== 'actuator.first-use'
              ? '非实际生效(' + row.kind + ')'
              : row.step === 17 && row.complete
                ? '按时'
                : !row.complete
                  ? '截断'
                  : '偏差(步 ' + row.step + ')';
        return `<div class="entry">
          <strong class="mono">${esc(row.id)}</strong>
          <span>${esc(row.kind)} · 步 ${esc(row.step === null ? 'null' : String(row.step))} · 输入 <code>${esc(row.input)}</code> · 规则 <code>${esc(row.rule)}</code></span>
          <span class="muted">${esc(label)}</span>
        </div>`;
      })
      .join('');

    const missingHtml = r.missing
      .map((id) => {
        const found = findEvidenceSnap(id);
        const isHistFail = r.historicalFailures.includes(id) || Boolean(found?.isFailure);
        const desc = isHistFail
          ? '历史反证原件不在本次清单（冲突不可静默解除）'
          : '历史可比通过原件不在本次清单';
        const linkText = found
          ? `${isHistFail ? '回看反证' : '回看记录'} #${found.snapId} ↗`
          : '';
        return `<div class="entry">
          <strong class="mono">${esc(id)}</strong>
          <span>${esc(desc)}</span>
          ${found ? `<button type="button" class="link-btn" data-jump-snap="${found.snapId}">${esc(linkText)}</button>` : '<span class="muted">见历史快照</span>'}
        </div>`;
      })
      .join('');

    const wt = current.worktree;
    const wtBranchLabel = wt.detached ? 'DETACHED' : wt.branch ?? 'unknown';
    const wtDirtyText = wt.conflictedCount
      ? ` · 存在 ${wt.conflictedCount} 处合并冲突 (staged:${wt.stagedCount}, unstaged:${wt.unstagedCount}, untracked:${wt.untrackedCount})`
      : wt.dirty
        ? ` · 未提交改动 (staged:${wt.stagedCount}, unstaged:${wt.unstagedCount}, untracked:${wt.untrackedCount})`
        : ' · 干净';
    const wtLine = wt.isGitRepo
      ? `Git 分支 <code>${esc(wtBranchLabel)}</code> · HEAD <code>${esc(wt.head?.slice(0, 12) ?? 'initial')}</code>${wtDirtyText}`
      : '非 Git 目录（仅文件级核对）';

    const evidenceBoxHtml = evidencePreview
      ? `<div class="panel">
          <div class="line">
            <h3>只读原件核查 · <code>${esc(evidencePreview.relativePath)}</code></h3>
            <span class="pill ${evidencePreview.readable ? 'green' : 'red'}">${evidencePreview.readable ? '可读' : '不可读'}</span>
          </div>
          ${
            evidencePreview.readable
              ? `<p class="muted small">SHA-256: <code>${esc(evidencePreview.sha256)}</code> · ${evidencePreview.sizeBytes} bytes</p>
                 <pre class="code-box">${esc(evidencePreview.contentPreview)}</pre>`
              : `<p class="muted">原因：${esc(evidencePreview.reason)}</p>`
          }
        </div>`
      : '';

    el.innerHTML = `
      ${unknownNotice}${viewingOlderNotice}${revokedNotice}
      <div class="split-review">
        <section class="panel">
          <div class="line">
            <h2>复核快照</h2>
            <span class="muted small">${summary.checkCount} 次核对 · ${effectiveReviews.length} 快照</span>
          </div>
          <div class="timeline">${timelineHtml}</div>
        </section>

        <div>
          <section class="panel summary">
            <div class="line">
              <span class="eyebrow">SNAPSHOT #${current.id} · ${esc(VIA_LABELS[current.via] ?? current.via)} · 代次 #${current.authGeneration}</span>
              <span class="pill ${tone}">${esc(badgeText)}</span>
            </div>
            <h2>${esc(r.action)}</h2>
            <p>${wtLine}</p>
          </section>

          <div class="cols">
            <section class="panel">
              <div class="eyebrow">01 · GENESIS / ${isUnknown ? '历史' : ''}单侧行为</div>
              <strong class="metric-val">${esc(TIMING_LABELS[r.timing] ?? r.timing)}</strong>
              <p class="muted small">通过：${esc(r.holds.join(', ') || '无')} · 违例：${esc(r.fails.join(', ') || '无')} · 异输入违规：${esc(r.localViolations.join(', ') || '无')}</p>
            </section>
            <section class="panel">
              <div class="eyebrow">02 · REPLAYDELTA / ${isUnknown ? '历史' : ''}比较</div>
              <strong class="metric-val">${esc(COMP_LABELS[r.comparison] ?? r.comparison)}</strong>
              <p class="muted small">匹配键：<code>${esc(current.frame.key)}</code> · 步差：${esc(r.deltas.map((d) => `${d.id}/${d.steps}`).join(', ') || '无')}</p>
            </section>
          </div>

          <section class="panel">
            <div class="line">
              <h3>${isUnknown ? '上次可读' : '当时'}快照 #${current.id} · ${current.frame.runs.length} 条记录</h3>
              <span class="muted small">产物 SHA-256 <code>${esc(current.target.slice(0, 16))}…</code></span>
            </div>
            ${runsHtml || '<p class="muted small">当前清单为空或已脱敏清理。</p>'}
            ${missingHtml}
            ${r.collisions.length ? `<div class="callout danger mt-md">同编号异文已隔离：<code>${esc(r.collisions.join(', '))}</code></div>` : ''}
            ${r.gaps.length ? `<p class="muted small mt-sm">观察缺口：<code>${esc(r.gaps.join(', '))}</code></p>` : ''}
            <div class="btn-row">
              <button type="button" class="btn quiet" data-inspect="Genesis/runs.json" ${ws.revoked || ws.reauthRequired || workerDown ? 'disabled' : ''}>查原件 runs.json</button>
              <button type="button" class="btn quiet" data-inspect="ReplayDelta/matcher.json" ${ws.revoked || ws.reauthRequired || workerDown ? 'disabled' : ''}>查原件 matcher.json</button>
              <button type="button" class="btn quiet" data-inspect="Genesis/artifact.bin" ${ws.revoked || ws.reauthRequired || workerDown ? 'disabled' : ''}>查产物摘要 artifact.bin</button>
              <button type="button" class="btn quiet" id="btnPreviewHandoff" ${workerDown ? 'disabled' : ''}>预览脱敏补验请求</button>
            </div>
          </section>

          ${evidenceBoxHtml}
          ${handoffMarkdown ? `<section class="panel"><h3>脱敏补验请求预览（无本机路径/无命令）</h3><pre class="code-box">${esc(handoffMarkdown)}</pre></section>` : ''}
        </div>
      </div>
    `;

    el.querySelectorAll<HTMLButtonElement>('[data-snap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = Number(btn.dataset.snap);
        selectedReviewId = chosen;
        followLatestReview = chosen === latestSnap.id;
        handoffMarkdown = null;
        renderReviewTab(summary);
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-jump-snap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = Number(btn.dataset.jumpSnap);
        selectedReviewId = chosen;
        followLatestReview = chosen === latestSnap.id;
        renderReviewTab(summary);
      });
    });
    el.querySelector('#btnBackToLatest')?.addEventListener('click', () => {
      selectedReviewId = latestSnap.id;
      followLatestReview = true;
      renderReviewTab(summary);
    });
    el.querySelectorAll<HTMLButtonElement>('[data-inspect]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void runAction(async () => {
          evidencePreview = await api.getEvidenceFile(ws.workspaceId, btn.dataset.inspect!);
          renderReviewTab(summary);
        });
      });
    });
    el.querySelector('#btnPreviewHandoff')?.addEventListener('click', () => {
      void runAction(async () => {
        const out = await api.exportHandoffRequest(ws.workspaceId, current.id);
        handoffMarkdown = out.markdown;
        renderReviewTab(summary);
      });
    });
  }

  function renderDiffTab(summary: WorkspaceSummary): void {
    const el = document.getElementById('tab-diff')!;
    if (!reviewsCache.length) {
      el.innerHTML = '<div class="panel"><p class="muted">暂无可比较的快照。</p></div>';
      return;
    }

    const optsBefore =
      `<option value="">（无基线）</option>` +
      reviewsCache
        .map((s) => `<option value="${s.id}" ${diffBeforeId === s.id ? 'selected' : ''}>快照 #${s.id} (${esc(fmtTime(s.createdAt))})</option>`)
        .join('');
    const optsAfter = reviewsCache
      .map((s) => `<option value="${s.id}" ${diffAfterId === s.id ? 'selected' : ''}>快照 #${s.id} (${esc(fmtTime(s.createdAt))})</option>`)
      .join('');

    const d = currentDiff;
    el.innerHTML = `
      <div class="panel">
        <div class="line">
          <h2>快照差异对比</h2>
          <div class="btn-row no-mt">
            <select id="selDiffBefore">${optsBefore}</select>
            <span class="muted">→</span>
            <select id="selDiffAfter">${optsAfter}</select>
          </div>
        </div>
        ${
          d
            ? `<div class="mt-lg">
                <ul>${d.summaryLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
                <table class="table">
                  <thead><tr><th>维度</th><th>变更前 (#${d.beforeId ?? '无'})</th><th>变更后 (#${d.afterId})</th></tr></thead>
                  <tbody>
                    <tr><td>产物 SHA-256</td><td class="mono">${esc(d.beforeTarget?.slice(0, 16) ?? '—')}</td><td class="mono">${esc(d.afterTarget.slice(0, 16))}</td></tr>
                    <tr><td>匹配键</td><td class="mono">${esc(d.beforeKey ?? '—')}</td><td class="mono">${esc(d.afterKey)}</td></tr>
                    <tr><td>Git 分支 / HEAD</td><td class="mono">${esc(d.beforeBranch ?? '—')} @ ${esc(d.beforeHead?.slice(0, 7) ?? '—')}</td><td class="mono">${esc(d.afterBranch ?? '—')} @ ${esc(d.afterHead?.slice(0, 7) ?? '—')}</td></tr>
                    <tr><td>时序结论</td><td>${esc(d.beforeTiming ?? '—')}</td><td>${esc(d.afterTiming)}</td></tr>
                    <tr><td>比较结论</td><td>${esc(d.beforeComparison ?? '—')}</td><td>${esc(d.afterComparison)}</td></tr>
                    <tr><td>新增/移出运行</td><td colspan="2">+ ${esc(d.addedRuns.join(', ') || '无')} / - ${esc(d.removedRuns.join(', ') || '无')}</td></tr>
                    <tr><td>新增缺件/违例/异文</td><td colspan="2">缺件: ${esc(d.newMissing.join(', ') || '无')} · 违例: ${esc(d.newFailures.join(', ') || '无')} · 异文: ${esc(d.newCollisions.join(', ') || '无')}</td></tr>
                  </tbody>
                </table>
              </div>`
            : '<p class="muted">选择两个快照查看差异。</p>'
        }
      </div>
    `;

    const refreshDiff = () => {
      void runAction(async () => {
        const bVal = (document.getElementById('selDiffBefore') as HTMLSelectElement).value;
        const aVal = (document.getElementById('selDiffAfter') as HTMLSelectElement).value;
        diffBeforeId = bVal ? Number(bVal) : null;
        diffAfterId = Number(aVal);
        diffPinned = true;
        currentDiff = await api.diffReviews(summary.workspace.workspaceId, diffBeforeId, diffAfterId);
        renderDiffTab(summary);
      });
    };
    document.getElementById('selDiffBefore')?.addEventListener('change', refreshDiff);
    document.getElementById('selDiffAfter')?.addEventListener('change', refreshDiff);
  }

  function renderDecisionTab(summary: WorkspaceSummary): void {
    const el = document.getElementById('tab-decision')!;
    const ws = summary.workspace;
    const workerDown = isWorkerDegraded();
    const backup = appState!.runtime.backup;
    const latest = summary.latestReview;
    const draft = summary.draft;
    const nextVersion = summary.latestDecision?.decisionVersion ?? 0;

    // Capture currently focused element and live DOM form values BEFORE re-rendering so background updates never wipe user edits (fixes HIGH-4).
    const activeEl = document.activeElement as HTMLElement | null;
    const focusedFieldId = activeEl && el.contains(activeEl) ? activeEl.id : null;
    const existingForm = document.getElementById('decisionForm') as HTMLFormElement | null;
    if (existingForm && existingForm.dataset.wsId === ws.workspaceId) {
      const kEl = document.getElementById('decKind') as HTMLSelectElement | null;
      const oEl = document.getElementById('decOwner') as HTMLInputElement | null;
      const sEl = document.getElementById('decScope') as HTMLInputElement | null;
      const rEl = document.getElementById('decRationale') as HTMLTextAreaElement | null;
      const eEl = document.getElementById('decExpires') as HTMLInputElement | null;
      if (kEl && oEl && sEl && rEl && eEl) {
        const draftKind = draft?.kind ?? 'reverify';
        const draftOwner = draft?.owner ?? '';
        const draftScope = draft?.scopeNote ?? '仅限本次产物摘要与 delay-v1';
        const draftRationale = draft?.rationale ?? '';
        const draftExpires = draft?.expiresAt ?? '';
        const modified =
          kEl.value !== draftKind ||
          oEl.value !== draftOwner ||
          sEl.value !== draftScope ||
          rEl.value !== draftRationale ||
          eEl.value !== draftExpires;
        if (modified || unsavedFormByWs.has(ws.workspaceId)) {
          unsavedFormByWs.set(ws.workspaceId, {
            kind: kEl.value as DecisionKind,
            owner: oEl.value,
            scopeNote: sEl.value,
            rationale: rEl.value,
            expiresAt: eEl.value,
          });
        }
      }
    }

    const buf = unsavedFormByWs.get(ws.workspaceId);
    const valKind: DecisionKind = buf?.kind ?? draft?.kind ?? 'reverify';
    const valOwner = buf?.owner ?? draft?.owner ?? '';
    const valScope = buf?.scopeNote ?? draft?.scopeNote ?? '仅限本次产物摘要与 delay-v1';
    const valRationale = buf?.rationale ?? draft?.rationale ?? '';
    const valExpires = buf?.expiresAt ?? draft?.expiresAt ?? '';

    const boundReviewId = draft?.reviewId ?? latest?.id ?? 0;
    const boundFingerprint = draft?.fingerprint ?? latest?.fingerprint ?? '';
    const boundGen = draft?.authGeneration ?? ws.authGeneration;
    const boundHead = draft ? draft.worktreeHead : ws.lastWorktree?.head ?? null;
    const boundBranch = draft ? draft.worktreeBranch : ws.lastWorktree?.branch ?? null;
    const boundDigest = draft ? draft.worktreeStatusDigest : ws.lastWorktree?.statusDigest ?? null;
    const boundDecVer = draft ? draft.decisionVersion : nextVersion;

    const backupBanner = backup.verified
      ? `<div class="callout ok"><strong>一致性备份已验证：</strong>最近验证 ${esc(fmtTime(backup.lastVerifiedAt))} · SHA-256 <code>${esc(backup.lastBackupSha256?.slice(0, 16))}…</code>。允许在提交前复查通过后写入决定。</div>`
      : `<div class="callout danger"><strong>写入前备份门禁未满足：</strong>${esc(
          backup.verificationError === 'backup_sha256_mismatch'
            ? '检测到最近备份文件摘要不匹配（可能被篡改），请重新创建并校验备份。'
            : '按 P1 要求，必须先完成一次一致性备份并验证恢复，才允许正式写入人工决定。',
        )}<div class="btn-row"><button type="button" id="btnBackupInTab" class="btn primary" ${workerDown ? 'disabled' : ''}>立即创建并验证一致性备份</button></div></div>`;

    const staleNotice = draft?.staleReason
      ? `<div class="callout danger"><strong>草稿基准已过期 (${esc(draft.staleReason)})：</strong>草稿内容已保留。请核对最新快照变化后再决定是否刷新基准。</div>`
      : '';

    const feedbackBox = decisionFeedback
      ? `<div class="callout ${decisionFeedback.tone}">
          <div>${esc(decisionFeedback.text)}</div>
          ${
            decisionFeedback.diff
              ? `<ul class="diff-list">${decisionFeedback.diff.summaryLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
              : ''
          }
        </div>`
      : '';

    const backupRows = backupsCache
      .map(
        (b) => `<tr>
          <td class="mono">${esc(b.backupFile)}</td>
          <td class="mono">${esc(fmtTime(b.manifest.verifiedAt))}</td>
          <td class="mono">${esc(b.manifest.dbSha256.slice(0, 16))}…</td>
          <td>${b.manifest.reviewCount} 快照 / ${b.manifest.decisionCount} 决定 / ${b.manifest.historicalDisputeCount} 争议</td>
          <td><span class="pill ${b.valid ? 'green' : 'red'}">${b.valid ? '有效' : esc(b.reason ?? '损坏')}</span></td>
          <td>
            <button type="button" class="link-btn" data-verify-bk="${esc(b.backupFile)}">校验</button>
            <button type="button" class="link-btn" data-restore-bk="${esc(b.backupFile)}" ${b.valid ? '' : 'disabled'}>恢复</button>
          </td>
        </tr>`,
      )
      .join('');

    const historyRows = decisionsCache
      .map(
        (d) => `<tr>
          <td>#${d.id} (v${d.decisionVersion})</td>
          <td>${esc(DECISION_LABELS[d.kind])}</td>
          <td>复核 #${d.reviewId} · 代次 #${d.authGeneration}</td>
          <td>${esc(d.owner)}</td>
          <td>${esc(d.rationale)}${d.opposedRefs.length ? `<br><span class="muted small">反对依据：${esc(d.opposedRefs.join(', '))}</span>` : ''}</td>
          <td><span class="pill ${d.status === 'committed' ? 'green' : 'gray'}">${d.status === 'committed' ? '当前' : '已被替代'}</span></td>
        </tr>`,
      )
      .join('');

    el.innerHTML = `
      ${backupBanner}
      ${staleNotice}
      ${feedbackBox}
      <div class="panel">
        <div class="line">
          <h2>起草 / 提交负责人决定</h2>
          <span class="muted small mono">基准复核 #${boundReviewId || '无'} · 代次 #${boundGen} · 分支 ${esc(boundBranch ?? '非Git')}</span>
        </div>
        ${
          !latest || ws.revoked || ws.reauthRequired || workerDown
            ? '<p class="muted mt-sm">当前工作区无可读快照、已撤权、待重新授权或工作进程未就绪，无法起草/提交决定。</p>'
            : `<form id="decisionForm" data-ws-id="${esc(ws.workspaceId)}" class="form-grid">
                <div class="field">
                  <label for="decKind">决定类型</label>
                  <select id="decKind">
                    <option value="reverify" ${valKind === 'reverify' ? 'selected' : ''}>要求补验</option>
                    <option value="reject" ${valKind === 'reject' ? 'selected' : ''}>退回修改</option>
                    <option value="accept" ${valKind === 'accept' ? 'selected' : ''}>接受（限定适用范围）</option>
                  </select>
                </div>
                <div class="field">
                  <label for="decOwner">责任人</label>
                  <input id="decOwner" value="${esc(valOwner)}" placeholder="例如：负责人姓名" />
                </div>
                <div class="field">
                  <label for="decScope">适用范围</label>
                  <input id="decScope" value="${esc(valScope)}" />
                </div>
                <div class="field">
                  <label for="decExpires">复核到期日（可选）</label>
                  <input id="decExpires" value="${esc(valExpires)}" placeholder="例如：2027-01-15" />
                </div>
                <div class="field full">
                  <label for="decRationale">理由与保留风险</label>
                  <textarea id="decRationale" placeholder="说明支持与反对证据、为何接受/补验/退回">${esc(valRationale)}</textarea>
                </div>
                <div class="field full btn-row">
                  <button type="button" id="btnSaveDraft" class="btn quiet">保存草稿（绑定当前基准）</button>
                  <button type="submit" id="btnCommitDecision" class="btn primary">复查最新来源并提交决定</button>
                  ${draft ? '<button type="button" id="btnRebindDraft" class="btn quiet">用最新快照刷新草稿基准</button>' : ''}
                </div>
              </form>`
        }
      </div>

      <div class="panel">
        <div class="line">
          <h3>本机一致性备份与恢复演练</h3>
          <div class="btn-row no-mt">
            <button type="button" id="btnCreateBackupPanel" class="btn quiet" ${workerDown ? 'disabled' : ''}>创建并校验新备份</button>
            <button type="button" id="btnRestoreDialogPanel" class="btn quiet">选择外部备份文件恢复…</button>
          </div>
        </div>
        ${
          backupsCache.length
            ? `<table class="table">
                <thead><tr><th>备份文件</th><th>校验时间</th><th>SHA-256</th><th>覆盖内容</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>${backupRows}</tbody>
              </table>`
            : '<p class="muted small mt-sm">尚无本机备份文件。</p>'
        }
      </div>

      <div class="panel">
        <h3>历史决定记录（追加写，不覆盖旧记录）</h3>
        ${
          decisionsCache.length
            ? `<table class="table">
                <thead><tr><th>编号</th><th>决定</th><th>基准</th><th>责任人</th><th>理由与反对依据</th><th>状态</th></tr></thead>
                <tbody>${historyRows}</tbody>
              </table>`
            : '<p class="muted small mt-sm">尚无已提交的人工决定。</p>'
        }
      </div>
    `;

    // Track live edits so background state_updated never wipes unsaved user text (fixes HIGH-4).
    const syncBuffer = () => {
      const kEl = document.getElementById('decKind') as HTMLSelectElement | null;
      const oEl = document.getElementById('decOwner') as HTMLInputElement | null;
      const sEl = document.getElementById('decScope') as HTMLInputElement | null;
      const rEl = document.getElementById('decRationale') as HTMLTextAreaElement | null;
      const eEl = document.getElementById('decExpires') as HTMLInputElement | null;
      if (!kEl || !oEl || !sEl || !rEl || !eEl) return;
      unsavedFormByWs.set(ws.workspaceId, {
        kind: kEl.value as DecisionKind,
        owner: oEl.value,
        scopeNote: sEl.value,
        rationale: rEl.value,
        expiresAt: eEl.value,
      });
    };
    for (const id of ['decKind', 'decOwner', 'decScope', 'decRationale', 'decExpires']) {
      const node = document.getElementById(id);
      node?.addEventListener('input', syncBuffer);
      node?.addEventListener('change', syncBuffer);
    }
    if (focusedFieldId) {
      const target = document.getElementById(focusedFieldId) as HTMLInputElement | HTMLTextAreaElement | null;
      target?.focus();
    }

    const doBackup = () => {
      void runAction(async () => {
        const out = await api.createBackup();
        showBanner('ok', `已创建并校验一致性备份：${out.manifest.dbSha256.slice(0, 16)}…`);
        await refreshAppState();
      });
    };
    el.querySelector('#btnBackupInTab')?.addEventListener('click', doBackup);
    el.querySelector('#btnCreateBackupPanel')?.addEventListener('click', doBackup);
    el.querySelector('#btnRestoreDialogPanel')?.addEventListener('click', () => {
      void runAction(async () => {
        const res = await api.restoreBackupFromDialog();
        if (res.canceled) return;
        if (res.ok) showBanner('ok', '已从所选备份恢复数据库并重建当前指针。');
        else showBanner('error', `备份恢复失败：${res.reason}`);
        await refreshAppState();
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-verify-bk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void runAction(async () => {
          const res = await api.verifyBackup(btn.dataset.verifyBk!);
          if (res.ok) showBanner('ok', `备份 ${btn.dataset.verifyBk} 校验通过（SHA-256 与 SQLite integrity_check 均正常）。`);
          else showBanner('error', `备份校验失败：${res.reason}`);
          await refreshBackupsList();
          renderDecisionTab(summary);
        });
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-restore-bk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void runAction(async () => {
          const res = await api.restoreBackup(btn.dataset.restoreBk!);
          if (res.ok) {
            unsavedFormByWs.delete(ws.workspaceId);
            showBanner('ok', `已从 ${btn.dataset.restoreBk} 恢复数据库并恢复历史争议与决定。`);
          } else {
            showBanner('error', `备份恢复失败：${res.reason}`);
          }
          await refreshAppState();
        });
      });
    });

    const buildPayload = (useLatestBaseline: boolean) => {
      const targetRev = useLatestBaseline && latest ? latest : null;
      return {
        workspaceId: ws.workspaceId,
        reviewId: targetRev ? targetRev.id : boundReviewId,
        fingerprint: targetRev ? targetRev.fingerprint : boundFingerprint,
        authGeneration: useLatestBaseline ? ws.authGeneration : boundGen,
        worktreeHead: useLatestBaseline ? ws.lastWorktree?.head ?? null : boundHead,
        worktreeBranch: useLatestBaseline ? ws.lastWorktree?.branch ?? null : boundBranch,
        worktreeStatusDigest: useLatestBaseline ? ws.lastWorktree?.statusDigest ?? null : boundDigest,
        decisionVersion: useLatestBaseline ? nextVersion : boundDecVer,
        kind: (document.getElementById('decKind') as HTMLSelectElement).value as DecisionKind,
        owner: (document.getElementById('decOwner') as HTMLInputElement).value,
        scopeNote: (document.getElementById('decScope') as HTMLInputElement).value,
        rationale: (document.getElementById('decRationale') as HTMLTextAreaElement).value,
        expiresAt: (document.getElementById('decExpires') as HTMLInputElement).value || null,
      };
    };

    el.querySelector('#btnSaveDraft')?.addEventListener('click', () => {
      void runAction(async () => {
        const saved = await api.saveDecisionDraft(buildPayload(false));
        unsavedFormByWs.delete(ws.workspaceId);
        decisionFeedback = saved.staleReason
          ? { tone: 'warn', text: `草稿已保存，但当前基准已过期 (${saved.staleReason})，请先刷新基准后再提交。` }
          : { tone: 'ok', text: '草稿已保存到本机 SQLite（绑定当前快照与授权代次）。' };
        await refreshAppState();
      });
    });

    el.querySelector('#btnRebindDraft')?.addEventListener('click', () => {
      void runAction(async () => {
        await api.saveDecisionDraft(buildPayload(true));
        unsavedFormByWs.delete(ws.workspaceId);
        decisionFeedback = { tone: 'ok', text: '草稿基准已刷新到当前最新快照。' };
        await refreshAppState();
      });
    });

    el.querySelector('#decisionForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void runAction(async () => {
        const res = await api.commitDecision(buildPayload(false));
        if (res.ok) {
          unsavedFormByWs.delete(ws.workspaceId);
          decisionFeedback = { tone: 'ok', text: `决定 #${res.decision?.id} 已提交并写入历史。` };
        } else {
          decisionFeedback = {
            tone: 'danger',
            text: res.message || `提交被拦截 (${res.code})`,
            diff: res.diff,
          };
        }
        await refreshAppState();
      });
    });
  }

  function renderAuditTab(_summary: WorkspaceSummary): void {
    const el = document.getElementById('tab-audit')!;
    const rt = appState!.runtime;
    const rows = checksCache
      .map(
        (c) => `<tr>
          <td class="mono">#${c.id}</td>
          <td>${esc(VIA_LABELS[c.via] ?? c.via)}</td>
          <td><span class="pill ${c.state === 'readable' ? 'green' : 'amber'}">${c.state === 'readable' ? '可读' : '未知'}</span></td>
          <td class="mono">代次 #${c.authGeneration}</td>
          <td class="mono">${c.lastReviewId ? '#' + c.lastReviewId : '—'}</td>
          <td class="mono">${esc(fmtTime(c.checkedAt))}</td>
          <td class="muted">${esc(c.reason ?? '—')}</td>
        </tr>`,
      )
      .join('');

    el.innerHTML = `
      <div class="panel">
        <div class="line">
          <h2>运行时边界与持久化状态</h2>
          <button type="button" id="btnRestartWorker" class="btn quiet">手动重启工作进程</button>
        </div>
        <div class="kv-list">
          <div class="kv"><span>Electron / Chromium / Node</span><span class="mono">${esc(rt.electronVersion)} / ${esc(rt.chromeVersion)} / ${esc(rt.nodeVersion)}</span></div>
          <div class="kv"><span>SQLite / Journal Mode</span><span class="mono">${esc(rt.sqliteVersion)} / ${esc(rt.journalMode)}</span></div>
          <div class="kv"><span>进程分离（主进程 / 工作进程）</span><span class="mono">Main PID ${rt.mainPid} / Worker PID ${rt.workerPid ?? '—'} (${rt.workerState})</span></div>
          <div class="kv"><span>工作进程恢复次数 / 评估器</span><span class="mono">${rt.workerRestartCount} / ${esc(rt.evaluatorVersion)} (schema v${rt.schemaVersion})</span></div>
          <div class="kv"><span>最近验证备份</span><span class="mono">${rt.backup.verified ? esc(fmtTime(rt.backup.lastVerifiedAt)) + ' · ' + esc(rt.backup.lastBackupSha256?.slice(0, 16)) + '…' : esc(rt.backup.verificationError ?? '尚未验证')}</span></div>
        </div>
      </div>

      <div class="panel">
        <h3>采集核对审计日志（最近 ${checksCache.length} 条）</h3>
        ${
          checksCache.length
            ? `<table class="table">
                <thead><tr><th>编号</th><th>触发方式</th><th>状态</th><th>代次</th><th>快照指针</th><th>时间</th><th>原因</th></tr></thead>
                <tbody>${rows}</tbody>
              </table>`
            : '<p class="muted small mt-sm">尚无核对记录。</p>'
        }
      </div>
    `;

    el.querySelector('#btnRestartWorker')?.addEventListener('click', () => {
      void runAction(async () => {
        appState = await api.restartWorker();
        showBanner('ok', '工作进程已手动重启并从最近完整事务恢复。');
        renderAll();
        if (selectedWorkspaceId) await loadWorkspaceDetails(selectedWorkspaceId);
      });
    });
  }

  function renderProjectAuditTab(): void {
    const el = document.getElementById('ptab-audit')!;
    const rt = appState!.runtime;
    const rows = checksCache
      .map(
        (c) => `<tr>
          <td class="mono">#${c.id}</td>
          <td>${esc(VIA_LABELS[c.via] ?? c.via)}</td>
          <td><span class="pill ${c.state === 'readable' ? 'green' : 'amber'}">${c.state === 'readable' ? '可读' : '未知'}</span></td>
          <td class="mono">代次 #${c.authGeneration}</td>
          <td class="mono">${c.lastReviewId ? '#' + c.lastReviewId : '—'}</td>
          <td class="mono">${esc(fmtTime(c.checkedAt))}</td>
          <td class="muted">${esc(c.reason ?? '—')}</td>
        </tr>`,
      )
      .join('');
    const bkRows = backupsCache
      .map(
        (b) => `<tr>
          <td class="mono small">${esc(b.backupFile)}</td>
          <td class="mono small">${esc(fmtTime(b.manifest.createdAt))}</td>
          <td><span class="pill ${b.valid ? 'green' : 'red'}">${b.valid ? '有效' : '异常'}</span></td>
          <td><button type="button" class="btn warn-outline" data-prestore="${esc(b.backupFile)}" ${!b.valid ? 'disabled' : ''}>从此备份恢复</button></td>
        </tr>`,
      )
      .join('');

    el.innerHTML = `
      <div class="panel">
        <div class="line">
          <h2>一致性备份与恢复演练</h2>
          <div class="btn-row no-mt">
            <button type="button" id="btnPCreateBackup" class="btn primary">创建并验证备份</button>
            <button type="button" id="btnPRestoreDialog" class="btn quiet">从文件恢复备份…</button>
          </div>
        </div>
        ${
          backupsCache.length
            ? `<table class="table"><thead><tr><th>备份文件</th><th>创建时间</th><th>校验</th><th>操作</th></tr></thead><tbody>${bkRows}</tbody></table>`
            : '<p class="muted small mt-sm">尚未创建本机备份。</p>'
        }
      </div>
      <div class="panel">
        <div class="line">
          <h3>运行时与采集审计日志（最近 ${checksCache.length} 条）</h3>
          <button type="button" id="btnPRestartWorker" class="btn quiet">手动重启工作进程</button>
        </div>
        <div class="kv-list">
          <div class="kv"><span>Electron / SQLite</span><span class="mono">${esc(rt.electronVersion)} / ${esc(rt.sqliteVersion)} (${esc(rt.journalMode)})</span></div>
          <div class="kv"><span>Main PID / Worker PID</span><span class="mono">${rt.mainPid} / ${rt.workerPid ?? '—'} (${rt.workerState})</span></div>
        </div>
        ${
          checksCache.length
            ? `<table class="table">
                <thead><tr><th>编号</th><th>触发方式</th><th>状态</th><th>代次</th><th>快照指针</th><th>时间</th><th>原因</th></tr></thead>
                <tbody>${rows}</tbody>
              </table>`
            : '<p class="muted small mt-sm">尚无核对记录。</p>'
        }
      </div>
    `;

    el.querySelector('#btnPCreateBackup')?.addEventListener('click', () => {
      void runAction(async () => {
        const out = await api.createBackup();
        showBanner('ok', `一致性备份已验证：${out.manifest.dbSha256.slice(0, 16)}…`);
        await refreshAppState();
      });
    });
    el.querySelector('#btnPRestoreDialog')?.addEventListener('click', () => {
      void runAction(async () => {
        const res = await api.restoreBackupFromDialog();
        if (res.canceled) return;
        if (res.ok) showBanner('ok', '已从所选备份恢复数据库（恢复后工作区需重新授权）。');
        else showBanner('error', `备份恢复失败：${res.reason}`);
        await refreshAppState();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-prestore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void runAction(async () => {
          const res = await api.restoreBackup(btn.dataset.prestore!);
          if (res.ok) showBanner('ok', `已从 ${btn.dataset.prestore} 恢复数据库（历史只读，恢复目录监听需重新授权）。`);
          else showBanner('error', `备份恢复失败：${res.reason}`);
          await refreshAppState();
        });
      });
    });
    el.querySelector('#btnPRestartWorker')?.addEventListener('click', () => {
      void runAction(async () => {
        appState = await api.restartWorker();
        showBanner('ok', '工作进程已手动重启。');
        renderAll();
        if (selectedWorkspaceId) await loadWorkspaceDetails(selectedWorkspaceId);
      });
    });
  }

  function renderMainTabs(): void {
    const emptyEl = document.getElementById('emptyState')!;
    const detailEl = document.getElementById('workspaceDetail')!;
    const projectEl = document.getElementById('projectDetail')!;
    const summary = getSelectedSummary();
    if (!summary) {
      emptyEl.classList.remove('hidden');
      detailEl.classList.add('hidden');
      projectEl.classList.add('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    if (summary.workspace.workspaceKind === 'project_p2') {
      detailEl.classList.add('hidden');
      projectEl.classList.remove('hidden');
      const curTab = pv.getActiveTab();
      document.querySelectorAll<HTMLButtonElement>('.ptab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.ptab === curTab);
      });
      (['overview', 'worktrees', 'snapshots', 'scope', 'audit'] as const).forEach((t) => {
        document.getElementById(`ptab-${t}`)!.classList.toggle('hidden', t !== curTab);
      });

      if (curTab === 'overview') {
        pv.renderProjectOverviewTab(summary, isWorkerDegraded(), {
          openEvidence: async (q: Record<string, unknown>) => {
            await runAction(async () => {
              const view = await api.getProjectEvidence(q);
              pv.setEvidenceDrawer(view);
              renderMainTabs();
              document.getElementById('evidenceDrawerPanel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            });
          },
          saveConfirmation: async (payload: Record<string, unknown>) => {
            await runAction(async () => {
              await api.saveProjectConfirmation(payload);
              showBanner('ok', '已保存本机个人安排（仅存本机，不等同于项目签署或 Agent 接单）。');
              await refreshAppState();
            });
          },
          revokeConfirmation: async (wsId: string, confId: number) => {
            await runAction(async () => {
              await api.revokeProjectConfirmation(wsId, confId);
              showBanner('warn', '已撤销该条本机个人安排。');
              await refreshAppState();
            });
          },
          jumpToWorktrees: () => {
            pv.setActiveTab('worktrees');
            renderMainTabs();
          },
          switchWorktreeRoles: async (patch: Record<string, unknown>) => {
            await runAction(async () => {
              await api.saveWorktreeConfig({ workspaceId: summary.workspace.workspaceId, ...patch });
              await refreshAppState();
            });
          },
        });
      } else if (curTab === 'worktrees') {
        wv.renderWorktreesTab(summary, isWorkerDegraded(), {
          reconcileWorktrees: async (wsId: string) => {
            await runAction(async () => {
              await api.reconcileWorktrees(wsId);
              showBanner('ok', '已完成工作树、任务与交付清单重新核对。');
              await refreshAppState();
            });
          },
          previewRegistry: async (wsId: string) => {
            await runAction(async () => {
              const p = await api.previewWorktreeRegistry(wsId);
              wv.setRegistryPreview(p);
              renderMainTabs();
            });
          },
          authorizeRegistryEntry: async (wsId: string, adminId: string, alias: string) => {
            await runAction(async () => {
              await api.authorizeRegistryWorktree({ workspaceId: wsId, adminId, alias, allowDeliveryFiles: true });
              try {
                const updatedPreview = await api.previewWorktreeRegistry(wsId);
                if (selectedWorkspaceId === wsId) wv.setRegistryPreview(updatedPreview);
              } catch {
                wv.setRegistryPreview(null);
              }
              showBanner('ok', `已单独授权登记工作树「${alias || adminId}」并完成核对。`);
              await refreshAppState();
            });
          },
          pickSibling: async (wsId: string) => {
            await runAction(async () => {
              const res = await api.pickSiblingWorktree({ workspaceId: wsId, allowDeliveryFiles: true });
              if (res.canceled) return;
              showBanner(res.warning ? 'warn' : 'ok', res.warning || '已添加并授权该目录。');
              await refreshAppState();
            });
          },
          revokeSibling: async (wsId: string, worktreeKey: string) => {
            await runAction(async () => {
              await api.revokeAuthorizedWorktree(wsId, worktreeKey);
              showBanner('warn', '已撤权该工作树并清除其本地索引与派生记录。');
              await refreshAppState();
            });
          },
          reauthSibling: async (wsId: string, worktreeKey: string) => {
            await runAction(async () => {
              const res = await api.reauthorizeSiblingWorktree(wsId, worktreeKey);
              if (!res.canceled) {
                showBanner('ok', '已重新授权该工作树目录。');
                await refreshAppState();
              }
            });
          },
          saveConfig: async (payload: Record<string, unknown>) => {
            await runAction(async () => {
              await api.saveWorktreeConfig(payload);
              showBanner('ok', '已保存工作树权限、主线参照与交付清单并重新核对。');
              await refreshAppState();
            });
          },
          createTask: async (payload: Record<string, unknown>) => {
            await runAction(async () => {
              await api.createTask(payload);
              showBanner('ok', '已新建本地研发任务。');
              await refreshAppState();
            });
          },
          stopWriter: async (wsId: string, taskId: string) => {
            await runAction(async () => {
              await api.handoffTaskWriter({ workspaceId: wsId, taskId, stopCurrentWriter: true });
              showBanner('ok', '已标记当前写入者停写，可移交新窗口或冻结复验。');
              await refreshAppState();
            });
          },
          freezeCandidate: async (payload: Record<string, unknown>) => {
            await runAction(async () => {
              await api.freezeCandidate(payload);
              showBanner('ok', '已记录代码候选，请在对应任务下核对修订和提交号。');
              await refreshAppState();
            });
          },
          saveBinding: async (payload: Record<string, unknown>) => {
            await runAction(async () => {
              await api.saveTaskBinding(payload);
              showBanner('ok', '已保存关联记录。');
              await refreshAppState();
            });
          },
          undoBinding: async (wsId: string, bindingId: number) => {
            await runAction(async () => {
              await api.undoTaskBinding(wsId, bindingId);
              showBanner('warn', '已撤销该条关联记录。');
              await refreshAppState();
            });
          },
          reverseLookup: async (wsId: string, worktreeKey: string, relativePath: string) => {
            await runAction(async () => {
              const r = await api.reverseLookupDeliveryFile({ workspaceId: wsId, worktreeKey, relativePath });
              if (selectedWorkspaceId !== wsId) return;
              wv.setReverseLookup(r);
              renderMainTabs();
            });
          },
          pickReverseLookup: async (wsId: string, worktreeKey: string) => {
            await runAction(async () => {
              const res = await api.pickAndReverseLookupDeliveryFile(wsId, worktreeKey);
              if (selectedWorkspaceId === wsId && !res.canceled && res.result) {
                wv.setReverseLookup(res.result);
                renderMainTabs();
              }
            });
          },
          onValidationError: (msg: string) => showBanner('warn', msg),
        });
      } else if (curTab === 'snapshots') {
        pv.renderProjectSnapshotsTab(summary, async (b, a) => {
          await runAction(async () => {
            const d = await api.diffProjectSnapshots(summary.workspace.workspaceId, b, a);
            pv.setDiff(d);
            renderMainTabs();
          });
        });
      } else if (curTab === 'scope') {
        pv.renderProjectScopeTab(
          summary,
          {
            loadPreview: async (wsId: string) => {
              await runAction(async () => {
                const p = await api.previewExistingProjectScope(wsId);
                pv.setScopeEditPreview(p);
                renderMainTabs();
              });
            },
            saveScope: async (payload: Record<string, unknown>) => {
              await runAction(async () => {
                await api.updateProjectScope(payload);
                showBanner('ok', '只读范围与映射已更新并重新核对。');
                await refreshAppState();
              });
            },
          },
          isWorkerDegraded(),
        );
      } else if (curTab === 'audit') {
        renderProjectAuditTab();
      }
      return;
    }

    projectEl.classList.add('hidden');
    detailEl.classList.remove('hidden');

    document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    });
    (['review', 'diff', 'decision', 'audit'] as const).forEach((t) => {
      document.getElementById(`tab-${t}`)!.classList.toggle('hidden', t !== activeTab);
    });

    if (activeTab === 'review') renderReviewTab(summary);
    else if (activeTab === 'diff') renderDiffTab(summary);
    else if (activeTab === 'decision') renderDecisionTab(summary);
    else if (activeTab === 'audit') renderAuditTab(summary);
  }

  function reconcileSelectedWorkspace(): void {
    if (!appState) return;
    if (
      selectedWorkspaceId &&
      !appState.workspaces.some((w) => w.workspace.workspaceId === selectedWorkspaceId)
    ) {
      selectedWorkspaceId = null;
      pv.resetSelection();
      wv.reset();
    }
    if (!selectedWorkspaceId && appState.workspaces.length > 0) {
      selectedWorkspaceId = appState.workspaces[0].workspace.workspaceId;
    }
  }

  function renderAll(): void {
    renderTopBar();
    renderGlobalBanner();
    renderSidebar();
    renderMainTabs();
  }

  async function refreshAppState(): Promise<void> {
    appState = await api.getState();
    await refreshBackupsList();
    reconcileSelectedWorkspace();
    renderAll();
    if (selectedWorkspaceId) {
      await loadWorkspaceDetails(selectedWorkspaceId);
    }
  }

  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab as typeof activeTab;
      renderMainTabs();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.ptab').forEach((btn) => {
    btn.addEventListener('click', () => {
      pv.setActiveTab(btn.dataset.ptab as 'overview' | 'worktrees' | 'snapshots' | 'scope' | 'audit');
      renderMainTabs();
    });
  });

  document.getElementById('btnAddProject')!.addEventListener('click', () => {
    void runAction(async () => {
      const picked = await api.pickProjectDirectory();
      if (picked.canceled) return;
      pv.renderScopePreviewModal(picked.previewToken, picked.preview, async (payload) => {
        await runAction(async () => {
          const res = await api.authorizeProjectWorkspace(payload);
          selectedWorkspaceId = res.workspace.workspaceId;
          pv.resetSelection();
          wv.reset();
          pv.setActiveTab('overview');
          showBanner('ok', '已按确认范围授权只读项目并完成首次核对。');
          await refreshAppState();
        });
      });
    });
  });

  document.getElementById('btnChooseWorkspace')!.addEventListener('click', () => {
    void runAction(async () => {
      const res = await api.chooseWorkspace();
      if (!res.canceled && res.workspace) {
        selectedWorkspaceId = res.workspace.workspaceId;
        followLatestReview = true;
        showBanner('ok', '已授权工作区并完成首次只读核对。');
        await refreshAppState();
      }
    });
  });

  document.getElementById('btnCreateSynthetic')!.addEventListener('click', () => {
    void runAction(async () => {
      const res = await api.createSyntheticWorkspace();
      selectedWorkspaceId = res.workspace.workspaceId;
      followLatestReview = true;
      showBanner('ok', '已创建隔离的 P0 合成工作区并建立基线快照。');
      await refreshAppState();
    });
  });

  document.getElementById('btnReauthorize')!.addEventListener('click', () => {
    if (!selectedWorkspaceId) return;
    void runAction(async () => {
      const res = await api.reauthorizeWorkspace(selectedWorkspaceId!);
      if (!res.canceled) {
        showBanner('ok', '已重新授予该工作区只读目录权限并完成核对。');
        await refreshAppState();
      }
    });
  });

  document.getElementById('btnReconcile')!.addEventListener('click', () => {
    if (!selectedWorkspaceId) return;
    void runAction(async () => {
      await api.reconcileNow(selectedWorkspaceId!);
      await refreshAppState();
    });
  });

  document.getElementById('btnTogglePause')!.addEventListener('click', () => {
    const summary = getSelectedSummary();
    if (!summary) return;
    void runAction(async () => {
      await api.setPaused(summary.workspace.workspaceId, !summary.workspace.paused);
      await refreshAppState();
    });
  });

  document.getElementById('btnBackupSide')!.addEventListener('click', () => {
    void runAction(async () => {
      const out = await api.createBackup();
      showBanner('ok', `一致性备份已验证：${out.manifest.dbSha256.slice(0, 16)}…`);
      await refreshAppState();
    });
  });

  document.getElementById('btnRevokeFull')!.addEventListener('click', () => {
    if (!selectedWorkspaceId) return;
    void runAction(async () => {
      await api.revokeWorkspace(selectedWorkspaceId!, false);
      evidencePreview = null;
      handoffMarkdown = null;
      unsavedFormByWs.delete(selectedWorkspaceId!);
      pv.resetSelection();
      wv.reset();
      showBanner('warn', '工作区已完全撤权，监听已停止且本地副本已清除。');
      await refreshAppState();
    });
  });

  document.getElementById('btnRevokeSanitized')!.addEventListener('click', () => {
    if (!selectedWorkspaceId) return;
    void runAction(async () => {
      await api.revokeWorkspace(selectedWorkspaceId!, true);
      evidencePreview = null;
      handoffMarkdown = null;
      unsavedFormByWs.delete(selectedWorkspaceId!);
      pv.resetSelection();
      wv.reset();
      showBanner('warn', '工作区已撤权，仅保留脱敏后的历史争议与决定引用。');
      await refreshAppState();
    });
  });

  api.onStateUpdated((nextState) => {
    appState = nextState;
    reconcileSelectedWorkspace();
    renderAll();
    if (selectedWorkspaceId) {
      void loadWorkspaceDetails(selectedWorkspaceId);
    }
  });

  void runAction(refreshAppState);
})();
