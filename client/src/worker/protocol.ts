import type {
  AppPreferences,
  AttentionFeedItem,
  BackupListItem,
  BackupManifest,
  BackupStatus,
  CollectionCheck,
  DecisionFileReviewView,
  DecisionRecord,
  DecisionStatus,
  GitPatchView,
  GlobalDigestOptions,
  GlobalSearchHit,
  HandoffExportOptions,
  LegacyArchiveBundle,
  ManualDocMapping,
  ProjectEvidenceView,
  ProjectScopePreview,
  ProjectSnapshot,
  PruneSnapshotsResult,
  ReconcileResult,
  RepoGitOverview,
  RunLinkRepairRecord,
  RunVerdict,
  SnapshotDiffResult,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  VerificationRunRecord,
  WindowBoundsSetting,
  WorkspaceRecord,
  WorkspaceSummary,
} from '../core/types.js';

export type WorkerInitParams = {
  dbPath: string;
  backupDir: string;
  appVersion: string;
  electronVersion: string | null;
  debounceMs?: number;
  maxWaitMs?: number;
  pollIntervalMs?: number;
};

export type WorkerReadyPayload = {
  pid: number;
  sqliteVersion: string;
  journalMode: string;
  dbSizeBytes: number | null;
  backup: BackupStatus;
  preferences: AppPreferences;
  windowBounds: WindowBoundsSetting | null;
  workspaces: WorkspaceSummary[];
  attentionFeed: AttentionFeedItem[];
};

export type WorkerChangeNotice = {
  workspaceId: string;
  workspaceLabel: string;
  snapshotAdded: boolean;
  decisionsFlaggedForRevisit: number;
};

