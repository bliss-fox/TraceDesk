export const SCHEMA_VERSION = 3;
export const EVALUATOR_VERSION = 'p1-eval-v1';
export const PROJECT_EVALUATOR_VERSION = 'p2.1b-eval-v4';
export const WORKTREE_EVALUATOR_VERSION = 'p2.1b-wt-v5';
export const SCOPE_VERSION = 'p1-scope-v1';
export const PROJECT_SCOPE_VERSION = 'p2.1a-scope-v1';

export type RegistryWorktreeConstraint = {
  expectedRepoInstanceId: string;
  isMainWorktree: boolean;
  expectedAdminId: string | null;
};

export type WorkspaceKind = 'synthetic_p1' | 'project_p2';
export type SourceClass = 'real_project' | 'synthetic_sample';
export type ProjectProfile = 'genesis' | 'replaydelta' | 'tracedesk' | 'generic';

export type ProjectPermissions = {
  allowRead: true;
  allowRetainHistory: boolean;
  allowGit: boolean;
  allowNetwork: false;
  allowOutbound: false;
};

export type ManualMappingRole = 'status' | 'tasks' | 'next_step' | 'stop_points' | 'evidence';

export type ManualDocMapping = {
  relativePath: string;
  sectionHeading: string | null;
  role: ManualMappingRole;
};

export type ProjectScopeConfig = {
  profile: ProjectProfile;
  allowedPaths: string[];
  manualMappings: ManualDocMapping[];
  permissions: ProjectPermissions;
  directoryHint: string;
};

export type CandidateDocInfo = {
  relativePath: string;
  exists: boolean;
  sizeBytes: number;
  headings: string[];
  recommended: boolean;
  purpose: string;
};

export type ProjectScopePreview = {
  rootPath: string;
  realRootPath: string;
  suggestedLabel: string;
  directoryHint: string;
  detectedProfile: ProjectProfile;
  detectionReason: string;
  hasGitMarker: boolean;
  availableDocs: CandidateDocInfo[];
  proposedAllowedPaths: string[];
  defaultPermissions: ProjectPermissions;
  purposeSummary: string;
  readBoundaryNotes: string[];
};

export type EpistemicOrigin =
  | 'project_record'
  | 'local_observation'
  | 'rule_derivation'
  | 'user_selection';

export type ProjectItemStatus =
  | 'not_started'
  | 'unrecorded'
  | 'awaiting_owner'
  | 'awaiting_verification'
  | 'passed'
  | 'limited_scope'
  | 'rejected'
  | 'deferred'
  | 'suggested'
  | 'in_progress'
  | 'ambiguous';

export type EvidenceCitation = {
  origin: EpistemicOrigin;
  relativePath: string | null;
  fileSha256: string | null;
  locator: string;
  lineStart: number | null;
  lineEnd: number | null;
  excerpt: string;
  derivationReason: string | null;
};

export type VersionIdentityRole =
  | 'reading_version'
  | 'tested_commit'
  | 'product_source'
  | 'signoff_commit'
  | 'last_dir_change'
  | 'tree_hash'
  | 'tracking_ref';

export type VersionIdentityClaim = {
  role: VersionIdentityRole;
  label: string;
  value: string;
  origin: EpistemicOrigin;
  note: string;
  citation: EvidenceCitation | null;
};

export type CapturedFileMeta = {
  relativePath: string;
  exists: boolean;
  readable: boolean;
  sha256: string | null;
  sizeBytes: number | null;
  errorCode: string | null;
  errorMessage: string | null;
};

export type ProjectVersionContext = {
  samplingMode: 'git_and_files' | 'file_snapshot_only';
  gitAuthorized: boolean;
  localHead: string | null;
  branch: string | null;
  detached: boolean;
  branchScopeLabel: string;
  worktreeDirty: boolean;
  worktreeStatusDigest: string;
  trackingRef: { refName: string; oid: string } | null;
  remoteSyncStatus: 'not_checked_offline';
  remoteSyncNote: string;
  identities: VersionIdentityClaim[];
  files: CapturedFileMeta[];
};

