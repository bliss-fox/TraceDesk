// Shared type contracts used across core, worker, main, preload, and renderer.
// Pure declaration file (.d.ts) so zero runtime JS is emitted and CJS/ESM builds stay cleanly separated.

export type ManualMappingRole = 'status' | 'tasks' | 'next_step' | 'stop_points' | 'evidence';

export type ManualDocMapping = {
  relativePath: string;
  sectionHeading: string | null;
  role: ManualMappingRole;
};

export type ProjectScopeConfig = {
  allowedPaths: string[];
  manualMappings: ManualDocMapping[];
  allowGit: boolean;
  allowRetainHistory: boolean;
};

export type DocHeadingInfo = {
  level: number;
  title: string;
  line: number;
};

export type CandidateDocInfo = {
  relativePath: string;
  exists: boolean;
  sizeBytes: number;
  headings: DocHeadingInfo[];
  recommended: boolean;
  purpose: string;
};

export type ProjectScopePreview = {
  rootPath: string;
  realRootPath: string;
  suggestedLabel: string;
  directoryHint: string;
  hasGitMarker: boolean;
  availableDocs: CandidateDocInfo[];
  proposedAllowedPaths: string[];
  defaultAllowGit: boolean;
  defaultAllowRetainHistory: boolean;
};

export type GitDirtyFileStatus = 'staged' | 'unstaged' | 'both' | 'untracked' | 'conflicted' | 'renamed';

export type GitDirtyFile = {
  path: string;
  originalPath?: string | null;
  code: string;
  status: GitDirtyFileStatus;
};

export type WorktreeIdentity = {
  isGitRepo: boolean;
  gitAvailable: boolean;
  worktreeRoot: string | null;
  gitDir: string | null;
  head: string | null;
  branch: string | null;
  detached: boolean;
  upstreamRef: string | null;
  aheadCount: number | null;
  behindCount: number | null;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  dirtyFiles: GitDirtyFile[];
  dirtyFilesTruncated: boolean;
  statusDigest: string;
  error: string | null;
};

export type LinkedWorktreeInfo = {
  adminId: string;
  path: string;
  exists: boolean;
  isMain: boolean;
  isCurrent: boolean;
  branch: string | null;
  headOid: string | null;
  shortHead: string | null;
  detached: boolean;
  locked: boolean;
  dirty: boolean | null;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  aheadOfMain: number | null;
  behindMain: number | null;
  note: string | null;
};

export type LocalBranchInfo = {
  branch: string;
  oid: string | null;
  shortOid: string | null;
  checkedOut: boolean;
};

export type CommitHistoryEntry = {
  oid: string;
  shortOid: string;
  parents: string[];
  authoredAt: string;
  authorName: string;
  subject: string;
};

export type GitPatchFile = {
  path: string;
  oldPath: string | null;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  addedLines: number;
  removedLines: number;
  binary: boolean;
  hunks: DiffHunk[];
  note: string | null;
};

export type GitPatchView = {
  mode: 'commit' | 'dirty_file';
  title: string;
  subtitle: string;
  oid: string | null;
  shortOid: string | null;
  authorName: string | null;
  authoredAt: string | null;
  body: string;
  files: GitPatchFile[];
  totalAdded: number;
  totalRemoved: number;
  truncated: boolean;
  rawPatch: string;
  error: string | null;
};

export type RepoGitOverview = {
  isGitRepo: boolean;
  gitAuthorized: boolean;
  mainlineBranch: string | null;
  worktrees: LinkedWorktreeInfo[];
  uncheckedOutBranches: LocalBranchInfo[];
  commits: CommitHistoryEntry[];
  commitsTruncated: boolean;
  shallow: boolean;
  error: string | null;
};

