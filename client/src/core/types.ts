export const SCHEMA_VERSION = 2;
export const EVALUATOR_VERSION = 'p1-eval-v1';
export const PROJECT_EVALUATOR_VERSION = 'p2.1a-eval-v1';
export const SCOPE_VERSION = 'p1-scope-v1';
export const PROJECT_SCOPE_VERSION = 'p2.1a-scope-v1';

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