export type StageRowSummary = {
  stageId: string;
  prerequisite: string | null;
  projectWording: string;
  status: ProjectItemStatus;
  releaseRecordRef: string | null;
  releaseCommit: string | null;
  citation: EvidenceCitation;
};

export type ProjectStageOverview = {
  stageId: string | null;
  title: string;
  projectWording: string;
  status: ProjectItemStatus;
  origin: EpistemicOrigin;
  summary: string;
  stages: StageRowSummary[];
  citations: EvidenceCitation[];
};

export type ProjectTaskItem = {
  id: string;
  title: string;
  projectWording: string;
  status: ProjectItemStatus;
  origin: EpistemicOrigin;
  ownerRole: string | null;
  detail: string;
  citations: EvidenceCitation[];
};

export type NextStepKind =
  | 'required_next'
  | 'optional_suggestion'
  | 'blocked_prerequisite'
  | 'unclear';

export type ProjectNextStep = {
  id: string;
  kind: NextStepKind;
  title: string;
  minimumAction: string;
  responsibleRole: string | null;
  preconditions: string[];
  origin: EpistemicOrigin;
  status: ProjectItemStatus;
  citations: EvidenceCitation[];
};

export type ProjectStopPoint = {
  id: string;
  text: string;
  scope: string;
  origin: EpistemicOrigin;
  citations: EvidenceCitation[];
};

export type ProjectGapKind =
  | 'missing_material'
  | 'read_failure'
  | 'unsupported_structure'
  | 'cross_source_conflict'
  | 'unverified_item'
  | 'scope_limitation';

export type ProjectGapItem = {
  id: string;
  kind: ProjectGapKind;
  severity: 'info' | 'warn' | 'blocker';
  title: string;
  reason: string;
  origin: EpistemicOrigin;
  citations: EvidenceCitation[];
};

export type ProjectLocalObservation = {
  id: string;
  title: string;
  status: 'verified' | 'mismatch' | 'unavailable' | 'sample_only';
  detail: string;
  citations: EvidenceCitation[];
};

export type ProjectConfirmationPrompt = {
  fieldKey: string;
  kind: 'ambiguous_source' | 'optional_suggestion' | 'personal_priority' | 'manual_mapping';
  title: string;
  detail: string;
  boundPaths: string[];
  suggestedChoices: { choice: ProjectConfirmationChoice; label: string }[];
};

export type ProjectOverview = {
  profile: ProjectProfile;
  sourceClass: SourceClass;
  projectName: string;
  checkedAt: string;
  versionContext: ProjectVersionContext;
  stage: ProjectStageOverview;
  currentTasks: ProjectTaskItem[];
  noActiveTaskReason: string | null;
  nextOwnerRole: {
    value: string | null;
    display: string;
    origin: EpistemicOrigin;
    citations: EvidenceCitation[];
  };
  nextSteps: ProjectNextStep[];
  stopPoints: ProjectStopPoint[];
  gaps: ProjectGapItem[];
  localObservations: ProjectLocalObservation[];
  confirmationPrompts: ProjectConfirmationPrompt[];
  hasBlockingConflict: boolean;
  promotionBlockedReason: string | null;
};

export type ProjectSnapshot = {
  id: number;
  workspaceId: string;
  authGeneration: number;
  fingerprint: string;
  via: CheckVia;
  evaluatorVersion: string;
  createdAt: string;
  worktree: WorktreeIdentity;
  overview: ProjectOverview;
  sourceDigests: Record<string, string | null>;
  sanitizedOnly?: boolean;
};

