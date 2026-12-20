import type {
  BackupListItem,
  BackupManifest,
  BackupStatus,
  CollectionCheck,
  CommitDecisionResult,
  DecisionDraft,
  DecisionKind,
  DecisionRecord,
  EvidenceFileView,
  ManualDocMapping,
  ProjectConfirmationChoice,
  ProjectConfirmationRecord,
  ProjectEvidenceView,
  ProjectProfile,
  ProjectScopePreview,
  ProjectSnapshot,
  ProjectSnapshotDiff,
  ReconcileResult,
  ReviewSnapshot,
  SnapshotDiff,
  SourceClass,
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
  nodeVersion: string;
  sqliteVersion: string;
  journalMode: string;
  backup: BackupStatus;
  workspaces: WorkspaceSummary[];
};

export type WorkerMethodMap = {
  init: { params: WorkerInitParams; result: WorkerReadyPayload };
  getState: { params: undefined; result: { backup: BackupStatus; workspaces: WorkspaceSummary[] } };
  authorizeWorkspace: {
    params: { rootPath: string; label?: string; pollIntervalMs?: number; notificationsEnabled?: boolean };
    result: { workspace: WorkspaceRecord; initialCheck: ReconcileResult };
  };
  previewProjectScope: {
    params: { rootPath: string };
    result: ProjectScopePreview;
  };
  previewExistingProjectScope: {
    params: { workspaceId: string };
    result: ProjectScopePreview;
  };
  authorizeProjectWorkspace: {
    params: {
      rootPath: string;
      label?: string;
      sourceClass: SourceClass;
      profile: ProjectProfile;
      allowedPaths: string[];
      manualMappings?: ManualDocMapping[];
      permissions: { allowRetainHistory: boolean; allowGit: boolean };
      pollIntervalMs?: number;
      notificationsEnabled?: boolean;
    };
    result: { workspace: WorkspaceRecord; initialCheck: ReconcileResult };
  };
  updateProjectScope: {
    params: {
      workspaceId: string;
      profile?: ProjectProfile;
      sourceClass?: SourceClass;
      allowedPaths?: string[];
      manualMappings?: ManualDocMapping[];
      permissions?: { allowRetainHistory?: boolean; allowGit?: boolean };
    };
    result: { workspace: WorkspaceRecord; recheck: ReconcileResult };
  };
  listProjectSnapshots: { params: { workspaceId: string }; result: ProjectSnapshot[] };
  getProjectSnapshot: {
    params: { workspaceId: string; snapshotId: number };
    result: ProjectSnapshot | null;
  };
  diffProjectSnapshots: {
    params: { workspaceId: string; beforeId: number | null; afterId: number };
    result: ProjectSnapshotDiff | null;
  };
  getProjectEvidence: {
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
  listProjectConfirmations: {
    params: { workspaceId: string };
    result: ProjectConfirmationRecord[];
  };
  saveProjectConfirmation: {
    params: {
      workspaceId: string;
      fieldKey: string;
      targetLabel: string;
      choice: ProjectConfirmationChoice;
      note: string;
      boundPaths: string[];
      boundSnapshotId: number;
    };
    result: ProjectConfirmationRecord;
  };
  revokeProjectConfirmation: {
    params: { workspaceId: string; confirmationId: number };
    result: ProjectConfirmationRecord;
  };
  reauthorizeWorkspace: {
    params: { workspaceId: string; rootPath: string };
    result: { workspace: WorkspaceRecord; initialCheck: ReconcileResult };
  };
  reconcileNow: { params: { workspaceId: string }; result: ReconcileResult };
  reconfigureWorkspace: {
    params: { workspaceId: string; pollIntervalMs?: number; notificationsEnabled?: boolean };
    result: { ok: true };
  };
  setPaused: { params: { workspaceId: string; paused: boolean }; result: WorkspaceRecord };
  revokeWorkspace: {
    params: { workspaceId: string; retainSanitized: boolean };
    result: WorkspaceRecord;
  };
  listReviews: { params: { workspaceId: string }; result: ReviewSnapshot[] };
  getReview: { params: { workspaceId: string; reviewId: number }; result: ReviewSnapshot | null };
  diffReviews: {
    params: { workspaceId: string; beforeId: number | null; afterId: number };
    result: SnapshotDiff | null;
  };
  listChecks: { params: { workspaceId: string; limit?: number }; result: CollectionCheck[] };
  listDecisions: { params: { workspaceId: string }; result: DecisionRecord[] };
  getEvidenceFile: {
    params: { workspaceId: string; relativePath: string };
    result: EvidenceFileView;
  };
  saveDecisionDraft: {
    params: {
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
    };
    result: DecisionDraft;
  };
  commitDecision: {
    params: {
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
    };
    result: CommitDecisionResult;
  };
  exportHandoffRequest: {
    params: { workspaceId: string; reviewId: number };
    result: { markdown: string };
  };
  createBackup: {
    params: { backupDir?: string };
    result: { backupPath: string; manifestPath: string; manifest: BackupManifest; status: BackupStatus };
  };
  listBackups: {
    params: { backupDir?: string };
    result: BackupListItem[];
  };
  verifyBackup: {
    params: { backupPath: string; manifestPath: string };
    result: { ok: true; manifest: BackupManifest } | { ok: false; reason: string };
  };
  restoreBackup: {
    params: { backupPath: string; manifestPath: string };
    result:
      | { ok: true; manifest: BackupManifest; ready: WorkerReadyPayload }
      | { ok: false; reason: string };
  };
  rebuildHead: { params: undefined; result: { ok: true } };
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
        workspaces: WorkspaceSummary[];
      };
    };
