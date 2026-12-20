import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppStatePayload,
  AuthorizedWorktreeEntry,
  BackupManifest,
  BackupStatus,
  CollectionCheck,
  CommitComparison,
  CommitDecisionResult,
  DecisionDraft,
  DecisionKind,
  DecisionRecord,
  DeliveryArtifactSpec,
  DeliveryBuildInputs,
  DeliveryOwnerDecision,
  DeliveryRunInput,
  DeliveryRunRecord,
  EpistemicLevel,
  EvidenceFileView,
  ManualDeliveryFileSpec,
  ManualDocMapping,
  ProjectCandidateRecord,
  ProjectConfirmationChoice,
  ProjectConfirmationRecord,
  ProjectEvidenceView,
  ProjectProfile,
  ProjectScopePreview,
  ProjectSnapshot,
  ProjectSnapshotDiff,
  ProjectTaskBindingRecord,
  ProjectTaskRecord,
  ProjectTaskStatus,
  ProjectWorktreeConfig,
  ProjectWorktreeSnapshot,
  ReconcileResult,
  RemoteVerificationReceipt,
  ReverseFileLookupResult,
  ReviewSnapshot,
  SnapshotDiff,
  SourceClass,
  TaskBindingAction,
  WorkflowMode,
  WorkspaceRecord,
  WorktreeRegistryPreview,
  WorktreeRoleHint,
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
  // P2.1-B Worktrees, Tasks & Deliveries API
  previewWorktreeRegistry: (workspaceId: string): Promise<WorktreeRegistryPreview> =>
    ipcRenderer.invoke('tracedesk:previewWorktreeRegistry', workspaceId),
  getWorktreeConfig: (workspaceId: string): Promise<ProjectWorktreeConfig> =>
    ipcRenderer.invoke('tracedesk:getWorktreeConfig', workspaceId),
  saveWorktreeConfig: (payload: {
    workspaceId: string;
    allowWorktreeRegistry?: boolean;
    allowWorktreeHistory?: boolean;
    allowDeliveryFiles?: boolean;
    historyLimit?: number;
    mainlineRef?: string;
    workflowMode?: WorkflowMode;
    formalBasisWorktreeKey?: string | null;
    viewingWorktreeKey?: string | null;
    deliveryManifestPaths?: string[];
    manualDeliveryFiles?: ManualDeliveryFileSpec[];
    remoteReceipts?: RemoteVerificationReceipt[];
  }): Promise<{ config: ProjectWorktreeConfig; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:saveWorktreeConfig', payload),
  authorizeRegistryWorktree: (payload: {
    workspaceId: string;
    adminId: string;
    alias?: string;
    roleHint?: WorktreeRoleHint;
    allowDeliveryFiles?: boolean;
  }): Promise<{
    config: ProjectWorktreeConfig;
    added: AuthorizedWorktreeEntry;
    warning: string | null;
    snapshot: ProjectWorktreeSnapshot | null;
  }> => ipcRenderer.invoke('tracedesk:authorizeRegistryWorktree', payload),
  pickSiblingWorktree: (payload: {
    workspaceId: string;
    alias?: string;
    roleHint?: WorktreeRoleHint;
    allowDeliveryFiles?: boolean;
  }): Promise<
    | { canceled: true }
    | {
        canceled: false;
        config: ProjectWorktreeConfig;
        added: AuthorizedWorktreeEntry;
        warning: string | null;
        snapshot: ProjectWorktreeSnapshot | null;
      }
  > => ipcRenderer.invoke('tracedesk:pickSiblingWorktree', payload),
  revokeAuthorizedWorktree: (
    workspaceId: string,
    worktreeKey: string,
  ): Promise<{ config: ProjectWorktreeConfig; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:revokeAuthorizedWorktree', workspaceId, worktreeKey),
  reauthorizeSiblingWorktree: (
    workspaceId: string,
    worktreeKey: string,
  ): Promise<
    | { canceled: true }
    | { canceled: false; config: ProjectWorktreeConfig; snapshot: ProjectWorktreeSnapshot | null }
  > => ipcRenderer.invoke('tracedesk:reauthorizeSiblingWorktree', workspaceId, worktreeKey),
  listWorktreeSnapshots: (workspaceId: string): Promise<ProjectWorktreeSnapshot[]> =>
    ipcRenderer.invoke('tracedesk:listWorktreeSnapshots', workspaceId),
  reconcileWorktrees: (workspaceId: string): Promise<ProjectWorktreeSnapshot | null> =>
    ipcRenderer.invoke('tracedesk:reconcileWorktrees', workspaceId),
  compareCommits: (payload: {
    workspaceId: string;
    baseRef: string;
    targetRef: string;
    subpaths?: string[];
  }): Promise<CommitComparison> => ipcRenderer.invoke('tracedesk:compareCommits', payload),
  reverseLookupDeliveryFile: (payload: {
    workspaceId: string;
    worktreeKey: string;
    relativePath: string;
  }): Promise<ReverseFileLookupResult> =>
    ipcRenderer.invoke('tracedesk:reverseLookupDeliveryFile', payload),
  pickAndReverseLookupDeliveryFile: (
    workspaceId: string,
    worktreeKey: string,
  ): Promise<{ canceled: true } | { canceled: false; result: ReverseFileLookupResult }> =>
    ipcRenderer.invoke('tracedesk:pickAndReverseLookupDeliveryFile', workspaceId, worktreeKey),
  createTask: (payload: {
    workspaceId: string;
    projectTaskKey: string;
    title: string;
    deliveryGoal: string;
    roundLabel?: string;
    workflowMode?: WorkflowMode;
    status?: ProjectTaskStatus;
    formalWriterWorktreeKey?: string | null;
    formalWriterTool?: string | null;
    stopPoints?: string[];
    origin?: EpistemicLevel;
  }): Promise<{ task: ProjectTaskRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:createTask', payload),
  handoffTaskWriter: (payload: {
    workspaceId: string;
    taskId: string;
    stopCurrentWriter?: boolean;
    newWriterWorktreeKey?: string | null;
    newWriterTool?: string | null;
    roundLabel?: string;
    status?: ProjectTaskStatus;
  }): Promise<{ task: ProjectTaskRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:handoffTaskWriter', payload),
  saveTaskBinding: (payload: {
    workspaceId: string;
    taskId?: string | null;
    action: TaskBindingAction;
    worktreeKey?: string | null;
    commitOid?: string | null;
    branchName?: string | null;
    handoffPath?: string | null;
    note?: string;
    epistemicLevel?: EpistemicLevel;
    supersedesBindingId?: number | null;
  }): Promise<{ binding: ProjectTaskBindingRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:saveTaskBinding', payload),
  undoTaskBinding: (
    workspaceId: string,
    bindingId: number,
  ): Promise<{ binding: ProjectTaskBindingRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:undoTaskBinding', workspaceId, bindingId),
  freezeCandidate: (payload: {
    workspaceId: string;
    taskId?: string | null;
    roundLabel: string;
    candidateLabel: string;
    revisionLabel?: string;
    ruleVersion?: string | null;
    baselineCommit?: string | null;
    frozenCodeCommit?: string | null;
    workingCopyScope?: string;
    integrationCommit?: string | null;
    handoffCommit?: string | null;
    signoffOrArchiveCommit?: string | null;
    buildInputs?: DeliveryBuildInputs | null;
    artifacts?: DeliveryArtifactSpec[];
    ownerDecision?: DeliveryOwnerDecision | null;
  }): Promise<{ candidate: ProjectCandidateRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:freezeCandidate', payload),
  recordDeliveryRun: (payload: {
    workspaceId: string;
    run: DeliveryRunInput;
  }): Promise<{ run: DeliveryRunRecord; snapshot: ProjectWorktreeSnapshot | null }> =>
    ipcRenderer.invoke('tracedesk:recordDeliveryRun', payload),
  onStateUpdated: (listener: (state: AppStatePayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: AppStatePayload) => {
      listener(state);
    };
    ipcRenderer.on('tracedesk:stateUpdated', handler);
    return () => ipcRenderer.removeListener('tracedesk:stateUpdated', handler);
  },
});

contextBridge.exposeInMainWorld('tracedesk', api);