export type ProjectSnapshotDiff = {
  beforeId: number | null;
  afterId: number;
  stageChanged: boolean;
  beforeStage: string | null;
  afterStage: string;
  statusChanged: boolean;
  beforeStatus: ProjectItemStatus | null;
  afterStatus: ProjectItemStatus;
  headChanged: boolean;
  beforeHead: string | null;
  afterHead: string | null;
  changedFiles: string[];
  addedFiles: string[];
  removedFiles: string[];
  newConflicts: string[];
  resolvedConflicts: string[];
  summaryLines: string[];
};

export type ProjectConfirmationChoice =
  | 'adopt'
  | 'defer'
  | 'reject'
  | 'custom_priority'
  | 'select_source'
  | 'undecided';

export type ProjectConfirmationRecord = {
  id: number;
  workspaceId: string;
  fieldKey: string;
  targetLabel: string;
  choice: ProjectConfirmationChoice;
  note: string;
  boundDigests: Record<string, string | null>;
  boundSnapshotId: number;
  validity: 'valid' | 'invalidated' | 'revoked';
  invalidatedReason: string | null;
  createdAt: string;
  updatedAt: string;
  supersededBy: number | null;
};

export type ProjectEvidenceView = {
  workspaceId: string;
  snapshotId: number;
  relativePath: string;
  readable: boolean;
  snapshotSha256: string | null;
  liveSha256: string | null;
  liveMatchesSnapshot: boolean;
  liveChangedWarning: string | null;
  sizeBytes: number | null;
  contentPreview: string | null;
  truncated: boolean;
  reason: string | null;
  locator: string | null;
  lineStart: number | null;
  lineEnd: number | null;
};

export type MatcherKey = 'command' | 'command+step';

export type Run = {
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
};

export type Frame = {
  target: string;
  runs: Run[];
  key: MatcherKey;
};

export type Finding = {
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
};

export type WorktreeIdentity = {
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
};

export type SourceDigests = {
  targetSha256: string;
  manifestSha256: string;
  matcherSha256: string;
  extraManifestCount: number;
  extraManifestDigest: string | null;
};

export type CheckVia = 'start' | 'watch' | 'timer' | 'manual' | 'pre-decision';
export type CheckState = 'readable' | 'unknown';

export type ReviewSnapshot = {
  id: number;
  workspaceId: string;
  authGeneration: number;
  fingerprint: string;
  target: string;
  via: CheckVia;
  evaluatorVersion: string;
  createdAt: string;
  worktree: WorktreeIdentity;
  frame: Frame;
  result: Finding;
  sourceDigests: SourceDigests;
  sanitizedOnly?: boolean;
};

export type CollectionCheck = {
  id: number;
  workspaceId: string;
  authGeneration: number;
  via: CheckVia;
  state: CheckState;
  reason: string | null;
  checkedAt: string;
  lastReviewId: number | null;
  worktree: WorktreeIdentity | null;
  sourceFingerprint: string | null;
};

export type WorkspaceRecord = {
  workspaceId: string;
  workspaceKind: WorkspaceKind;
  sourceClass: SourceClass;
  projectProfile: ProjectProfile | null;
  projectScope: ProjectScopeConfig | null;
  label: string;
  rootPath: string;
  realRootPath: string;
  authGeneration: number;
  scopeVersion: string;
  paused: boolean;
  revoked: boolean;
  reauthRequired: boolean;
  retainSanitized: boolean;
  notificationsEnabled: boolean;
  pollIntervalMs: number | null;
  createdAt: string;
  updatedAt: string;
  lastSignalAt: string | null;
  lastSuccessCheckAt: string | null;
  lastReviewAt: string | null;
  lastCheckState: CheckState | 'idle' | 'revoked' | 'paused' | 'reauth_required';
  lastCheckReason: string | null;
  lastWorktree: WorktreeIdentity | null;
};

export type DecisionKind = 'accept' | 'reverify' | 'reject';

export type DecisionDraft = {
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
};

export type DecisionRecord = {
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
};

