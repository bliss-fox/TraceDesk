import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppStatePayload,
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
} from '../core/types.js';

type DraftPayload = {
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

const api = Object.freeze({
  getState: (): Promise<AppStatePayload> => ipcRenderer.invoke('tracedesk:getState'),
  chooseWorkspace: (): Promise<
    { canceled: true } | { canceled: false; workspace: WorkspaceRecord; initialCheck: ReconcileResult }
  > => ipcRenderer.invoke('tracedesk:chooseWorkspace'),
  pickProjectDirectory: (): Promise<
    { canceled: true } | { canceled: false; previewToken: string; preview: ProjectScopePreview }
  > => ipcRenderer.invoke('tracedesk:pickProjectDirectory'),
  previewExistingProjectScope: (workspaceId: string): Promise<ProjectScopePreview> =>
    ipcRenderer.invoke('tracedesk:previewExistingProjectScope', workspaceId),
  authorizeProjectWorkspace: (payload: {
    previewToken: string;
    label?: string;
    sourceClass: SourceClass;
    profile: ProjectProfile;
    allowedPaths: string[];
    manualMappings?: ManualDocMapping[];
    permissions: { allowRetainHistory: boolean; allowGit: boolean };
  }): Promise<{ workspace: WorkspaceRecord; initialCheck: ReconcileResult }> =>
    ipcRenderer.invoke('tracedesk:authorizeProjectWorkspace', payload),
  updateProjectScope: (payload: {
    workspaceId: string;
    profile?: ProjectProfile;
    sourceClass?: SourceClass;
    allowedPaths?: string[];
    manualMappings?: ManualDocMapping[];
    permissions?: { allowRetainHistory?: boolean; allowGit?: boolean };
  }): Promise<{ workspace: WorkspaceRecord; recheck: ReconcileResult }> =>
    ipcRenderer.invoke('tracedesk:updateProjectScope', payload),
  listProjectSnapshots: (workspaceId: string): Promise<ProjectSnapshot[]> =>
    ipcRenderer.invoke('tracedesk:listProjectSnapshots', workspaceId),
  diffProjectSnapshots: (
    workspaceId: string,
    beforeId: number | null,
    afterId: number,
  ): Promise<ProjectSnapshotDiff | null> =>
    ipcRenderer.invoke('tracedesk:diffProjectSnapshots', workspaceId, beforeId, afterId),
  getProjectEvidence: (payload: {
    workspaceId: string;
    snapshotId: number;
    relativePath: string;
    locator?: string | null;
    lineStart?: number | null;
    lineEnd?: number | null;
  }): Promise<ProjectEvidenceView> => ipcRenderer.invoke('tracedesk:getProjectEvidence', payload),
  listProjectConfirmations: (workspaceId: string): Promise<ProjectConfirmationRecord[]> =>
    ipcRenderer.invoke('tracedesk:listProjectConfirmations', workspaceId),
  saveProjectConfirmation: (payload: {
    workspaceId: string;
    fieldKey: string;
    targetLabel: string;
    choice: ProjectConfirmationChoice;
    note: string;
    boundPaths: string[];
    boundSnapshotId: number;
  }): Promise<ProjectConfirmationRecord> =>
    ipcRenderer.invoke('tracedesk:saveProjectConfirmation', payload),
  revokeProjectConfirmation: (
    workspaceId: string,
    confirmationId: number,
  ): Promise<ProjectConfirmationRecord> =>
    ipcRenderer.invoke('tracedesk:revokeProjectConfirmation', workspaceId, confirmationId),
  reauthorizeWorkspace: (
    workspaceId: string,
  ): Promise<
    { canceled: true } | { canceled: false; workspace: WorkspaceRecord; initialCheck: ReconcileResult }
  > => ipcRenderer.invoke('tracedesk:reauthorizeWorkspace', workspaceId),
  createSyntheticWorkspace: (): Promise<{
    workspace: WorkspaceRecord;
    initialCheck: ReconcileResult;
  }> => ipcRenderer.invoke('tracedesk:createSyntheticWorkspace'),
  reconcileNow: (workspaceId: string): Promise<ReconcileResult> =>
    ipcRenderer.invoke('tracedesk:reconcileNow', workspaceId),
  setPaused: (workspaceId: string, paused: boolean): Promise<WorkspaceRecord> =>
    ipcRenderer.invoke('tracedesk:setPaused', workspaceId, paused),
  revokeWorkspace: (workspaceId: string, retainSanitized: boolean): Promise<WorkspaceRecord> =>
    ipcRenderer.invoke('tracedesk:revokeWorkspace', workspaceId, retainSanitized),
  listReviews: (workspaceId: string): Promise<ReviewSnapshot[]> =>
    ipcRenderer.invoke('tracedesk:listReviews', workspaceId),
  getReview: (workspaceId: string, reviewId: number): Promise<ReviewSnapshot | null> =>
    ipcRenderer.invoke('tracedesk:getReview', workspaceId, reviewId),
  diffReviews: (
    workspaceId: string,
    beforeId: number | null,
    afterId: number,
  ): Promise<SnapshotDiff | null> =>
    ipcRenderer.invoke('tracedesk:diffReviews', workspaceId, beforeId, afterId),
  listChecks: (workspaceId: string): Promise<CollectionCheck[]> =>
    ipcRenderer.invoke('tracedesk:listChecks', workspaceId),
  listDecisions: (workspaceId: string): Promise<DecisionRecord[]> =>
    ipcRenderer.invoke('tracedesk:listDecisions', workspaceId),
  getEvidenceFile: (workspaceId: string, relativePath: string): Promise<EvidenceFileView> =>
    ipcRenderer.invoke('tracedesk:getEvidenceFile', workspaceId, relativePath),
  saveDecisionDraft: (payload: DraftPayload): Promise<DecisionDraft> =>
    ipcRenderer.invoke('tracedesk:saveDecisionDraft', payload),
  commitDecision: (payload: DraftPayload): Promise<CommitDecisionResult> =>
    ipcRenderer.invoke('tracedesk:commitDecision', payload),
  exportHandoffRequest: (
    workspaceId: string,
    reviewId: number,
  ): Promise<{ markdown: string }> =>
    ipcRenderer.invoke('tracedesk:exportHandoffRequest', workspaceId, reviewId),
  createBackup: (): Promise<{
    backupPath: string;
    manifestPath: string;
    manifest: BackupManifest;
    status: BackupStatus;
  }> => ipcRenderer.invoke('tracedesk:createBackup'),
  listBackups: (): Promise<
    { backupFile: string; manifest: BackupManifest; valid: boolean; reason: string | null }[]
  > => ipcRenderer.invoke('tracedesk:listBackups'),
  verifyBackup: (
    backupFileName: string,
  ): Promise<{ ok: true; manifest: BackupManifest } | { ok: false; reason: string }> =>
    ipcRenderer.invoke('tracedesk:verifyBackup', backupFileName),
  restoreBackup: (
    backupFileName: string,
  ): Promise<{ ok: true; manifest: BackupManifest } | { ok: false; reason: string }> =>
    ipcRenderer.invoke('tracedesk:restoreBackup', backupFileName),
  restoreBackupFromDialog: (): Promise<
    | { canceled: true }
    | { canceled: false; ok: true; manifest: BackupManifest }
    | { canceled: false; ok: false; reason: string }
  > => ipcRenderer.invoke('tracedesk:restoreBackupFromDialog'),
  restartWorker: (): Promise<AppStatePayload> => ipcRenderer.invoke('tracedesk:restartWorker'),
  onStateUpdated: (listener: (state: AppStatePayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AppStatePayload) => {
      listener(state);
    };
    ipcRenderer.on('tracedesk:stateUpdated', handler);
    return () => ipcRenderer.removeListener('tracedesk:stateUpdated', handler);
  },
});

contextBridge.exposeInMainWorld('tracedesk', api);
