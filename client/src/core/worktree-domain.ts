import { basename } from 'node:path';
import {
  collectDeliveryRuns,
  evaluateOwnerDecision,
  evaluateRemoteVerification,
  loadDeliverySourcesFromWorktree,
  MAX_DELIVERY_MANIFEST_BYTES,
  type ParsedDeliverySource,
  verifyDeliveryArtifacts,
  type VerifyWorktreeTarget,
} from './delivery-verify.js';
import { normalizeRelativePath } from './project-scope.js';
import { readBoundedFileInScope, sha256 } from './scope.js';
import {
  clampHistoryLimit,
  compareCommitsInRepo,
  detectProjectWorkflowMode,
  getCommitAuthorIso,
  inspectAuthorizedWorktree,
  previewWorktreeRegistry,
  readBoundedCommitHistory,
  resolveCommitOidInRepo,
  resolveSafeGitDirs,
  type ResolvedGitDirs,
} from './worktree-git.js';
import {
  WORKTREE_EVALUATOR_VERSION,
  type AuthorizedWorktreeEntry,
  type BackupStatus,
  type CommitComparison,
  type DeliveredVsNowComparison,
  type DeliveryArtifactSpec,
  type DeliveryArtifactVerification,
  type DeliveryBuildInputs,
  type DeliveryPackageType,
  type DeliveryRunRecord,
  type DeliveryStatusAxes,
  type ProjectCandidateRecord,
  type ProjectSnapshot,
  type ProjectTaskBindingRecord,
  type ProjectTaskRecord,
  type ProjectWorktreeConfig,
  type ProjectWorktreeOverview,
  type RemoteVerificationReceipt,
  type SanitizedHandoffLocator,
  type WorkspaceRecord,
  type WorktreeRelationRecord,
  type WorktreeSampleState,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function scrubPrivatePaths(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'`<>|]+/g, '[local-path-redacted]')
    .replace(/[A-Za-z]:\/[^\s"'`<>|]+/g, '[local-path-redacted]')
    .replace(/\\\\[^\s"'`<>|]+/g, '[unc-path-redacted]');
}

export function defaultWorktreeConfig(workspaceId: string): ProjectWorktreeConfig {
  return {
    workspaceId,
    allowWorktreeRegistry: false,
    allowWorktreeHistory: false,
    allowDeliveryFiles: false,
    historyLimit: 80,
    mainlineRef: 'main',
    workflowMode: 'unspecified',
    formalBasisWorktreeKey: 'primary',
    viewingWorktreeKey: 'primary',
    authorizedWorktrees: [],
    deliveryManifestPaths: [],
    manualDeliveryFiles: [],
    remoteReceipts: [],
    updatedAt: nowIso(),
  };
}

function buildPrimaryEntry(ws: WorkspaceRecord, dirs: ResolvedGitDirs, config: ProjectWorktreeConfig): AuthorizedWorktreeEntry {
  const existing = config.authorizedWorktrees.find((a) => a.worktreeKey === 'primary');
  return {
    worktreeKey: 'primary',
    alias: existing?.alias || (dirs.isMainWorktree ? `主工作树 (${ws.label})` : `当前授权位置 (${ws.label})`),
    rootPath: ws.rootPath,
    realRootPath: ws.realRootPath,
    expectedRepoInstanceId: dirs.repoInstanceId,
    expectedAdminId: dirs.adminId,
    roleHint: existing?.roleHint ?? (dirs.isMainWorktree ? 'mainline_ref' : 'other'),
    allowContentRead: true,
    allowDeliveryFiles: config.allowDeliveryFiles,
    reauthRequired: ws.reauthRequired,
    authorizedAt: ws.createdAt,
  };
}

function artifactKey(art: DeliveryArtifactSpec): string {
  return JSON.stringify([art.packageType, art.relativePath.toLowerCase(), art.expectedSha256?.toLowerCase(), !!art.historicalRetained]);
}

// A union of per-file matches cannot locate a package. Intersect only the
// trees with an exact digest for every file declared by this candidate.
function locatePackage(
  currentFiles: DeliveryArtifactVerification[],
  type: 'test_build' | 'release',
  rejected: DeliveryPackageType[],
) {
  const name = type === 'test_build' ? '测试包' : '正式包';
  const files = currentFiles.filter((file) => file.artifact.packageType === type);
  // An unreadable path must not shrink the denominator of a complete package.
  if (rejected.includes(type) || rejected.includes('other')) {
    return { type, files, name, key: null, alias: null, gap: `${name}清单存在无法核对的产物路径。` };
  }
  const matches = files.map((file) => file.artifact.expectedSha256 ? file.matchedWorktreeKeys : []);
  const key = matches[0]?.find((k) => matches.every((keys) => keys.includes(k))) ?? null;
  const alias = files[0]?.diskChecks.find((check) => check.worktreeKey === key)?.worktreeAlias ?? null;
  const gap = !files.length || key ? null : matches.every((keys) => keys.length)
    ? `${name}文件分散在不同工作树，未定位到同树完整包。`
    : `${name}尚未在同一授权工作树核齐全部文件和预期摘要。`;
  return { type, files, name, key, alias, gap };
}

function chooseCompareSubpaths(ws: WorkspaceRecord): string[] {
  if (ws.projectProfile === 'tracedesk') return ['client', 'docs/CURRENT_HANDOFF.md'];
  if (ws.projectProfile === 'replaydelta') return ['experiments', 'docs/CURRENT_HANDOFF.md'];
  if (ws.projectProfile === 'genesis') return ['docs/ARCHITECTURE.md', 'docs/CURRENT_HANDOFF.md'];
  return [];
}

function primaryGitDirs(ws: WorkspaceRecord): ResolvedGitDirs {
  if (ws.projectScope?.permissions.allowGit && !ws.revoked && !ws.reauthRequired) {
    return resolveSafeGitDirs(ws.realRootPath);
  }
  return {
    isGitRepo: false, gitAvailable: false, worktreeRoot: null, gitDir: null, commonDir: null,
    repoInstanceId: null, adminId: null, isMainWorktree: false, overrideArgs: [], overrideConfigPairs: [], error: 'git_not_authorized',
  };
}

function deliveryPaths(ws: WorkspaceRecord, config: ProjectWorktreeConfig, entry: AuthorizedWorktreeEntry) {
  if (ws.revoked || ws.reauthRequired || entry.reauthRequired) return [];
  const paths = new Set(config.allowDeliveryFiles && entry.allowDeliveryFiles ? config.deliveryManifestPaths : []);
  const handoff = 'docs/CURRENT_HANDOFF.md';
  if (entry.allowContentRead && ws.projectScope?.allowedPaths.includes(handoff)) paths.add(handoff);
  return [...paths];
}

function readDeliveryBasis(ws: WorkspaceRecord, config: ProjectWorktreeConfig, basis?: AuthorizedWorktreeEntry) {
  if (!basis) {
    return {
      sources: [] as ParsedDeliverySource[],
      errors: [{ path: '正式依据', reason: '所选工作树不可用，请重新核对授权。' }],
      fileDigests: {} as Record<string, string | null>,
    };
  }
  return loadDeliverySourcesFromWorktree(basis.rootPath, basis.realRootPath, deliveryPaths(ws, config, basis));
}

function inspectEntry(
  ws: WorkspaceRecord, config: ProjectWorktreeConfig, dirs: ResolvedGitDirs, entry: AuthorizedWorktreeEntry,
  mainlineOid: string | null = null, compareSubpaths?: string[],
) {
  return inspectAuthorizedWorktree({
    entry, allowGit: Boolean(ws.projectScope?.permissions.allowGit),
    primaryRepoInstanceId: dirs.repoInstanceId, primaryRootPath: ws.realRootPath,
    primaryOverrideArgs: dirs.overrideArgs, mainlineRef: config.mainlineRef || 'main', mainlineOid,
    isPrimaryWorkspace: entry.worktreeKey === 'primary', compareSubpaths,
  });
}

// Reverse lookup reads the file at the requested location and the catalog at
// the formal basis. Check the current authorization of both before reading.
export function deliveryLookupContext(ws: WorkspaceRecord, config: ProjectWorktreeConfig, fileKey: string) {
  const dirs = primaryGitDirs(ws);
  const primary = buildPrimaryEntry(ws, dirs, config);
  const entryFor = (key: string) => key === 'primary' ? primary
    : config.authorizedWorktrees.find((entry) => entry.worktreeKey === key);
  const file = entryFor(fileKey);
  if (!file) throw new Error('authorized_worktree_not_found');
  const sample = inspectEntry(ws, config, dirs, file);
  const target: VerifyWorktreeTarget = {
    ...file, authorizationState: sample.authorizationState, headOid: sample.headOid,
  };
  if (sample.authorizationState !== 'authorized' || !config.allowDeliveryFiles || !file.allowDeliveryFiles) {
    return { target, sources: [] };
  }
  const basis = entryFor(config.formalBasisWorktreeKey ?? 'primary');
  if (!basis || (basis !== file && inspectEntry(ws, config, dirs, basis).authorizationState !== 'authorized')) {
    throw new Error('formal_basis_unavailable');
  }
  return { target, sources: readDeliveryBasis(ws, config, basis).sources };
}

function snapshotConsistencyToken(
  ws: WorkspaceRecord,
  config: ProjectWorktreeConfig,
  primaryDirs: ResolvedGitDirs,
): { ok: true; token: string } | { ok: false; reason: string } {
  const parts: string[] = [`gen:${ws.authGeneration}`];
  const mainlineRef = config.mainlineRef || 'main';
  if (ws.projectScope?.permissions.allowGit && primaryDirs.isGitRepo && !primaryDirs.error) {
    const mainRes = resolveCommitOidInRepo(ws.realRootPath, primaryDirs.overrideArgs, mainlineRef);
    parts.push(`main:${mainRes.ok ? mainRes.oid : mainRes.reason}`);
  }

  const allEntries: AuthorizedWorktreeEntry[] = [
    buildPrimaryEntry(ws, primaryDirs, config),
    ...config.authorizedWorktrees.filter((a) => a.worktreeKey !== 'primary'),
  ];
  for (const e of allEntries) {
    if (e.reauthRequired) {
      parts.push(`wt:${e.worktreeKey}:reauth`);
      continue;
    }
    const sample = inspectEntry(ws, config, primaryDirs, e);
    parts.push(
      `wt:${e.worktreeKey}:${sample.authorizationState}:${sample.headOid ?? 'none'}:${sample.workingCopy.statusDigest ?? 'unknown'}`,
    );
    if (sample.authorizationState !== 'authorized' || e.worktreeKey !== (config.formalBasisWorktreeKey ?? 'primary')) continue;
    for (const rel of deliveryPaths(ws, config, e)) {
      try {
        const cleanRel = normalizeRelativePath(rel);
        const buf = readBoundedFileInScope(e.rootPath, e.realRootPath, cleanRel, MAX_DELIVERY_MANIFEST_BYTES);
        parts.push(`mf:${rel}:${sha256(buf)}`);
      } catch {
        parts.push(`mf:${rel}:missing`);
      }
    }
  }

  return { ok: true, token: sha256(parts.join('\n')) };
}

export type EvaluateWorktreeInput = {
  workspace: WorkspaceRecord;
  config: ProjectWorktreeConfig;
  latestProjectSnapshot: ProjectSnapshot | null;
  tasks: ProjectTaskRecord[];
  bindings: ProjectTaskBindingRecord[];
  candidates: ProjectCandidateRecord[];
  runs: DeliveryRunRecord[];
  backupStatus: BackupStatus;
};

// A local candidate refers to the internal task ID. Imported manifests normally
// carry the project task key. Neither identifies a delivery without its round.
function selectDelivery(input: EvaluateWorktreeInput, sources: ParsedDeliverySource[]) {
  const { tasks, bindings, candidates } = input;
  const activeTasks = tasks.filter((t) => !t.archived && t.status !== 'discussion_only');
  const primaryTask =
    activeTasks.find((t) => t.formalWriterWorktreeKey && !t.formalWriterStopped) ??
    activeTasks.find((t) => bindings.some((b) => b.active && b.taskId === t.taskId)) ??
    activeTasks[0] ?? null;
  const latestCandidate = candidates.find((c) => primaryTask
    ? c.taskId === primaryTask.taskId && c.roundLabel === primaryTask.roundLabel
    : c.taskId === null) ?? null;
  const matching = sources.filter((s) => {
    if (!primaryTask) return true;
    if (s.roundLabel !== primaryTask.roundLabel) return false;
    if (s.taskId === primaryTask.taskId) return true;
    return s.taskId === primaryTask.projectTaskKey && !activeTasks.some((other) =>
      other !== primaryTask && other.projectTaskKey === s.taskId && other.roundLabel === s.roundLabel);
  });
  const manifests = matching.filter((s) => s.format === 'json_manifest_v1');
  const choices = manifests.length ? manifests : matching;
  // A frozen candidate owns its entire record, including missing fields.
  const primaryManifest = !latestCandidate && choices.length === 1 ? choices[0] : null;
  const delivery = latestCandidate ?? primaryManifest;
  const selectionGap = delivery ? null
    : choices.length > 1 ? '匹配到多份交付清单，需明确本轮复验对象。'
    : primaryTask ? `任务 ${primaryTask.projectTaskKey}（${primaryTask.roundLabel}）未找到对应的候选或交付清单。`
    : null;
  return { activeTasks, primaryTask, latestCandidate, primaryManifest, delivery, selectionGap };
}

export function evaluateProjectWorktreeOverview(input: EvaluateWorktreeInput): {
  overview: ProjectWorktreeOverview;
  fingerprint: string;
  parsedSources: ParsedDeliverySource[];
  consistencyToken: string;
} {
  const { workspace: ws, config, latestProjectSnapshot, tasks, bindings, candidates, runs, backupStatus } = input;
  const sampledAt = nowIso();
  const allowGit = Boolean(ws.projectScope?.permissions.allowGit);
  const allowedPaths = ws.projectScope?.allowedPaths ?? [];
  const compareSubpaths = chooseCompareSubpaths(ws);

  const primaryDirs = primaryGitDirs(ws);
  const repoInstanceId = primaryDirs.repoInstanceId;
  const mainlineRef = config.mainlineRef || 'main';
  const consistencyParts: string[] = [`gen:${ws.authGeneration}`];

  const oidCache = new Map<string, ReturnType<typeof resolveCommitOidInRepo>>();
  const resolveOidCached = (refOrOid: string) => {
    const key = refOrOid.trim();
    const hit = oidCache.get(key);
    if (hit) return hit;
    const res = resolveCommitOidInRepo(ws.realRootPath, primaryDirs.overrideArgs, key);
    oidCache.set(key, res);
    return res;
  };

  const compareCache = new Map<string, CommitComparison>();
  const compareCached = (params: {
    baseLabel: string;
    baseRef: string;
    targetLabel: string;
    targetRef: string;
    subpaths?: string[];
  }): CommitComparison => {
    const key = `${params.baseLabel}\0${params.baseRef}\0${params.targetLabel}\0${params.targetRef}\0${(params.subpaths ?? []).join(',')}`;
    const hit = compareCache.get(key);
    if (hit) return hit;
    const res = compareCommitsInRepo({
      realRootPath: ws.realRootPath,
      overrideArgs: primaryDirs.overrideArgs,
      repoInstanceId: repoInstanceId!,
      commonDir: primaryDirs.commonDir,
      ...params,
    });
    compareCache.set(key, res);
    return res;
  };

  let mainlineOid: string | null = null;
  if (allowGit && primaryDirs.isGitRepo && !primaryDirs.error) {
    const resolvedMain = resolveOidCached(mainlineRef);
    consistencyParts.push(`main:${resolvedMain.ok ? resolvedMain.oid : resolvedMain.reason}`);
    if (resolvedMain.ok) mainlineOid = resolvedMain.oid;
  }

  // 1. Inspect primary & explicitly authorized sibling worktrees
  const primaryEntry = buildPrimaryEntry(ws, primaryDirs, config);
  const explicitSiblings = config.authorizedWorktrees.filter((a) => a.worktreeKey !== 'primary');
  const authorizedEntries: AuthorizedWorktreeEntry[] = [primaryEntry, ...explicitSiblings];

  const worktrees: WorktreeSampleState[] = [];
  const verifyTargets: VerifyWorktreeTarget[] = [];

  for (const entry of authorizedEntries) {
    const sample = inspectEntry(ws, config, primaryDirs, entry, mainlineOid, compareSubpaths);
    worktrees.push(sample);
    verifyTargets.push({
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      rootPath: entry.rootPath,
      realRootPath: entry.realRootPath,
      allowDeliveryFiles: entry.allowDeliveryFiles,
      authorizationState: sample.authorizationState,
      headOid: sample.headOid,
    });
  }

  // 2. Pure-Node Registry entries ONLY when `allowWorktreeRegistry` is explicitly enabled!
  // NEVER probes unauthorized sibling directories on disk!
  let uncheckedOutBranches: { branch: string; oid: string | null }[] = [];
  let registryOnlyCount = 0;

  if (config.allowWorktreeRegistry && allowGit && !ws.reauthRequired && !ws.revoked) {
    const regPreview = previewWorktreeRegistry(
      ws.workspaceId,
      ws.rootPath,
      ws.realRootPath,
      allowGit,
      allowedPaths,
      explicitSiblings,
    );
    uncheckedOutBranches = regPreview.uncheckedOutBranches;
    for (const reg of regPreview.entries) {
      if (reg.isPrimaryWorkspace || reg.alreadyAuthorized) continue;
      registryOnlyCount += 1;
      let vsMainline: CommitComparison | null = null;
      if (reg.headOid && mainlineOid && repoInstanceId) {
        vsMainline = compareCached({
          baseLabel: `主线(${mainlineRef})`,
          baseRef: mainlineOid,
          targetLabel: reg.suggestedAlias,
          targetRef: reg.headOid,
          subpaths: compareSubpaths,
        });
      }
      worktrees.push({
        worktreeKey: `reg-${reg.adminId}`,
        alias: `${reg.suggestedAlias}（仅登记·未授权）`,
        adminId: reg.adminId,
        isMainWorktree: reg.isMainWorktree,
        isPrimaryWorkspace: false,
        authorizationState: 'registry_only',
        repoInstanceId,
        sameRepoInstance: true,
        sampledAt,
        headOid: reg.headOid,
        branch: reg.headBranch,
        detached: reg.detached,
        unbornHead: reg.headOid === null,
        workingCopy: {
          known: false,
          clean: null,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          conflictedCount: 0,
          stagedPaths: [],
          unstagedPaths: [],
          untrackedPaths: [],
          conflictedPaths: [],
          statusDigest: null,
          note: '仅从共同 Git 管理目录读取登记信息，未授权前不探测该目录，绝不宣称干净。',
        },
        backupBasis: 'unknown',
        vsMainline,
        roleHint: 'other',
        error: null,
      });
    }
  }

  // 3. Viewing & Formal Basis location selectors
  const viewingWorktreeKey =
    worktrees.some((w) => w.worktreeKey === config.viewingWorktreeKey && w.authorizationState === 'authorized')
      ? config.viewingWorktreeKey!
      : 'primary';
  const formalBasisWorktreeKey = config.formalBasisWorktreeKey ?? 'primary';
  const formalBasisEntry = authorizedEntries.find((entry) => entry.worktreeKey === formalBasisWorktreeKey &&
    worktrees.some((w) => w.worktreeKey === entry.worktreeKey && w.authorizationState === 'authorized'));
  const viewingSample = worktrees.find((w) => w.worktreeKey === viewingWorktreeKey) ?? worktrees[0];

  // 4. Load only the approved delivery catalog at the requested basis.
  const { sources: parsedSources, errors, fileDigests: basisFileDigests } = readDeliveryBasis(ws, config, formalBasisEntry);

  // Assemble Pass-1 consistency token from the exact worktree samples & manifest bytes already read.
  for (let i = 0; i < authorizedEntries.length; i++) {
    const entry = authorizedEntries[i];
    if (entry.reauthRequired) {
      consistencyParts.push(`wt:${entry.worktreeKey}:reauth`);
      continue;
    }
    const sample = worktrees[i];
    consistencyParts.push(
      `wt:${entry.worktreeKey}:${sample.authorizationState}:${sample.headOid ?? 'none'}:${sample.workingCopy.statusDigest ?? 'unknown'}`,
    );
    if (sample.authorizationState !== 'authorized' || entry.worktreeKey !== formalBasisWorktreeKey) continue;
    for (const rel of deliveryPaths(ws, config, entry)) {
      const digest = basisFileDigests[rel];
      consistencyParts.push(`mf:${rel}:${digest ?? 'missing'}`);
    }
  }
  const consistencyToken = sha256(consistencyParts.join('\n'));

  // Detect workflow mode AFTER Pass-1 worktree/manifest capture so any mid-read mutation is bracketed by Pass 2.
  const detectedWf = detectProjectWorkflowMode(ws.rootPath, ws.realRootPath, allowedPaths);
  const workflowMode = config.workflowMode !== 'unspecified' ? config.workflowMode : detectedWf.mode;
  const workflowReason =
    config.workflowMode !== 'unspecified'
      ? `由本人显式选择的工作流模式（${config.workflowMode}）。`
      : detectedWf.reason;

  const gaps: ProjectWorktreeOverview['gaps'] = [];
  for (const err of errors) {
    gaps.push({
      id: `manifest-error:${err.path}`, severity: 'warn', epistemic: 'unknown',
      title: `交付清单读取或解析失败：${err.path}`, reason: err.reason,
      minimalAction: `检查 ${err.path} 的授权、路径与格式。`,
    });
  }

  const { activeTasks, primaryTask, latestCandidate, primaryManifest, delivery, selectionGap } =
    selectDelivery(input, parsedSources);
  if (selectionGap) {
    gaps.push({
      id: 'delivery:unmatched', severity: 'warn', epistemic: 'unknown', title: selectionGap,
      reason: '无法将现有交付材料唯一关联到当前任务和轮次，未沿用其他候选的包或裁决。',
      minimalAction: '核对任务编号和轮次，指定本轮交付清单或冻结候选。',
    });
  }

  const { aggregatedRuns, byManifest, byCandidate, usable } =
    collectDeliveryRuns(ws.workspaceId, runs, parsedSources, sampledAt);
  for (const src of parsedSources) {
    if (src.warnings.length) {
      gaps.push({
        id: `manifest-warning:${src.sourcePath}`, severity: 'warn', epistemic: 'unknown',
        title: `交付清单有 ${src.warnings.length} 项声明需核对：${src.sourcePath}`,
        reason: src.warnings.join(' '), minimalAction: '按清单行号核对产物路径和 SHA-256。',
      });
    }
  }

  const targetCodeCommit = delivery || selectionGap
    ? delivery?.frozenCodeCommit ?? null
    : latestProjectSnapshot?.overview.versionContext.identities.find((i) => i.role === 'tested_commit')?.value ?? null;
  const resolvedTargetCode = targetCodeCommit && allowGit && primaryDirs.isGitRepo && !primaryDirs.error
    ? resolveOidCached(targetCodeCommit)
    : null;
  const recommendedVerifyCodeOid = resolvedTargetCode?.ok ? resolvedTargetCode.oid : null;
  const commitAuthorIso = recommendedVerifyCodeOid
    ? getCommitAuthorIso(ws.realRootPath, primaryDirs.overrideArgs, recommendedVerifyCodeOid)
    : null;

  const seenArtKey = new Set<string>();
  function verifyGroup(
    artifacts: DeliveryArtifactSpec[], sourceOrigin: string, buildInputs: DeliveryBuildInputs | null,
    sourceRuns: DeliveryRunRecord[], current: boolean,
  ) {
    const items = artifacts.filter((art) => {
      const key = artifactKey(art);
      if (seenArtKey.has(key)) return false;
      seenArtKey.add(key);
      return true;
    }).map((artifact) => ({ artifact, sourceOrigin, buildInputs }));
    if (!items.length) return [];
    return verifyDeliveryArtifacts({
      items, worktreeTargets: verifyTargets, registryOnlyCount,
      allowDeliveryFilesGlobal: config.allowDeliveryFiles,
      runs: sourceRuns.filter(usable),
      commitAuthorIso: current ? commitAuthorIso : null,
    });
  }

  // Prefer the selected declaration when a path and digest recur. Keep the
  // remaining files visible without copying their metadata into the locator.
  const deliveries: DeliveryArtifactVerification[] = [];
  const currentFiles: DeliveryArtifactVerification[] = [];
  const sources = [...parsedSources, ...candidates];
  if (delivery) sources.unshift(delivery);
  for (const src of new Set(sources)) {
    const current = src === delivery;
    const files = 'candidateId' in src
      ? verifyGroup(src.artifacts, `frozen:${src.candidateLabel} ${src.revisionLabel}`, src.buildInputs,
          byCandidate.get(src.candidateId) ?? [], current)
      : verifyGroup(src.artifacts, src.sourcePath, src.buildInputs, byManifest.get(src) ?? [], current);
    deliveries.push(...files);
    if (current) currentFiles.push(...files.filter((d) => !d.artifact.historicalRetained));
  }
  const manual = verifyGroup(config.manualDeliveryFiles, 'manual_selection', null,
    byCandidate.get(null) ?? [], !delivery && !selectionGap);
  deliveries.push(...manual);
  if (!delivery && !selectionGap) currentFiles.push(...manual);

  const activeDeliveries = deliveries.filter((d) => !d.artifact.historicalRetained);
  const deliveryByPackageType = {
    release: deliveries.filter((d) => d.artifact.packageType === 'release'),
    testBuild: deliveries.filter((d) => d.artifact.packageType === 'test_build'),
    other: deliveries.filter((d) => d.artifact.packageType !== 'release' && d.artifact.packageType !== 'test_build'),
  };
  const rejected = primaryManifest?.rejectedArtifactTypes ?? [];
  const testPackage = locatePackage(currentFiles, 'test_build', rejected);
  const releasePackage = locatePackage(currentFiles, 'release', rejected);
  const preferred = testPackage.files.length || testPackage.gap ? testPackage : releasePackage;

  // 5. Formal Writer determination + Dual Formal Writer conflict detection across ALL active tasks!
  let formalWriterWorktreeKey: string | null = null;
  let formalWriterLabel = '未指定正式写入位置';
  let formalWriterConflict: string | null = null;

  const conflictMessages: string[] = [];
  const roleFormalWriters = authorizedEntries.filter((e) => e.roleHint === 'formal_writer');

  // Check EVERY active task individually for contradictory simultaneous formal writer claims!
  for (const task of activeTasks) {
    if (task.formalWriterStopped) continue;
    const taskWriters = new Set<string>();
    if (task.formalWriterWorktreeKey) {
      taskWriters.add(task.formalWriterWorktreeKey);
    }
    const activeTrackBindings = bindings.filter(
      (b) => b.active && b.taskId === task.taskId && b.action === 'track_round_here' && b.worktreeKey,
    );
    for (const b of activeTrackBindings) {
      if (b.worktreeKey) taskWriters.add(b.worktreeKey);
    }
    if (taskWriters.size > 1) {
      const aliases = [...taskWriters].map(
        (k) => worktrees.find((w) => w.worktreeKey === k)?.alias ?? k,
      );
      conflictMessages.push(
        `任务 ${task.projectTaskKey} 同时声明了多个正式写入位置（${aliases.join(' 与 ')}）`,
      );
    }
  }

  // Also check if multiple authorized worktrees declare roleHint === 'formal_writer' without a single resolved writer
  const declaredWriterKeys = new Set<string>();
  if (primaryTask && primaryTask.formalWriterWorktreeKey && !primaryTask.formalWriterStopped) {
    declaredWriterKeys.add(primaryTask.formalWriterWorktreeKey);
  }
  if (primaryTask && !primaryTask.formalWriterStopped) {
    for (const b of bindings.filter(
      (x) => x.active && x.taskId === primaryTask.taskId && x.action === 'track_round_here' && x.worktreeKey,
    )) {
      if (b.worktreeKey) declaredWriterKeys.add(b.worktreeKey);
    }
  }
  for (const rw of roleFormalWriters) {
    if (!primaryTask || !primaryTask.formalWriterStopped) {
      declaredWriterKeys.add(rw.worktreeKey);
    }
  }

  if (conflictMessages.length > 0 || declaredWriterKeys.size > 1) {
    const aliases = [...declaredWriterKeys].map(
      (k) => worktrees.find((w) => w.worktreeKey === k)?.alias ?? k,
    );
    formalWriterConflict =
      conflictMessages.length > 0
        ? `${conflictMessages.join('；')}；同一任务同时只能有一名已确认正式写入者，请停写其一或纠正关联。`
        : `检测到多个位置同时声明正式写入（${aliases.join(' 与 ')}）；同一任务同时只能有一名已确认正式写入者，请停写其一或纠正关联。`;
    formalWriterLabel = `写入者冲突待核（${aliases.join(' / ') || '多位置'}）`;
    gaps.push({
      id: 'conflict:dual-formal-writer',
      severity: 'blocker',
      title: '冲突：同一任务存在多个正式写入声明',
      reason: formalWriterConflict,
      epistemic: 'conflict',
      minimalAction: '确认哪一棵工作树是本轮唯一正式写入者，对其余位置执行停写或纠正关联。',
    });
  } else if (declaredWriterKeys.size === 1) {
    formalWriterWorktreeKey = [...declaredWriterKeys][0];
    const wt = worktrees.find((w) => w.worktreeKey === formalWriterWorktreeKey);
    formalWriterLabel = wt ? wt.alias : formalWriterWorktreeKey;
  } else if (primaryTask?.formalWriterStopped) {
    formalWriterLabel = '原写入者已停写（等待移交或冻结复验）';
  } else if (workflowMode === 'main_single_writer') {
    const mainWt = worktrees.find((w) => w.isMainWorktree && w.authorizationState === 'authorized');
    formalWriterWorktreeKey = mainWt?.worktreeKey ?? 'primary';
    formalWriterLabel = mainWt ? `${mainWt.alias}（主仓单写模式）` : '主工作树（主仓单写模式）';
  } else if (preferred.alias) {
    formalWriterLabel = `未显式绑定写入者（交付产物实测位于 ${preferred.alias}，可在任务区确认关联）`;
  }

  // 6. Never substitute a production build for a declared but incomplete test build.
  const recPkgWorktreeKey = preferred.key;
  const recPkgWorktreeAlias = preferred.alias;
  const hasDeclaration = currentFiles.length > 0 || rejected.length > 0;
  const recPkgType: DeliveryPackageType | 'none' = preferred.key
    ? preferred.type : hasDeclaration || selectionGap ? 'none' : 'code_only';
  const recPkgGaps: string[] = selectionGap ? [selectionGap] : [];
  for (const pkg of [testPackage, releasePackage]) {
    if (!pkg.gap) continue;
    recPkgGaps.push(pkg.gap);
    gaps.push({
      id: `package-incomplete:${pkg.type}`,
      severity: 'warn', title: pkg.gap, reason: pkg.gap, epistemic: 'unknown',
      minimalAction: `请在同一授权工作树核齐${pkg.name}的所有清单项。`,
    });
  }
  for (const file of currentFiles) {
    for (const gap of file.gaps) if (!recPkgGaps.includes(gap)) recPkgGaps.push(gap);
  }
  let recPkgLabel = selectionGap ?? '纯代码复核（未声明交付包文件）';
  let recPkgBasis = selectionGap ? '请先核对任务、轮次和交付来源。'
    : '本项目/任务未指定打包产物清单，允许仅核对冻结提交与源码树。';
  if (hasDeclaration) {
    const count = preferred.files.length;
    recPkgLabel = preferred.key
      ? `${preferred.name}（${count}/${count} 项文件在「${preferred.alias}」SHA-256 精确匹配）`
      : preferred.gap ?? '未定位到可复验的完整包';
    const source = latestCandidate ? '冻结候选' : primaryManifest?.sourcePath ?? '手动清单';
    const note = preferred === testPackage && releasePackage.files.length
      ? releasePackage.key ? `正式包另列于「${releasePackage.alias}」。` : releasePackage.gap
      : '';
    recPkgBasis = (config.allowDeliveryFiles
      ? preferred.key ? `依据 ${source} 在「${preferred.alias}」逐项核实。` : '逐文件结果见明细，需核对同一工作树内的完整包。'
      : '尚未开启指定交付文件核对权限。') + note + '仅核对已授权工作树，不宣称全机唯一。';
  }

  // 7. Delivered vs Now comparison (including history rewrite check!)
  let deliveredVsNow: DeliveredVsNowComparison | null = null;
  const deliveredOidRaw = delivery?.handoffCommit ?? delivery?.frozenCodeCommit ?? null;

  if (deliveredOidRaw && allowGit && primaryDirs.isGitRepo && !primaryDirs.error && repoInstanceId) {
    const resolvedDel = resolveOidCached(deliveredOidRaw);
    const activeTargetWt =
      worktrees.find((w) => w.worktreeKey === (formalWriterWorktreeKey ?? viewingWorktreeKey) && w.authorizationState === 'authorized') ??
      viewingSample;
    const currentOid = activeTargetWt?.headOid ?? null;

    if (resolvedDel.ok && currentOid) {
      const cmp = compareCached({
        baseLabel: '交付时',
        baseRef: resolvedDel.oid,
        targetLabel: '现在',
        targetRef: currentOid,
        subpaths: compareSubpaths,
      });
      const historyRewritten = cmp.targetContainsMain === false;
      const codeSub = cmp.scopedTrees.find((s) => s.subpath === 'client' || s.subpath === 'experiments');
      const driftCount = currentFiles.filter(
        (d) => d.reviewStatus === 'mismatch' || d.reviewStatus === 'missing_in_authorized_trees',
      ).length;

      let summaryText: string;
      if (resolvedDel.oid === currentOid) {
        summaryText = `交付提交 ${resolvedDel.oid.slice(0, 7)} 与当前位置 HEAD 相同（分支前进 0 次）${
          activeTargetWt.workingCopy.clean === false ? '，但工作副本存在未提交改动' : '，Git 状态干净'
        }。`;
      } else if (historyRewritten) {
        summaryText = `警示：历史已改写或已切离原分支（交付提交 ${resolvedDel.oid.slice(0, 7)} 不再是当前 ${currentOid.slice(0, 7)} 的祖先，${cmp.directionSummary}）。`;
        gaps.push({
          id: 'history-rewritten-since-delivery',
          severity: 'warn',
          title: '交付提交已不在当前分支祖先链中（疑似历史重写或切换分支）',
          reason: summaryText,
          epistemic: 'conflict',
          minimalAction: '核对冻结交付提交号与当前工作树分支，必要时重新绑定或另开验收轮次。',
        });
      } else {
        summaryText = `相比交付时（${resolvedDel.oid.slice(0, 7)}），当前位置（${currentOid.slice(0, 7)}）前进了 ${
          cmp.targetOnlyCount ?? '?'
        } 次提交${
          codeSub?.sameTree === true ? `（${codeSub.subpath}/ 树哈希未变）` : ''
        }。`;
      }

      deliveredVsNow = {
        candidateId: latestCandidate?.candidateId ?? 'manifest-latest',
        candidateLabel:
          latestCandidate
            ? `${latestCandidate.candidateLabel}${latestCandidate.revisionLabel ? ' ' + latestCandidate.revisionLabel : ''}`
            : [primaryManifest?.taskId, primaryManifest?.candidateLabel, primaryManifest?.revisionLabel]
                .filter(Boolean)
                .join(' ') || '最近交付',
        deliveredCommit: resolvedDel.oid,
        currentCommit: currentOid,
        branchAdvancedBy: historyRewritten ? null : (cmp.targetOnlyCount ?? 0),
        historyRewritten,
        codeTreeUnchanged: codeSub ? codeSub.sameTree : cmp.sameTreeAsBase,
        worktreeDirtyNow: activeTargetWt.workingCopy.known ? !activeTargetWt.workingCopy.clean : null,
        artifactDriftCount: driftCount,
        summary: summaryText,
      };
    }
  }

  // 8. Six strictly separated DeliveryStatusAxes!
  const allReceipts: RemoteVerificationReceipt[] = [
    ...config.remoteReceipts,
    ...parsedSources.flatMap((s) => s.remoteReceipts),
  ];

  // Keep the writer/viewing tree comparison separate from the frozen delivery.
  const focusWt =
    worktrees.find((w) => w.worktreeKey === (formalWriterWorktreeKey ?? viewingWorktreeKey)) ?? viewingSample;
  const focusVsMain = focusWt?.vsMainline;
  const targetVsMain = recommendedVerifyCodeOid && mainlineOid && repoInstanceId
    ? compareCached({
        baseLabel: `主线(${mainlineRef})`,
        baseRef: mainlineOid,
        targetLabel: '目标提交',
        targetRef: recommendedVerifyCodeOid,
      })
    : null;
  let mainlineInclusion: DeliveryStatusAxes['mainlineInclusion'];
  const shallowUnknown = targetVsMain?.shallowHistory && !targetVsMain.mainContainsTarget;
  if (!targetVsMain || targetVsMain.error || targetVsMain.mainContainsTarget === null || shallowUnknown) {
    const reason = !allowGit ? '未授权 Git' : !targetCodeCommit ? '未指定复验提交'
      : !recommendedVerifyCodeOid ? '无法解析复验提交' : shallowUnknown ? '浅克隆历史不完整'
      : targetVsMain?.error ?? '主线引用或提交历史不可用';
    mainlineInclusion = { status: 'unknown', detail: `无法核实主线包含关系（${reason}）。`, epistemic: 'unknown' };
  } else {
    const included = targetVsMain.mainContainsTarget;
    const sameTree = targetVsMain.sameTreeAsBase;
    const result = included ? '已包含' : '未包含';
    const note = !included && sameTree ? '，整树内容一致但提交对象不同' : '';
    mainlineInclusion = {
      status: included ? 'included_in_main' : sameTree ? 'same_tree_different_commit' : 'not_in_main',
      detail: `本地主线 ${mainlineRef} (${mainlineOid?.slice(0, 7)}) ${result}目标提交 ${recommendedVerifyCodeOid?.slice(0, 12)}${note}（${targetVsMain.directionSummary}）。`,
      epistemic: 'machine_measured',
    };
  }

  // Stage progress, test verdicts and decisions on other candidates cannot
  // establish the owner's decision for this delivery.
  const ownerDecisionAxis = evaluateOwnerDecision(delivery?.ownerDecision, sampledAt);
  const expiryIssue = ownerDecisionAxis.status === 'expired' ? '负责人接受决定已到期'
    : ownerDecisionAxis.status === 'invalid_expiry' ? '负责人接受决定的有效期无法解析' : null;
  if (expiryIssue) {
    gaps.push({
      id: 'delivery:decision-expiry', severity: 'warn', epistemic: 'project_record',
      title: expiryIssue, reason: ownerDecisionAxis.detail, minimalAction: '请负责人重新确认适用范围和期限。',
    });
  }

  // Remote verification axis
  const remoteTargetOid = mainlineOid ?? viewingSample?.headOid ?? null;
  const remoteEval = evaluateRemoteVerification(
    allReceipts,
    mainlineRef,
    remoteTargetOid,
    latestProjectSnapshot?.overview.versionContext.trackingRef ?? null,
  );

  // Release status axis
  const handoffStopTexts = (latestProjectSnapshot?.overview.stopPoints ?? []).map((s) => s.text).join(' ');
  const explicitlyNoRelease = /不发布.*Release|未发布.*Release|暂不发布/.test(
    `${handoffStopTexts} ${latestProjectSnapshot?.overview.stage.summary ?? ''}`,
  );
  const releaseStatus: DeliveryStatusAxes['releaseStatus'] = explicitlyNoRelease
    ? {
        status: 'not_published',
        detail: '项目交接明确声明暂未发布二进制 Release。',
        epistemic: 'project_record',
      }
    : {
        status: 'unknown',
        detail: '离线模式未见已核实的 Release 发布回执（需另行核对发布依据）。',
        epistemic: 'unknown',
      };

  // Recoverable backup axis
  const dirtyAuthorized = worktrees.filter(
    (w) => w.authorizationState === 'authorized' && w.workingCopy.known && w.workingCopy.clean === false,
  );
  const unknownAuthorized = worktrees.filter(
    (w) => w.authorizationState !== 'authorized' && w.authorizationState !== 'registry_only',
  );
  let recoverableBackup: DeliveryStatusAxes['recoverableBackup'];
  if (dirtyAuthorized.length > 0) {
    recoverableBackup = {
      status: 'uncommitted_no_backup',
      detail: `${dirtyAuthorized.length} 棵已授权工作树存在未提交变化（${dirtyAuthorized.map((w) => w.alias).join('、')}），无已核实远端/备份依据。`,
      epistemic: 'machine_measured',
    };
  } else if (backupStatus.verified && remoteEval.status === 'verified_by_receipt') {
    recoverableBackup = {
      status: 'verified_local_backup',
      detail: `已授权工作树 Git 干净，本机 SQLite 备份已校验 (${backupStatus.lastVerifiedAt}) 且有远端核实回执。注意：Git 忽略产物仅存本机。`,
      epistemic: 'machine_measured',
    };
  } else if (worktrees.some((w) => w.authorizationState === 'authorized' && w.workingCopy.clean === true)) {
    recoverableBackup = {
      status: 'committed_in_git',
      detail: backupStatus.verified
        ? `源码变更已提交到本地 Git，本机 SQLite 备份已校验；但远端未核实且 Git 忽略产物仅存本机副本。`
        : `源码变更已提交到本地 Git，但缺少已验证本机 SQLite 备份且远端未核实；Git 忽略产物仅存本机副本。`,
      epistemic: 'machine_measured',
    };
  } else {
    recoverableBackup = {
      status: 'missing_source',
      detail: unknownAuthorized.length > 0
        ? `存在不可读/待重授权工作树（${unknownAuthorized.map((w) => w.alias).join('、')}），无法确认原件可恢复性。`
        : '无法确认原件备份与恢复状态。',
      epistemic: 'unknown',
    };
  }

  const statusAxes: DeliveryStatusAxes = {
    versionComparison: {
      status: focusVsMain ? focusVsMain.directionSummary : '未比较',
      detail: focusVsMain?.note ?? '开启 Git 授权并设定主线参照后显示提交拓扑比较。',
      epistemic: focusVsMain && !focusVsMain.error ? 'machine_measured' : 'unknown',
    },
    ownerDecision: ownerDecisionAxis,
    mainlineInclusion,
    remoteVerification: {
      status: remoteEval.status,
      detail: remoteEval.detail,
      receiptId: remoteEval.receiptId,
      epistemic: remoteEval.status === 'verified_by_receipt' ? 'project_record' : 'unknown',
    },
    releaseStatus,
    recoverableBackup,
  };

  // 9. Collect gaps, relations & non-authoritative clues!
  if (aggregatedRuns.conflictCount > 0) {
    gaps.push({
      id: 'runs:identity-content-conflict',
      severity: 'blocker',
      title: `运行记录存在 ${aggregatedRuns.conflictCount} 组同身份异文冲突`,
      reason: '同一 (项目/来源/运行ID/批次) 存在内容摘要、运行结论或加载记录冲突，已隔离。',
      epistemic: 'conflict',
      minimalAction: '人工核对冲突运行原件并查明来源，不要自动以最后写入覆盖前者。',
    });
  }
  if (aggregatedRuns.missingIdentityCount > 0) {
    gaps.push({
      id: 'runs:missing-identity',
      severity: 'warn',
      title: `有 ${aggregatedRuns.missingIdentityCount} 条运行缺少来源运行 ID 或批次号`,
      reason: '按复核契约暂存待核，不按文件路径猜测运行次数。',
      epistemic: 'unknown',
      minimalAction: '请实施者补齐来源运行 ID 与批次号后再计入有效复验次数。',
    });
  }
  if (aggregatedRuns.unpermittedCrossTreeCount > 0) {
    gaps.push({
      id: 'runs:cross-tree-unpermitted',
      severity: 'warn',
      title: `有 ${aggregatedRuns.unpermittedCrossTreeCount} 条跨工作树运行缺少明确复用许可`,
      reason: '按复核契约，跨工作树复用运行结果必须有明确复用策略许可并核对实际加载产物。',
      epistemic: 'unknown',
      minimalAction: '确认跨树复用许可或在新工作树上使用目标产物补跑。',
    });
  }
  if (remoteEval.status !== 'verified_by_receipt') {
    gaps.push({
      id: 'remote:unverified',
      severity: 'info',
      title: remoteEval.status === 'receipt_stale' ? '远端核实回执已过期' : '离线模式：远端主线状态未核实',
      reason: remoteEval.detail,
      epistemic: 'unknown',
      minimalAction: '如需远端同步依据，请在外部执行 `git ls-remote origin refs/heads/main` 后录入离线核实回执。',
    });
  }
  if (!backupStatus.verified) {
    gaps.push({
      id: 'backup:unverified',
      severity: 'info',
      title: '尚无已校验的本机 SQLite 备份',
      reason: '本机任务关联、候选记录与历史争议尚未通过一致性备份校验。',
      epistemic: 'unknown',
      minimalAction: '在「采集审计与备份」中创建并校验一次本机一致性备份。',
    });
  }
  for (const d of currentFiles) {
    if (d.reviewStatus === 'mismatch') {
      gaps.push({
        id: `artifact-mismatch:${d.artifact.id}`,
        severity: 'blocker',
        title: `交付文件摘要不匹配（同名异文）：${d.artifact.label}`,
        reason: d.gaps.join('；'),
        epistemic: 'conflict',
        minimalAction: `核对 ${d.artifact.relativePath} 的实际构建来源，不得以不匹配文件代替原包。`,
      });
    } else if (d.reviewStatus === 'missing_in_authorized_trees') {
      gaps.push({
        id: `artifact-missing:${d.artifact.id}`,
        severity: 'warn',
        title: `已授权树中未找到交付文件：${d.artifact.label}`,
        reason: d.coverageNote,
        epistemic: 'unknown',
        minimalAction:
          registryOnlyCount > 0
            ? `若该文件位于未授权的同仓登记树中，请先在「工作树与交付」预览并授权对应工作树后重查。`
            : `请实施者说明该产物所在位置或提供对应目录只读授权。`,
      });
    }
  }
  if (worktrees.some((w) => w.authorizationState === 'identity_mismatch')) {
    const mis = worktrees.filter((w) => w.authorizationState === 'identity_mismatch');
    gaps.push({
      id: 'worktree:identity-mismatch',
      severity: 'blocker',
      title: `工作树身份不匹配或路径复用：${mis.map((m) => m.alias).join('、')}`,
      reason: mis.map((m) => `${m.alias}: ${m.workingCopy.note}`).join('；'),
      epistemic: 'conflict',
      minimalAction: '重新核对该目录所属仓库实例，不要自动合并不同克隆。',
    });
  }

  // Separate non-authoritative clues (branch prefix, directory name, tool hint) from verified facts!
  const cluesOnly: ProjectWorktreeOverview['cluesOnly'] = [];
  for (const wt of worktrees) {
    if (wt.branch && /^(codex|t3|antigravity)\//i.test(wt.branch)) {
      cluesOnly.push({
        kind: 'branch_prefix_clue',
        text: `${wt.alias} 分支名为 ${wt.branch}`,
        note: '工具名/分支前缀仅作线索，不代表独立性、正式写入权或已验收结论。',
      });
    }
  }

  // Build explicit relation graph rows with provenance & epistemic level
  const relations: WorktreeRelationRecord[] = [];
  for (const wt of worktrees) {
    relations.push({
      sourceId: ws.workspaceId,
      targetId: wt.worktreeKey,
      relationType: wt.authorizationState === 'registry_only' ? 'repo_registry_entry' : 'authorized_worktree',
      epistemic: wt.authorizationState === 'identity_mismatch' ? 'conflict' : 'machine_measured',
      evidenceLocator: wt.adminId ? `git-admin:${wt.adminId}` : wt.alias,
      sourceVersion: wt.headOid,
      permissionDependency:
        wt.authorizationState === 'registry_only' ? 'allowWorktreeRegistry' : 'authorizedWorktree',
      verified: wt.authorizationState === 'authorized',
      note: wt.workingCopy.note,
    });
  }
  for (const b of bindings.filter((x) => x.active)) {
    relations.push({
      sourceId: b.taskId ?? 'unassigned',
      targetId: b.worktreeKey ?? b.commitOid ?? b.handoffPath ?? `binding:${b.id}`,
      relationType: b.action,
      epistemic: b.epistemicLevel,
      evidenceLocator: b.handoffPath ?? (b.commitOid ? `commit:${b.commitOid.slice(0, 12)}` : `binding#${b.id}`),
      sourceVersion: b.commitOid,
      permissionDependency: 'local_user_binding',
      verified: b.epistemicLevel !== 'revocable_suggestion',
      note: b.note || `动作：${b.action}`,
    });
  }
  for (const d of activeDeliveries) {
    for (const k of d.matchedWorktreeKeys) {
      relations.push({
        sourceId: d.sourceOrigin,
        targetId: `${k}:${d.artifact.relativePath}`,
        relationType: `delivery_artifact_match:${d.artifact.packageType}`,
        epistemic: 'machine_measured',
        evidenceLocator: `${d.artifact.relativePath} (sha256:${d.artifact.expectedSha256?.slice(0, 12) ?? 'observed'})`,
        sourceVersion: worktrees.find((w) => w.worktreeKey === k)?.headOid ?? null,
        permissionDependency: 'allowDeliveryFiles',
        verified: d.reviewStatus === 'verified',
        note: d.coverageNote,
      });
    }
  }

  // 10. Bounded commit history (ONLY when allowWorktreeHistory === true!)
  let history: ProjectWorktreeOverview['history'] = {
    authorized: false,
    limit: clampHistoryLimit(config.historyLimit),
    truncated: false,
    shallow: false,
    commits: [],
  };
  if (config.allowWorktreeHistory && allowGit && primaryDirs.isGitRepo && !primaryDirs.error && !ws.reauthRequired && !ws.revoked) {
    const refForHist = viewingSample?.headOid ?? mainlineOid ?? 'HEAD';
    const histRes = readBoundedCommitHistory(
      ws.realRootPath,
      primaryDirs.overrideArgs,
      refForHist,
      config.historyLimit,
    );
    history = {
      authorized: true,
      limit: clampHistoryLimit(config.historyLimit),
      truncated: histRes.truncated,
      shallow: histRes.shallow,
      commits: histRes.commits,
    };
  }

  // 11. Sanitized previewable handoff locator (ZERO private paths, ZERO prose bodies, ZERO credentials!)
  const verifiedDigests: SanitizedHandoffLocator['verifiedDigests'] = [];
  for (const d of currentFiles) {
    if (!d.artifact.expectedSha256 || !d.matchedWorktreeKeys.length) continue;
    const completeKey = d.artifact.packageType === 'test_build' ? testPackage.key
      : d.artifact.packageType === 'release' ? releasePackage.key : null;
    const matchedKey = completeKey ?? d.matchedWorktreeKeys[0];
    const wtAlias = worktrees.find((w) => w.worktreeKey === matchedKey)?.alias ?? matchedKey;
    verifiedDigests.push({
      label: d.artifact.label,
      packageType: d.artifact.packageType,
      sha256Prefix: d.artifact.expectedSha256.slice(0, 16),
      worktreeAlias: scrubPrivatePaths(wtAlias),
    });
  }

  const locatorGaps = [...new Set([...recPkgGaps, ...gaps.filter((g) => g.severity !== 'info').map((g) => g.title)])].slice(0, 6);
  const taskKey = primaryTask?.projectTaskKey ?? primaryManifest?.taskId ??
    (delivery || selectionGap ? null : latestProjectSnapshot?.overview.stage.stageId ?? null);
  const roundLabel = primaryTask?.roundLabel ?? delivery?.roundLabel ?? null;
  const candLabel = delivery?.candidateLabel ?? null;
  const revLabel = delivery?.revisionLabel ?? null;
  const locatorAlias = recPkgType === 'none' ? null : scrubPrivatePaths(
    recPkgWorktreeAlias ??
      worktrees.find((w) => w.worktreeKey === (formalWriterWorktreeKey ?? viewingWorktreeKey))?.alias ??
      'primary',
  );

  const locatorLines = [
    `[TraceDesk 定位摘要 · 仅脱敏元数据，不代发消息]`,
    `项目：${scrubPrivatePaths(ws.label)}`,
    `任务/轮次：${taskKey ?? '未绑定'}${roundLabel ? ` · ${roundLabel}` : ''}`,
    `候选/修订：${candLabel ?? '未指定'}${revLabel ? ` ${revLabel}` : ''}`,
    `完整提交：${recommendedVerifyCodeOid ?? '未知（未授权 Git 或未首提）'}`,
    `位置别名：${locatorAlias ?? '未定位完整包'}`,
    `包型：${
      recPkgType === 'test_build'
        ? '测试包 (test_build)'
        : recPkgType === 'release'
          ? '正式包 (release)'
          : recPkgType === 'code_only'
            ? '纯代码 (code_only)'
            : '无'
    }`,
    ...(verifiedDigests.length > 0
      ? [
          `已核摘要：${verifiedDigests
            .map((v) => `${v.packageType}:${basename(v.label)}@${v.sha256Prefix}…(${v.worktreeAlias})`)
            .join(' | ')}`,
        ]
      : []),
    `缺项与限制：${locatorGaps.length > 0 ? locatorGaps.join('；') : '无阻断缺项（仍保留离线未核远端等边界）'}`,
  ];

  const handoffLocator: SanitizedHandoffLocator = {
    projectLabel: scrubPrivatePaths(ws.label),
    taskKey,
    roundLabel,
    candidateLabel: candLabel,
    revisionLabel: revLabel,
    fullCommitOid: recommendedVerifyCodeOid,
    worktreeAlias: locatorAlias,
    packageType: recPkgType,
    verifiedDigests,
    gaps: locatorGaps,
    previewText: scrubPrivatePaths(locatorLines.join('\n')),
  };

  // 12. 30-second first-screen summary!
  const minimalGaps = [...new Set([...gaps.map((g) => g.title), ...recPkgGaps])].slice(0, 8);
  const nextUserDecisions: string[] = [];
  if (expiryIssue) nextUserDecisions.push('请负责人重新确认接受决定的适用范围和期限。');
  if (selectionGap) nextUserDecisions.push('核对当前任务的轮次及对应候选，确认交付来源。');
  if (formalWriterConflict) {
    nextUserDecisions.push('解决双正式写入者冲突（停写其一或纠正任务关联）。');
  }
  if (preferred.gap) nextUserDecisions.push(`核对同一工作树内的${preferred.name}完整性。`);
  if (registryOnlyCount > 0 && preferred.gap) {
    nextUserDecisions.push(`在登记列表中勾选包含交付包的工作树授权读取（当前有 ${registryOnlyCount} 棵仅登记未授权树）。`);
  }
  if (!config.allowDeliveryFiles && activeDeliveries.length > 0) {
    nextUserDecisions.push('开启「指定交付文件核对」权限以逐项核对 SHA-256。');
  }
  if (remoteEval.status !== 'verified_by_receipt') {
    nextUserDecisions.push('按需补充远端核实回执（本地跟踪引用不代表远端状态）。');
  }
  if (nextUserDecisions.length === 0) {
    nextUserDecisions.push('当前已授权位置的关键事实与缺口均已核对，可直接按需导出脱敏定位摘要或复核。');
  }

  const uncommittedSummary =
    dirtyAuthorized.length > 0
      ? `${dirtyAuthorized.length} 棵已授权树存在未提交变化（${dirtyAuthorized
          .map(
            (w) =>
              `${w.alias}: 暂存 ${w.workingCopy.stagedCount} / 未暂存 ${w.workingCopy.unstagedCount} / 未跟踪 ${w.workingCopy.untrackedCount} / 冲突 ${w.workingCopy.conflictedCount}`,
          )
          .join('；')}）`
      : worktrees.some((w) => w.authorizationState === 'authorized' && w.workingCopy.known)
        ? '已授权工作树 Git 状态干净（忽略文件未由 Git 状态覆盖，按交付清单另核）。'
        : '当前无可读 Git 工作树状态（绝不宣称干净）。';

  const latestDeliverySummary = latestCandidate
    ? `${latestCandidate.candidateLabel}${latestCandidate.revisionLabel ? ' ' + latestCandidate.revisionLabel : ''} · 冻结代码 ${latestCandidate.frozenCodeCommit?.slice(0, 7) ?? '未记'} · ${deliveredVsNow?.summary ?? '待对比'}`
    : primaryManifest
      ? `${[primaryManifest.taskId, primaryManifest.candidateLabel, primaryManifest.revisionLabel].filter(Boolean).join(' ') || primaryManifest.sourcePath} · 代码 ${primaryManifest.frozenCodeCommit?.slice(0, 7) ?? '未记'}`
      : selectionGap ?? '尚未冻结候选或加载交付清单。';

  const overview: ProjectWorktreeOverview = {
    sampledAt,
    evaluatorVersion: WORKTREE_EVALUATOR_VERSION,
    repoInstanceId,
    workflowMode,
    workflowReason,
    mainlineRef,
    mainlineOid,
    viewingWorktreeKey,
    formalBasisWorktreeKey,
    primarySummary: {
      viewingLocationLabel: viewingSample
        ? `${viewingSample.alias} (${viewingSample.branch ?? (viewingSample.detached ? 'detached' : 'non-git')}@${viewingSample.headOid?.slice(0, 7) ?? '-'})`
        : ws.label,
      formalWriterLabel,
      formalWriterWorktreeKey,
      formalWriterConflict,
      recommendedVerifyCodeOid,
      recommendedVerifyPackage: {
        packageType: recPkgType,
        worktreeKey: recPkgWorktreeKey,
        worktreeAlias: recPkgWorktreeAlias,
        label: recPkgLabel,
        basis: recPkgBasis,
        unverifiedGaps: recPkgGaps,
      },
      uncommittedWithoutBackupCount: dirtyAuthorized.length,
      uncommittedSummary,
      relativeToMainlineSummary: focusVsMain?.directionSummary ?? '未比较主线（未授权 Git 或主线引用不可解析）',
      latestDeliverySummary,
      minimalGaps,
      nextUserDecisions,
    },
    worktrees,
    uncheckedOutBranches,
    statusAxes,
    deliveredVsNow,
    deliveries,
    deliveryByPackageType,
    runsSummary: {
      uniqueRunCount: aggregatedRuns.uniqueRunCount,
      totalForwardCount: aggregatedRuns.totalForwardCount,
      conflictCount: aggregatedRuns.conflictCount,
      missingIdentityCount: aggregatedRuns.missingIdentityCount,
      unpermittedCrossTreeCount: aggregatedRuns.unpermittedCrossTreeCount,
      runs: aggregatedRuns.normalized,
    },
    tasks,
    bindings,
    candidates,
    relations,
    cluesOnly,
    gaps,
    handoffLocator,
    history,
    permissionsSnapshot: {
      allowGit,
      allowWorktreeRegistry: config.allowWorktreeRegistry,
      allowWorktreeHistory: config.allowWorktreeHistory,
      allowDeliveryFiles: config.allowDeliveryFiles,
      authorizedWorktreeCount: authorizedEntries.length,
    },
  };

  // Deterministic fingerprint (excluding `sampledAt` timestamps so identical state is idempotent!)
  const fpPayload = {
    eval: WORKTREE_EVALUATOR_VERSION,
    repoInstanceId,
    workflowMode,
    mainlineRef,
    mainlineOid,
    viewingWorktreeKey,
    formalBasisWorktreeKey,
    worktrees: worktrees.map((w) => ({
      k: w.worktreeKey,
      alias: w.alias,
      s: w.authorizationState,
      h: w.headOid,
      b: w.branch,
      d: w.workingCopy.statusDigest,
      m: w.vsMainline?.directionSummary ?? null,
    })),
    // Include stable source records, not sampling times or synthetic run timestamps.
    parsedSources, errors,
    targetCodeCommit,
    mainlineInclusion,
    handoffLocator,
    ownerDecisionAxis,
    recommended: overview.primarySummary.recommendedVerifyPackage,
    currentFiles: currentFiles.map((d) => artifactKey(d.artifact)),
    deliveries: deliveries.map((d) => ({
      identity: artifactKey(d.artifact),
      source: d.sourceOrigin,
      r: d.reviewStatus,
      c: d.diskChecks.map((x) => [x.worktreeKey, x.status, x.actualSha256]),
    })),
    tasks, bindings, candidates, runs,
    receipts: allReceipts,
    perms: overview.permissionsSnapshot,
    backupVerified: backupStatus.verified,
    releaseStatus: releaseStatus.status,
    historyLimit: config.historyLimit,
    uncheckedOutBranches,
    localTrackingRef: latestProjectSnapshot?.overview.versionContext.trackingRef ?? null,
  };
  const fingerprint = sha256(JSON.stringify(fpPayload));

  return { overview, fingerprint, parsedSources, consistencyToken };
}

/**
 * Atomic double-read wrapper for cross-worktree evaluation (Section 5 reliability invariant):
 * Verifies shared refs, worktree heads/digests, and manifests did NOT shift mid-read so
 * mixed cross-worktree snapshots are NEVER published!
 */
export function evaluateProjectWorktreeDoubleCheck(
  input: EvaluateWorktreeInput,
):
  | { ok: true; overview: ProjectWorktreeOverview; fingerprint: string; parsedSources: ParsedDeliverySource[] }
  | { ok: false; reason: string } {
  const { workspace: ws, config } = input;
  if (ws.revoked) return { ok: false, reason: 'workspace_revoked' };
  if (ws.reauthRequired) return { ok: false, reason: 'reauth_required' };

  const evaluated = evaluateProjectWorktreeOverview(input);

  const dirsB = primaryGitDirs(ws);
  const after = snapshotConsistencyToken(ws, config, dirsB);
  if (!after.ok) return after;

  if (evaluated.consistencyToken !== after.token) {
    return {
      ok: false,
      reason: 'inconsistent_cross_tree_read: 读取期间工作树提交、未提交状态或主线引用发生变化，已放弃发布混合结果',
    };
  }

  return {
    ok: true,
    overview: evaluated.overview,
    fingerprint: evaluated.fingerprint,
    parsedSources: evaluated.parsedSources,
  };
}