export type SnapshotDiff = {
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
  beforeTiming: Finding['timing'] | null;
  afterTiming: Finding['timing'];
  comparisonChanged: boolean;
  beforeComparison: Finding['comparison'] | null;
  afterComparison: Finding['comparison'];
  addedRuns: string[];
  removedRuns: string[];
  newMissing: string[];
  resolvedMissing: string[];
  newFailures: string[];
  newCollisions: string[];
  newGaps: string[];
  historicalConflictAppeared: boolean;
  historicalConflictPersisted: boolean;
  actionChanged: boolean;
  beforeAction: string | null;
  afterAction: string;
  summaryLines: string[];
};

export type BackupManifest = {
  schemaVersion: number;
  evaluatorVersion: string;
  appVersion: string;
  electronVersion: string | null;
  nodeVersion: string;
  sqliteVersion: string;
  journalMode: string;
  createdAt: string;
  verifiedAt: string;
  backupFile: string;
  dbSha256: string;
  workspaceCount: number;
  reviewCount: number;
  decisionCount: number;
  historicalDisputeCount: number;
  projectSnapshotCount?: number;
  projectConfirmationCount?: number;
  integrityCheck: string;
};

export type BackupListItem = {
  backupPath: string;
  manifestPath: string;
  manifest: BackupManifest;
  valid: boolean;
  reason: string | null;
};

export type BackupStatus = {
  verified: boolean;
  lastVerifiedAt: string | null;
  lastBackupPath: string | null;
  lastManifestPath: string | null;
  lastBackupSha256: string | null;
  verificationError?: string | null;
};

export type ReconcileResult = {
  workspaceId: string;
  authGeneration: number;
  via: CheckVia;
  state: CheckState;
  reason: string | null;
  added: boolean;
  discardedStaleGeneration: boolean;
  check: CollectionCheck | null;
  lastReview: ReviewSnapshot | null;
  lastProjectSnapshot?: ProjectSnapshot | null;
};

export type CommitDecisionResult =
  | {
      ok: true;
      decision: DecisionRecord;
    }
  | {
      ok: false;
      code:
        | 'backup_required'
        | 'workspace_not_found'
        | 'workspace_revoked'
        | 'workspace_paused'
        | 'reauth_required'
        | 'source_unreadable'
        | 'stale_generation'
        | 'new_review_detected'
        | 'worktree_changed'
        | 'decision_version_conflict'
        | 'invalid_draft';
      message: string;
      preservedDraft: DecisionDraft | null;
      latestReview: ReviewSnapshot | null;
      diff: SnapshotDiff | null;
    };

export type EvidenceFileView = {
  workspaceId: string;
  relativePath: string;
  readable: boolean;
  sha256: string | null;
  sizeBytes: number | null;
  contentPreview: string | null;
  truncated: boolean;
  reason: string | null;
};

export type WorkspaceSummary = {
  workspace: WorkspaceRecord;
  latestReview: ReviewSnapshot | null;
  latestProjectSnapshot: ProjectSnapshot | null;
  latestWorktreeSnapshot?: ProjectWorktreeSnapshot | null;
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
};

export type RuntimeHealth = {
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
  backup: BackupStatus;
};

export type AppStatePayload = {
  runtime: RuntimeHealth;
  workspaces: WorkspaceSummary[];
};

// ============================
// P2.1-B: Worktrees, Tasks & Deliveries
// ============================

export type WorkflowMode =
  | 'main_single_writer'
  | 'short_task_branch'
  | 'direct_doc_edit'
  | 'special_agreement'
  | 'unspecified';

export type EpistemicLevel =
  | 'machine_measured'
  | 'project_record'
  | 'user_specified'
  | 'revocable_suggestion'
  | 'unknown'
  | 'conflict';

export type WorktreeRoleHint = 'formal_writer' | 'readonly_verifier' | 'mainline_ref' | 'other';

export type DeliveryPackageType = 'release' | 'test_build' | 'code_only' | 'other';