export type EvidenceCitation = {
  relativePath: string;
  locator: string;
  lineStart: number | null;
  lineEnd: number | null;
  excerpt: string;
  fileSha256: string | null;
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

export type AnalyzedDocSummary = {
  relativePath: string;
  title: string;
  lineCount: number;
  sizeBytes: number;
  sha256: string | null;
  headings: DocHeadingInfo[];
  checklistTotal: number;
  checklistDone: number;
  excerpt: string;
};

export type DocChecklistItem = {
  id: string;
  relativePath: string;
  sectionTitle: string;
  line: number;
  checked: boolean;
  text: string;
  citation: EvidenceCitation;
};

export type MappedSectionExtract = {
  role: ManualMappingRole;
  relativePath: string;
  sectionTitle: string;
  autoDetected: boolean;
  items: string[];
  excerpt: string;
  citation: EvidenceCitation;
};

export type ProjectGapKind = 'missing_file' | 'read_failure' | 'unclosed_fence' | 'git_error' | 'dirty_worktree';

export type ProjectGapItem = {
  kind: ProjectGapKind;
  severity: 'error' | 'warn' | 'info';
  title: string;
  detail: string;
  relativePath?: string | null;
};

export type ProjectOverview = {
  projectName: string;
  analyzedAt: string;
  trackedFiles: CapturedFileMeta[];
  docs: AnalyzedDocSummary[];
  checklists: DocChecklistItem[];
  mappedSections: MappedSectionExtract[];
  gaps: ProjectGapItem[];
  checklistTotal: number;
  checklistDone: number;
  hasErrors: boolean;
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
};

export type DiffLineType = 'context' | 'add' | 'del';

export type DiffLine = {
  type: DiffLineType;
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type DiffHunk = {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
};

export type FileDiffSideStatus = 'readable' | 'missing' | 'excluded' | 'unreadable' | 'ambiguous';

export type FileDiffChangeType = 'added' | 'modified' | 'removed' | 'excluded' | 'unreadable' | 'ambiguous';

export type FileTextDiff = {
  relativePath: string;
  changeType: FileDiffChangeType;
  beforeStatus?: FileDiffSideStatus;
  afterStatus?: FileDiffSideStatus;
  afterErrorCode?: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
  addedLines: number;
  removedLines: number;
  truncated: boolean;
  note: string | null;
  hunks: DiffHunk[];
};

export type SnapshotDiffResult = {
  beforeSnapshotId: number | null;
  afterSnapshotId: number | null; // null when comparing against live working copy
  comparingWithLive: boolean;
  beforeLabel: string;
  afterLabel: string;
  beforeHead: string | null;
  afterHead: string | null;
  beforeBranch: string | null;
  afterBranch: string | null;
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  excludedCount: number;
  unreadableCount: number;
  ambiguousCount: number;
  files: FileTextDiff[];
};

export type EvidenceUnavailableReason =
  | 'path_not_authorized'
  | 'missing_snapshot_digest'
  | 'digest_mismatch'
  | 'live_unreadable'
  | 'history_retention_disabled'
  | 'blob_integrity_mismatch';

export type ProjectEvidenceView = {
  workspaceId: string;
  snapshotId: number;
  snapshotCreatedAt: string;
  relativePath: string;
  locator: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  snapshotSha256: string | null;
  currentSha256: string | null;
  changedSinceSnapshot: boolean;
  sourceKind: 'snapshot_blob' | 'live_verified' | 'unavailable';
  unavailableReason?: EvidenceUnavailableReason | null;
  content: string | null;
  warning: string | null;
};

export type CheckVia = 'start' | 'watch' | 'timer' | 'manual';
export type CheckState = 'readable' | 'unknown';

export type CollectionCheck = {
  id: number;
  workspaceId: string;
  via: CheckVia;
  state: CheckState;
  reason: string | null;
  checkedAt: string;
  snapshotId: number | null;
  sourceFingerprint: string | null;
};

export type WorkspaceRecord = {
  workspaceId: string;
  label: string;
  rootPath: string;
  realRootPath: string;
  authGeneration: number;
  pinned: boolean;
  paused: boolean;
  notificationsEnabled: boolean;
  pollIntervalMs: number | null;
  projectScope: ProjectScopeConfig;
  createdAt: string;
  updatedAt: string;
  lastSignalAt: string | null;
  lastSuccessCheckAt: string | null;
  lastSnapshotAt: string | null;
  lastCheckState: 'idle' | 'readable' | 'unknown';
  lastCheckReason: string | null;
  lastWorktree: WorktreeIdentity | null;
};

export type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'archived';
export type TaskPriority = 'low' | 'normal' | 'high';

export type TaskRecord = {
  taskId: string;
  workspaceId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  branchName: string | null;
  commitOid: string | null;
  sourceFile: string | null;
  sourceLine: number | null;
  createdAt: string;
  updatedAt: string;
};

export type DecisionStatus = 'active' | 'needs_revisit' | 'superseded';

export type DecisionRecord = {
  decisionId: string;
  workspaceId: string;
  title: string;
  rationale: string;
  alternativesRejected: string;
  constraints: string;
  status: DecisionStatus;
  linkedFiles: string[];
  linkedCommit: string | null;
  baselineDigests: Record<string, string | null>;
  baselineSnapshotIds: Record<string, number | null>;
  revisitReason: string | null;
  revisitSnapshotId: number | null;
  revisitBaselineSnapshotIds: Record<string, number | null>;
  revisitBaselineDigests: Record<string, string | null>;
  revisitTriggerDigests: Record<string, string | null>;
  changedLinkedFiles: string[];
  lastAcknowledgedAt: string | null;
  lastAcknowledgementReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DecisionAcknowledgementRecord = {
  id: number;
  workspaceId: string;
  decisionId: string;
  action: 'reconfirm' | 'supersede';
  reason: string;
  previousStatus: DecisionStatus;
  newStatus: DecisionStatus;
  baselineDigests: Record<string, string | null>;
  revisitSnapshotId: number | null;
  createdAt: string;
};

export type DecisionFileReviewView = {
  workspaceId: string;
  decisionId: string;
  decisionTitle: string;
  decisionStatus: DecisionStatus;
  relativePath: string;
  baselineSnapshotId: number | null;
  triggerSnapshotId: number | null;
  baselineSha256: string | null;
  triggerSha256: string | null;
  currentSha256: string | null;
  baselineTextAvailable: boolean;
  triggerTextAvailable: boolean;
  missingSides: Array<'baseline' | 'trigger'>;
  reason: string | null;
  diff: SnapshotDiffResult | null;
  liveGitDirty: boolean;
};

export type PruneSnapshotsResult = {
  deletedCount: number;
  remainingCount: number;
  extraProtectedCount: number;
  protectedSnapshotIds: number[];
};

export type RunVerdict = 'pass' | 'fail' | 'partial';

export type VerificationRunRecord = {
  runId: string;
  workspaceId: string;
  title: string;
  verdict: RunVerdict;
  command: string;
  commitOid: string | null;
  branchName: string | null;
  artifactRef: string;
  outputExcerpt: string;
  conclusion: string;
  isCounterexample: boolean;
  relatedDecisionId: string | null;
  resolvedByRunId: string | null;
  createdAt: string;
};

export type RunLinkRepairReason =
  | 'target_missing'
  | 'target_not_pass'
  | 'self_reference'
  | 'non_fail_source'
  | 'cross_workspace_target';

export type RunLinkRepairRecord = {
  id: number;
  workspaceId: string;
  runId: string;
  invalidResolvedByRunId: string;
  reason: RunLinkRepairReason;
  repairedAt: string;
};

export type LegacyVerdict = 'pass' | 'fail' | 'blocked' | 'unverified';

export type LegacyCandidateArchiveRecord = {
  archiveId: string;
  workspaceId: string;
  candidateId: string;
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
  buildInputs: Record<string, unknown> | null;
  artifacts: Array<Record<string, unknown>>;
  ownerDecision: Record<string, unknown> | null;
  sourceSchemaVersion: number;
  archivedAt: string;
  originalCreatedAt: string;
  originalUpdatedAt: string;
};

export type LegacyRunArchiveRecord = {
  archiveId: string;
  workspaceId: string;
  sourceTable: string;
  originalRowId: number | null;
  candidateId: string | null;
  candidateLabel: string | null;
  revisionLabel: string | null;
  projectNs: string;
  sourceNs: string;
  runId: string | null;
  batchId: string | null;
  contentSha256: string;
  loadedArtifacts: string[];
  originalVerdict: LegacyVerdict;
  method: string;
  forwardedBy: string[];
  importCount: number;
  worktreeReusePermitted: boolean;
  scopeNote: string;
  conflictFlag: boolean;
  conflictDetail: string | null;
  sourceSchemaVersion: number;
  archivedAt: string;
  originalCreatedAt: string;
  originalUpdatedAt: string;
};

export type LegacyArchiveBundle = {
  candidates: LegacyCandidateArchiveRecord[];
  runs: LegacyRunArchiveRecord[];
};

export type LegacyEvidenceImportProjectPreview = {
  sourceWorkspaceId: string;
  targetWorkspaceId: string | null;
  label: string;
  realRootPath: string;
  identityConfirmed: boolean;
  mismatchReason: string | null;
  missingCandidateCount: number;
  existingCandidateCount: number;
  missingRunCount: number;
  existingRunCount: number;
};

export type LegacyEvidenceImportPreview = {
  ok: boolean;
  reason: string | null;
  sourceSchemaVersion: number | null;
  projects: LegacyEvidenceImportProjectPreview[];
  totalMissingCandidates: number;
  totalMissingRuns: number;
  totalExistingCandidates: number;
  totalExistingRuns: number;
};

export type LegacyEvidenceImportResult = {
  ok: boolean;
  reason: string | null;
  importedCandidates: number;
  importedRuns: number;
  skippedExistingCandidates: number;
  skippedExistingRuns: number;
  skippedUnmatchedProjects: number;
};

export type WorkspaceSummary = {
  workspace: WorkspaceRecord;
  latestSnapshot: ProjectSnapshot | null;
  snapshotCount: number;
  openTaskCount: number;
  inProgressTaskCount: number;
  blockedTaskCount: number;
  totalTaskCount: number;
  activeDecisionCount: number;
  revisitDecisionCount: number;
  unresolvedFailCount: number;
  totalRunCount: number;
  latestRun: VerificationRunRecord | null;
  legacyArchivedCandidateCount: number;
  legacyArchivedRunCount: number;
  legacyArchivedFailCount: number;
  legacyArchivedBlockedCount: number;
  legacyArchivedUnverifiedCount: number;
  needsAttention: boolean;
};

export type WindowBoundsSetting = {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
};

export type AppPreferences = {
  defaultPollIntervalMs: number;
  desktopNotificationsEnabled: boolean;
  theme: 'system' | 'light' | 'dark';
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
  snapshotCount: number;
  taskCount: number;
  decisionCount: number;
  runCount: number;
  legacyCandidateCount?: number;
  legacyRunCount?: number;
  runLinkRepairCount?: number;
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
};

export type RuntimeHealth = {
  appVersion: string;
  electronVersion: string | null;
  nodeVersion: string;
  chromeVersion: string | null;
  sqliteVersion: string | null;
  journalMode: string | null;
  dbSizeBytes: number | null;
  schemaVersion: number;
  mainPid: number;
  workerPid: number | null;
  workerState: 'starting' | 'ready' | 'restarting' | 'degraded';
  workerRestartCount: number;
  workerLastError: string | null;
  windowOpen: boolean;
  backup: BackupStatus;
  preferences: AppPreferences;
};

export type GlobalSearchHitKind =
  | 'workspace'
  | 'decision'
  | 'run'
  | 'task'
  | 'doc'
  | 'legacy_candidate'
  | 'legacy_run';

export type GlobalSearchHit = {
  kind: GlobalSearchHitKind;
  workspaceId: string;
  workspaceLabel: string;
  targetTab: 'overview' | 'tasks' | 'memory' | 'diff';
  itemId: string | null;
  title: string;
  subtitle: string;
  snippet: string;
  badge: string;
  severity: 'normal' | 'warn' | 'error';
  snapshotId: number | null;
  relativePath: string | null;
  lineStart: number | null;
};

export type AttentionFeedKind = 'revisit_decision' | 'unresolved_fail' | 'blocked_task' | 'check_error';

export type AttentionFeedItem = {
  kind: AttentionFeedKind;
  workspaceId: string;
  workspaceLabel: string;
  targetTab: 'overview' | 'tasks' | 'memory';
  itemId: string | null;
  title: string;
  detail: string;
  severity: 'warn' | 'error';
  updatedAt: string;
};

export type AppStatePayload = {
  runtime: RuntimeHealth;
  workspaces: WorkspaceSummary[];
  attentionFeed: AttentionFeedItem[];
};

export type ReconcileResult = {
  workspaceId: string;
  via: CheckVia;
  state: CheckState;
  reason: string | null;
  snapshotAdded: boolean;
  decisionsFlaggedForRevisit: number;
  check: CollectionCheck | null;
  latestSnapshot: ProjectSnapshot | null;
};

export type HandoffExportOptions = {
  includeRecentCommits?: boolean;
  includeResolvedRuns?: boolean;
  includeDoneTasks?: boolean;
};

export type GlobalDigestOptions = {
  includeCleanRepos?: boolean;
  includeDoneTasks?: boolean;
};

export type NavigateEventPayload = {
  workspaceId: string | null;
  targetTab?: 'overview' | 'diff' | 'tasks' | 'memory' | 'scope';
  itemId?: string | null;
};

export type TraceDeskApi = {
  getState: () => Promise<AppStatePayload>;
  onStateUpdated: (listener: (state: AppStatePayload) => void) => () => void;
  onNavigate: (listener: (payload: NavigateEventPayload) => void) => () => void;

  // Project lifecycle
  pickFolderForPreview: () => Promise<{ canceled: boolean; previewToken?: string; preview?: ProjectScopePreview }>;
  previewProjectScope: (workspaceId: string) => Promise<ProjectScopePreview>;
  addProject: (input: {
    previewToken: string;
    label: string;
    allowedPaths: string[];
    manualMappings?: ManualDocMapping[];
    allowGit: boolean;
    allowRetainHistory: boolean;
  }) => Promise<{ workspace: WorkspaceRecord; initialReconcile: ReconcileResult }>;
  updateProjectScope: (input: {
    workspaceId: string;
    allowedPaths?: string[];
    manualMappings?: ManualDocMapping[];
    allowGit?: boolean;
    allowRetainHistory?: boolean;
    notificationsEnabled?: boolean;
    pollIntervalMs?: number | null;
  }) => Promise<{ workspace: WorkspaceRecord; reconcile: ReconcileResult | null }>;
  renameWorkspace: (workspaceId: string, label: string) => Promise<WorkspaceRecord>;
  pinWorkspace: (workspaceId: string, pinned: boolean) => Promise<WorkspaceRecord>;
  setPaused: (workspaceId: string, paused: boolean) => Promise<WorkspaceRecord>;
  removeWorkspace: (workspaceId: string) => Promise<{ ok: boolean }>;
  reconcileNow: (workspaceId: string) => Promise<ReconcileResult>;
  reconcileAll: () => Promise<ReconcileResult[]>;

  // Snapshots, diffs, evidence, git worktrees & commits
  listSnapshots: (workspaceId: string) => Promise<ProjectSnapshot[]>;
  pruneSnapshots: (workspaceId: string, keepLatest?: number) => Promise<PruneSnapshotsResult>;
  listChecks: (workspaceId: string) => Promise<CollectionCheck[]>;
  diffSnapshots: (input: {
    workspaceId: string;
    beforeSnapshotId: number | null;
    afterSnapshotId: number | null;
    compareLive?: boolean;
  }) => Promise<SnapshotDiffResult>;
  getDecisionFileReview: (input: {
    workspaceId: string;
    decisionId: string;
    relativePath: string;
  }) => Promise<DecisionFileReviewView>;
  getEvidence: (input: {
    workspaceId: string;
    snapshotId: number;
    relativePath: string;
    locator?: string | null;
    lineStart?: number | null;
    lineEnd?: number | null;
  }) => Promise<ProjectEvidenceView>;
  getRepoGitOverview: (workspaceId: string, commitLimit?: number) => Promise<RepoGitOverview>;
  getCommitDiff: (workspaceId: string, oid: string) => Promise<GitPatchView>;
  getDirtyFileDiff: (workspaceId: string, relativePath: string) => Promise<GitPatchView>;
  searchGlobal: (query: string, limit?: number) => Promise<GlobalSearchHit[]>;

  // Tasks
  listTasks: (workspaceId: string) => Promise<TaskRecord[]>;
  createTask: (input: {
    workspaceId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchName?: string | null;
    commitOid?: string | null;
    sourceFile?: string | null;
    sourceLine?: number | null;
  }) => Promise<TaskRecord>;
  updateTask: (input: {
    workspaceId: string;
    taskId: string;
    title?: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    branchName?: string | null;
    commitOid?: string | null;
  }) => Promise<TaskRecord>;
  deleteTask: (workspaceId: string, taskId: string) => Promise<{ ok: boolean }>;
  importChecklistTasks: (input: {
    workspaceId: string;
    items: Array<{ title: string; sourceFile: string; sourceLine: number }>;
  }) => Promise<{ created: TaskRecord[]; skippedCount: number }>;

  // Engineering decisions
  listDecisions: (workspaceId: string) => Promise<DecisionRecord[]>;
  createDecision: (input: {
    workspaceId: string;
    title: string;
    rationale: string;
    alternativesRejected?: string;
    constraints?: string;
    linkedFiles?: string[];
    linkedCommit?: string | null;
  }) => Promise<DecisionRecord>;
  updateDecision: (input: {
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
  }) => Promise<DecisionRecord>;
  deleteDecision: (workspaceId: string, decisionId: string) => Promise<{ ok: boolean }>;

  // Verification runs, counterexamples & legacy read-only archive
  listRuns: (workspaceId: string) => Promise<VerificationRunRecord[]>;
  listRunLinkRepairs: (workspaceId: string) => Promise<RunLinkRepairRecord[]>;
  listLegacyArchive: (workspaceId: string) => Promise<LegacyArchiveBundle>;
  createRun: (input: {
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
  }) => Promise<VerificationRunRecord>;
  updateRun: (input: {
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
  }) => Promise<VerificationRunRecord>;
  markRunResolved: (input: {
    workspaceId: string;
    runId: string;
    resolvedByRunId: string | null;
  }) => Promise<VerificationRunRecord>;
  deleteRun: (workspaceId: string, runId: string) => Promise<{ ok: boolean }>;

  // Handoff brief generator
  buildHandoffBrief: (workspaceId: string, options?: HandoffExportOptions) => Promise<{ markdown: string }>;
  buildGlobalHandoffDigest: (options?: GlobalDigestOptions) => Promise<{ markdown: string }>;

  // Settings & backups
  updatePreferences: (patch: Partial<AppPreferences>) => Promise<AppPreferences>;
  createBackup: () => Promise<{ backupPath: string; manifestPath: string; manifest: BackupManifest }>;
  listBackups: () => Promise<BackupListItem[]>;
  deleteBackup: (backupFileName: string) => Promise<{ ok: boolean }>;
  openBackupDir: () => Promise<{ ok: boolean }>;
  restoreManagedBackup: (backupFileName: string) => Promise<{ ok: boolean; reason?: string }>;
  pickAndRestoreBackup: () => Promise<{ canceled?: boolean; ok?: boolean; reason?: string }>;
  restartWorker: () => Promise<AppStatePayload>;

  // Desktop OS integration
  copyText: (text: string) => Promise<{ ok: boolean }>;
  openInExplorer: (input: {
    workspaceId: string;
    relativePath?: string | null;
    worktreePath?: string | null;
  }) => Promise<{ ok: boolean }>;
  exportMarkdown: (input: { defaultFileName: string; content: string }) => Promise<{ canceled: boolean; filePath?: string }>;
};

declare global {
  interface Window {
    tracedesk: TraceDeskApi;
  }
}