export type WorkerMethodMap = {
  init: { params: WorkerInitParams; result: WorkerReadyPayload };
  getState: {
    params: undefined;
    result: {
      backup: BackupStatus;
      preferences: AppPreferences;
      dbSizeBytes: number | null;
      workspaces: WorkspaceSummary[];
      attentionFeed: AttentionFeedItem[];
    };
  };
  previewProjectScope: {
    params: { rootPath: string };
    result: ProjectScopePreview;
  };
  previewWorkspaceScope: {
    params: { workspaceId: string };
    result: ProjectScopePreview;
  };
  addProject: {
    params: {
      rootPath: string;
      label: string;
      allowedPaths: string[];
      manualMappings?: ManualDocMapping[];
      allowGit: boolean;
      allowRetainHistory: boolean;
    };
    result: { workspace: WorkspaceRecord; initialReconcile: ReconcileResult };
  };
  updateProjectScope: {
    params: {
      workspaceId: string;
      allowedPaths?: string[];
      manualMappings?: ManualDocMapping[];
      allowGit?: boolean;
      allowRetainHistory?: boolean;
      notificationsEnabled?: boolean;
      pollIntervalMs?: number | null;
    };
    result: { workspace: WorkspaceRecord; reconcile: ReconcileResult | null };
  };
  renameWorkspace: { params: { workspaceId: string; label: string }; result: WorkspaceRecord };
  pinWorkspace: { params: { workspaceId: string; pinned: boolean }; result: WorkspaceRecord };
  setPaused: { params: { workspaceId: string; paused: boolean }; result: WorkspaceRecord };
  removeWorkspace: { params: { workspaceId: string }; result: { ok: boolean } };
  reconcileNow: { params: { workspaceId: string }; result: ReconcileResult };
  reconcileAll: { params: undefined; result: ReconcileResult[] };

  listSnapshots: { params: { workspaceId: string }; result: ProjectSnapshot[] };
  pruneSnapshots: {
    params: { workspaceId: string; keepLatest?: number };
    result: PruneSnapshotsResult;
  };
  listChecks: { params: { workspaceId: string }; result: CollectionCheck[] };
  diffSnapshots: {
    params: {
      workspaceId: string;
      beforeSnapshotId: number | null;
      afterSnapshotId: number | null;
      compareLive?: boolean;
    };
    result: SnapshotDiffResult;
  };
  getDecisionFileReview: {
    params: {
      workspaceId: string;
      decisionId: string;
      relativePath: string;
    };
    result: DecisionFileReviewView;
  };
  getEvidence: {
    params: {
      workspaceId: string;
      snapshotId: number;
      relativePath: string;
      locator?: string | null;
      lineStart?: number | null;
      lineEnd?: number | null;
    };
    result: ProjectEvidenceView;
  };
  getRepoGitOverview: {
    params: { workspaceId: string; commitLimit?: number };
    result: RepoGitOverview;
  };
  getCommitDiff: {
    params: { workspaceId: string; oid: string };
    result: GitPatchView;
  };
  getDirtyFileDiff: {
    params: { workspaceId: string; relativePath: string };
    result: GitPatchView;
  };
  searchGlobal: {
    params: { query: string; limit?: number };
    result: GlobalSearchHit[];
  };

  listTasks: { params: { workspaceId: string }; result: TaskRecord[] };
  createTask: {
    params: {
      workspaceId: string;
      title: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      branchName?: string | null;
      commitOid?: string | null;
      sourceFile?: string | null;
      sourceLine?: number | null;
    };
    result: TaskRecord;
  };
  updateTask: {
    params: {
      workspaceId: string;
      taskId: string;
      title?: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      branchName?: string | null;
      commitOid?: string | null;
    };
    result: TaskRecord;
  };
  deleteTask: { params: { workspaceId: string; taskId: string }; result: { ok: boolean } };
  importChecklistTasks: {
    params: {
      workspaceId: string;
      items: Array<{ title: string; sourceFile: string; sourceLine: number }>;
    };
    result: { created: TaskRecord[]; skippedCount: number };
  };

  listDecisions: { params: { workspaceId: string }; result: DecisionRecord[] };
  createDecision: {
    params: {
      workspaceId: string;
      title: string;
      rationale: string;
      alternativesRejected?: string;
      constraints?: string;
      linkedFiles?: string[];
      linkedCommit?: string | null;
    };
    result: DecisionRecord;
  };
  updateDecision: {
    params: {
      workspaceId: string;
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
    };
    result: DecisionRecord;
  };
  deleteDecision: { params: { workspaceId: string; decisionId: string }; result: { ok: boolean } };

  listRuns: { params: { workspaceId: string }; result: VerificationRunRecord[] };
  listRunLinkRepairs: { params: { workspaceId: string }; result: RunLinkRepairRecord[] };
  listLegacyArchive: { params: { workspaceId: string }; result: LegacyArchiveBundle };
  createRun: {
    params: {
      workspaceId: string;
      title: string;
      verdict: RunVerdict;
      command?: string;
      commitOid?: string | null;
      branchName?: string | null;
      artifactRef?: string;
      outputExcerpt?: string;
      conclusion?: string;
      isCounterexample?: boolean;
      relatedDecisionId?: string | null;
      resolvedByRunId?: string | null;
      resolvesRunId?: string | null;
    };
    result: VerificationRunRecord;
  };
  updateRun: {
    params: {
      workspaceId: string;
      runId: string;
      title?: string;
      command?: string;
      commitOid?: string | null;
      branchName?: string | null;
      artifactRef?: string;
      outputExcerpt?: string;
      conclusion?: string;
      relatedDecisionId?: string | null;
    };
    result: VerificationRunRecord;
  };
  markRunResolved: {
    params: { workspaceId: string; runId: string; resolvedByRunId: string | null };
    result: VerificationRunRecord;
  };
  deleteRun: { params: { workspaceId: string; runId: string }; result: { ok: boolean } };

  buildHandoffBrief: {
    params: { workspaceId: string; options?: HandoffExportOptions };
    result: { markdown: string };
  };
  buildGlobalHandoffDigest: {
    params: { options?: GlobalDigestOptions };
    result: { markdown: string };
  };

  updatePreferences: { params: Partial<AppPreferences>; result: AppPreferences };
  saveWindowBounds: { params: WindowBoundsSetting; result: { ok: boolean } };
  createBackup: {
    params: undefined;
    result: { backupPath: string; manifestPath: string; manifest: BackupManifest };
  };
  listBackups: { params: undefined; result: BackupListItem[] };
  restoreBackup: {
    params: { backupPath: string; manifestPath: string };
    result: { ok: true; manifest: BackupManifest; ready: WorkerReadyPayload } | { ok: false; reason: string };
  };
  shutdown: { params: undefined; result: { ok: true } };
};

export type WorkerMethod = keyof WorkerMethodMap;

export type WorkerRequest<M extends WorkerMethod = WorkerMethod> = {
  id: string;
  method: M;
  params: WorkerMethodMap[M]['params'];
};

export type WorkerResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: string };

export type WorkerEvent =
  | {
      event: 'state_changed';
      payload: {
        reason: string;
        workspaceId?: string;
        backup: BackupStatus;
        preferences: AppPreferences;
        dbSizeBytes: number | null;
        workspaces: WorkspaceSummary[];
        attentionFeed: AttentionFeedItem[];
        changeNotice?: WorkerChangeNotice;
      };
    };