export type DeliveryArtifactRole =
  | 'release_exe'
  | 'release_asar'
  | 'test_exe'
  | 'test_asar'
  | 'binary'
  | 'library'
  | 'doc'
  | 'other';

export type TaskBindingAction =
  | 'bind_commit_only'
  | 'track_round_here'
  | 'new_local_task'
  | 'discussion_only'
  | 'defer_binding'
  | 'split_task'
  | 'correct_binding'
  | 'undo_binding';

export type AuthorizedWorktreeEntry = {
  worktreeKey: string;
  alias: string;
  rootPath: string;
  realRootPath: string;
  expectedRepoInstanceId: string | null;
  expectedAdminId: string | null;
  roleHint: WorktreeRoleHint;
  allowContentRead: boolean;
  allowDeliveryFiles: boolean;
  reauthRequired?: boolean;
  authorizedAt: string;
};

export type ManualDeliveryFileSpec = {
  id: string;
  label: string;
  relativePath: string;
  packageType: DeliveryPackageType;
  role: DeliveryArtifactRole;
  expectedSha256: string | null;
  worktreeKey: string | null;
  notes: string;
};

export type RemoteVerificationReceipt = {
  id: string;
  source: string;
  remoteName: string;
  targetRef: string;
  fullOid: string;
  verifiedAt: string;
  note: string;
};

export type ProjectWorktreeConfig = {
  workspaceId: string;
  allowWorktreeRegistry: boolean;
  allowWorktreeHistory: boolean;
  allowDeliveryFiles: boolean;
  historyLimit: number;
  mainlineRef: string;
  workflowMode: WorkflowMode;
  formalBasisWorktreeKey: string | null;
  viewingWorktreeKey: string | null;
  authorizedWorktrees: AuthorizedWorktreeEntry[];
  deliveryManifestPaths: string[];
  manualDeliveryFiles: ManualDeliveryFileSpec[];
  remoteReceipts: RemoteVerificationReceipt[];
  updatedAt: string;
};

export type WorktreeRegistryEntry = {
  adminId: string;
  isMainWorktree: boolean;
  isPrimaryWorkspace: boolean;
  registeredPath: string;
  suggestedAlias: string;
  headRef: string | null;
  headBranch: string | null;
  headOid: string | null;
  detached: boolean;
  locked: boolean;
  alreadyAuthorized: boolean;
  authorizedWorktreeKey: string | null;
  registryNote: string;
};

export type WorktreeRegistryPreview = {
  workspaceId: string;
  isGitRepo: boolean;
  gitAuthorized: boolean;
  repoInstanceId: string | null;
  commonDirHint: string | null;
  primaryAdminId: string | null;
  entries: WorktreeRegistryEntry[];
  uncheckedOutBranches: { branch: string; oid: string | null }[];
  detectedWorkflowMode: WorkflowMode;
  detectedWorkflowReason: string;
  privacyBoundaryNotes: string[];
  fallbackManualPickReason: string | null;
  error: string | null;
};

export type CommitComparison = {
  repoInstanceId: string;
  baseLabel: string;
  baseRef: string;
  baseOid: string | null;
  targetLabel: string;
  targetRef: string;
  targetOid: string | null;
  mainOnlyCount: number | null;
  targetOnlyCount: number | null;
  directionSummary: string;
  mainContainsTarget: boolean | null;
  targetContainsMain: boolean | null;
  canFastForwardMainToTarget: boolean | null;
  diverged: boolean;
  noCommonHistory: boolean;
  shallowHistory: boolean;
  commonAncestorOid: string | null;
  sameTreeAsBase: boolean | null;
  scopedTrees: {
    subpath: string;
    baseTree: string | null;
    targetTree: string | null;
    sameTree: boolean | null;
  }[];
  note: string;
  error: string | null;
};

export type WorktreeWorkingCopy = {
  known: boolean;
  clean: boolean | null;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  conflictedPaths: string[];
  statusDigest: string | null;
  note: string;
};

