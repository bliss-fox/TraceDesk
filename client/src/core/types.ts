export const SCHEMA_VERSION = 1;
export const EVALUATOR_VERSION = 'p1-eval-v1';
export const SCOPE_VERSION = 'p1-scope-v1';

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
  latestCheck: CollectionCheck | null;
  reviewCount: number;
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