export type WorktreeSampleState = {
  worktreeKey: string;
  alias: string;
  adminId: string | null;
  isMainWorktree: boolean;
  isPrimaryWorkspace: boolean;
  authorizationState:
    | 'authorized'
    | 'registry_only'
    | 'reauth_required'
    | 'offline'
    | 'identity_mismatch'
    | 'unsafe_config';
  repoInstanceId: string | null;
  sameRepoInstance: boolean;
  sampledAt: string;
  headOid: string | null;
  branch: string | null;
  detached: boolean;
  unbornHead: boolean;
  workingCopy: WorktreeWorkingCopy;
  backupBasis: 'committed_clean' | 'uncommitted_no_backup' | 'unknown';
  vsMainline: CommitComparison | null;
  roleHint: WorktreeRoleHint;
  error: string | null;
};

export type BoundedHistoryEntry = {
  oid: string;
  shortOid: string;
  parents: string[];
  authoredAt: string;
  subject: string;
};

export type ProjectTaskStatus =
  | 'active'
  | 'awaiting_verification'
  | 'awaiting_owner'
  | 'accepted'
  | 'accepted_limited'
  | 'paused'
  | 'discussion_only'
  | 'archived';

export type ProjectTaskRecord = {
  taskId: string;
  workspaceId: string;
  projectTaskKey: string;
  title: string;
  deliveryGoal: string;
  roundLabel: string;
  workflowMode: WorkflowMode;
  status: ProjectTaskStatus;
  formalWriterWorktreeKey: string | null;
  formalWriterTool: string | null;
  formalWriterStopped: boolean;
  stopPoints: string[];
  origin: EpistemicLevel;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
};

export type ProjectTaskBindingRecord = {
  id: number;
  workspaceId: string;
  taskId: string | null;
  action: TaskBindingAction;
  worktreeKey: string | null;
  commitOid: string | null;
  branchName: string | null;
  handoffPath: string | null;
  note: string;
  epistemicLevel: EpistemicLevel;
  active: boolean;
  supersededBy: number | null;
  createdAt: string;
  updatedAt: string;
};

export type DeliveryBuildInputs = {
  sourceCommit: string | null;
  workingTreeScope: string | null;
  config: string | null;
  dependencies: string[];
  targetPlatform: string | null;
  buildId: string | null;
  builtAt: string | null;
};

export type DeliveryArtifactSpec = {
  id: string;
  label: string;
  role: DeliveryArtifactRole;
  packageType: DeliveryPackageType;
  relativePath: string;
  expectedSha256: string | null;
  sizeBytes?: number | null;
  loadedBy?: string | null;
  historicalRetained?: boolean;
  notes?: string;
};

export type DeliveryOwnerDecision = {
  status: 'undecided' | 'accepted_limited' | 'accepted' | 'reverify' | 'rejected';
  owner: string | null;
  decidedAt: string | null;
  scopeNote: string | null;
  expiresAt: string | null;
};

export type ProjectCandidateRecord = {
  candidateId: string;
  workspaceId: string;
  taskId: string | null;
  roundLabel: string;
  candidateLabel: string;
  revisionLabel: string;
  ruleVersion: string | null;
  baselineCommit: string | null;
  frozenCodeCommit: string | null;
  workingCopyScope: string;
  integrationCommit: string | null;
  handoffCommit: string | null;
  signoffOrArchiveCommit: string | null;
  buildInputs: DeliveryBuildInputs | null;
  artifacts: DeliveryArtifactSpec[];
  ownerDecision: DeliveryOwnerDecision | null;
  createdAt: string;
  updatedAt: string;
};

export type DeliveryRunInput = {
  candidateId?: string | null;
  projectNs: string;
  sourceNs: string;
  runId: string | null;
  batchId: string | null;
  contentSha256: string;
  loadedArtifacts: string[];
  verdict: 'pass' | 'fail' | 'blocked' | 'unverified';
  method: 'direct_run' | 'material_review' | 'forwarded_report';
  forwardedBy: string[];
  worktreeReusePermitted: boolean;
  scopeNote: string;
};

export type DeliveryRunRecord = {
  id: number;
  workspaceId: string;
  candidateId: string | null;
  projectNs: string;
  sourceNs: string;
  runId: string | null;
  batchId: string | null;
  contentSha256: string;
  loadedArtifacts: string[];
  verdict: 'pass' | 'fail' | 'blocked' | 'unverified';
  method: 'direct_run' | 'material_review' | 'forwarded_report';
  forwardedBy: string[];
  importCount: number;
  worktreeReusePermitted: boolean;
  scopeNote: string;
  conflictFlag: boolean;
  conflictDetail: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DeliveryArtifactDiskCheck = {
  worktreeKey: string;
  worktreeAlias: string;
  status:
    | 'matched'
    | 'missing_at_path'
    | 'hash_mismatch'
    | 'unauthorized_worktree'
    | 'delivery_unpermitted'
    | 'unstable_mid_read'
    | 'read_error';
  actualSha256: string | null;
  sizeBytes: number | null;
  mtimeIso: string | null;
  sampledAt: string;
  reason: string | null;
};

export type DeliveryArtifactVerification = {
  artifact: DeliveryArtifactSpec;
  sourceOrigin: string;
  sourceClaimSummary: string;
  diskChecks: DeliveryArtifactDiskCheck[];
  matchedWorktreeKeys: string[];
  coverageNote: string;
  loadedRecordStatus: 'verified' | 'matched' | 'mismatch' | 'unrecorded';
  loadedRecordDetail: string;
  reviewStatus: 'verified' | 'mismatch' | 'missing_in_authorized_trees' | 'unverified_gap';
  gaps: string[];
};

export type DeliveryStatusAxes = {
  versionComparison: { status: string; detail: string; epistemic: EpistemicLevel };
  ownerDecision: {
    status: DeliveryOwnerDecision['status'] | 'expired' | 'invalid_expiry';
    detail: string;
    epistemic: EpistemicLevel;
  };
  mainlineInclusion: {
    status: 'included_in_main' | 'not_in_main' | 'same_tree_different_commit' | 'unknown';
    detail: string;
    epistemic: EpistemicLevel;
  };
  remoteVerification: {
    status: 'verified_by_receipt' | 'receipt_stale' | 'not_checked_offline';
    detail: string;
    receiptId: string | null;
    epistemic: EpistemicLevel;
  };
  releaseStatus: {
    status: 'published_recorded' | 'not_published' | 'unknown';
    detail: string;
    epistemic: EpistemicLevel;
  };
  recoverableBackup: {
    status: 'verified_local_backup' | 'committed_in_git' | 'uncommitted_no_backup' | 'missing_source';
    detail: string;
    epistemic: EpistemicLevel;
  };
};

export type DeliveredVsNowComparison = {
  candidateId: string;
  candidateLabel: string;
  deliveredCommit: string | null;
  currentCommit: string | null;
  branchAdvancedBy: number | null;
  historyRewritten: boolean;
  codeTreeUnchanged: boolean | null;
  worktreeDirtyNow: boolean | null;
  artifactDriftCount: number;
  summary: string;
};

export type SanitizedHandoffLocator = {
  projectLabel: string;
  taskKey: string | null;
  roundLabel: string | null;
  candidateLabel: string | null;
  revisionLabel: string | null;
  fullCommitOid: string | null;
  worktreeAlias: string | null;
  packageType: DeliveryPackageType | 'none';
  verifiedDigests: {
    label: string;
    packageType: DeliveryPackageType;
    sha256Prefix: string;
    worktreeAlias: string;
  }[];
  gaps: string[];
  previewText: string;
};

export type ReverseFileLookupResult = {
  worktreeKey: string;
  worktreeAlias: string;
  relativePath: string;
  readable: boolean;
  actualSha256: string | null;
  sizeBytes: number | null;
  reason: string | null;
  matches: {
    source: string;
    candidateLabel: string;
    packageType: DeliveryPackageType;
    role: DeliveryArtifactRole;
    expectedPath: string;
    pathMatches: boolean;
    runsSummary: string;
    decisionSummary: string;
    receiptSummary: string;
  }[];
  samePathHashCollisions: {
    source: string;
    candidateLabel: string;
    expectedSha256: string;
    actualSha256: string;
  }[];
  unmatchedNote: string | null;
};

export type WorktreeRelationRecord = {
  sourceId: string;
  targetId: string;
  relationType: string;
  epistemic: EpistemicLevel;
  evidenceLocator: string;
  sourceVersion: string | null;
  permissionDependency: string;
  verified: boolean;
  note: string;
};

export type ProjectWorktreeOverview = {
  sampledAt: string;
  evaluatorVersion: string;
  repoInstanceId: string | null;
  workflowMode: WorkflowMode;
  workflowReason: string;
  mainlineRef: string;
  mainlineOid: string | null;
  viewingWorktreeKey: string;
  formalBasisWorktreeKey: string;
  primarySummary: {
    viewingLocationLabel: string;
    formalWriterLabel: string;
    formalWriterWorktreeKey: string | null;
    formalWriterConflict: string | null;
    recommendedVerifyCodeOid: string | null;
    recommendedVerifyPackage: {
      packageType: DeliveryPackageType | 'none';
      worktreeKey: string | null;
      worktreeAlias: string | null;
      label: string;
      basis: string;
      unverifiedGaps: string[];
    };
    uncommittedWithoutBackupCount: number;
    uncommittedSummary: string;
    relativeToMainlineSummary: string;
    latestDeliverySummary: string;
    minimalGaps: string[];
    nextUserDecisions: string[];
  };
  worktrees: WorktreeSampleState[];
  uncheckedOutBranches: { branch: string; oid: string | null }[];
  statusAxes: DeliveryStatusAxes;
  deliveredVsNow: DeliveredVsNowComparison | null;
  deliveries: DeliveryArtifactVerification[];
  deliveryByPackageType: {
    release: DeliveryArtifactVerification[];
    testBuild: DeliveryArtifactVerification[];
    other: DeliveryArtifactVerification[];
  };
  runsSummary: {
    uniqueRunCount: number;
    totalForwardCount: number;
    conflictCount: number;
    missingIdentityCount: number;
    unpermittedCrossTreeCount: number;
    runs: DeliveryRunRecord[];
  };
  tasks: ProjectTaskRecord[];
  bindings: ProjectTaskBindingRecord[];
  candidates: ProjectCandidateRecord[];
  relations: WorktreeRelationRecord[];
  cluesOnly: { kind: string; text: string; note: string }[];
  gaps: {
    id: string;
    severity: 'info' | 'warn' | 'blocker';
    title: string;
    reason: string;
    epistemic: EpistemicLevel;
    minimalAction: string;
  }[];
  handoffLocator: SanitizedHandoffLocator;
  history: {
    authorized: boolean;
    limit: number;
    truncated: boolean;
    shallow: boolean;
    commits: BoundedHistoryEntry[];
  };
  permissionsSnapshot: {
    allowGit: boolean;
    allowWorktreeRegistry: boolean;
    allowWorktreeHistory: boolean;
    allowDeliveryFiles: boolean;
    authorizedWorktreeCount: number;
  };
};

export type ProjectWorktreeSnapshot = {
  id: number;
  workspaceId: string;
  authGeneration: number;
  fingerprint: string;
  via: CheckVia;
  evaluatorVersion: string;
  createdAt: string;
  overview: ProjectWorktreeOverview;
  sanitizedOnly?: boolean;
};
