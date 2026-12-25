import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  BASE_SAFE_GIT_ARGS,
  buildSafeGitEnv,
  inspectRepoGitConfigSafety,
  isPathStrictlyInside,
  normalizeForCompare,
  readBoundedFileInScope,
  resolveGitAdminDirsPureNode,
  resolveTrustedGitExecutable,
  ScopeSecurityError,
  sha256,
  validateAuthorizedRoot,
  verifyRootIntegrity,
} from './scope.js';
import type {
  AuthorizedWorktreeEntry,
  BoundedHistoryEntry,
  CommitComparison,
  WorkflowMode,
  WorktreeRegistryEntry,
  WorktreeRegistryPreview,
  WorktreeSampleState,
  WorktreeWorkingCopy,
} from './types.js';

const FULL_OID_RE = /^[0-9a-f]{40}$/i;
const SHORT_HEX_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_REF_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SAFE_SUBPATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const MAX_STATUS_PATHS = 50;
const MAX_ADMIN_FILE_BYTES = 128 * 1024;
const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_LIMIT = 500;
const MIN_HISTORY_LIMIT = 5;

function nowIso(): string {
  return new Date().toISOString();
}

export function isSafeGitRefInput(val: string): boolean {
  const s = val.trim();
  if (!s || s.length > 200) return false;
  if (s === 'HEAD') return true;
  if (s.startsWith('-') || s.includes('..') || s.includes('@{') || s.includes('^') || s.includes('~') || s.includes(':')) {
    return false;
  }
  return SAFE_REF_RE.test(s);
}

export function isSafeSubpath(val: string): boolean {
  const s = val.trim().replace(/\\/g, '/');
  if (!s || s.length > 240 || s.startsWith('/') || s.includes('..')) return false;
  return SAFE_SUBPATH_RE.test(s);
}

export function clampHistoryLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return 80;
  return Math.max(MIN_HISTORY_LIMIT, Math.min(MAX_HISTORY_LIMIT, Math.floor(limit)));
}

export type ResolvedGitDirs = {
  isGitRepo: boolean;
  gitAvailable: boolean;
  worktreeRoot: string | null;
  gitDir: string | null;
  commonDir: string | null;
  repoInstanceId: string | null;
  adminId: string | null;
  isMainWorktree: boolean;
  overrideArgs: string[];
  overrideConfigPairs: [string, string][];
  error: string | null;
};

/**
 * Resolves Git directories strictly for an ALREADY AUTHORIZED directory and verifies
 * repo-local Git config safety before any further Git command is allowed.
 */
export function resolveSafeGitDirs(realRootPath: string): ResolvedGitDirs {
  const empty: ResolvedGitDirs = {
    isGitRepo: false,
    gitAvailable: true,
    worktreeRoot: null,
    gitDir: null,
    commonDir: null,
    repoInstanceId: null,
    adminId: null,
    isMainWorktree: false,
    overrideArgs: [],
    overrideConfigPairs: [],
    error: null,
  };

  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe) {
    return { ...empty, gitAvailable: false, error: 'git_not_installed' };
  }
  if (isPathStrictlyInside(realRootPath, gitExe)) {
    return { ...empty, gitAvailable: false, error: 'git_executable_inside_workspace_rejected' };
  }

  const pure = resolveGitAdminDirsPureNode(realRootPath);
  if (!pure.ok) {
    if (!pure.isGitRepo) return empty;
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot: realRootPath,
      error: pure.error,
    };
  }

  const { worktreeRoot, gitDir, commonDir } = pure;
  const safety = inspectRepoGitConfigSafety(gitDir, commonDir);
  if (!safety.safe) {
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot,
      gitDir,
      commonDir,
      error: safety.reason,
    };
  }

  const isMainWorktree = normalizeForCompare(gitDir) === normalizeForCompare(commonDir);
  const adminId = isMainWorktree ? 'main' : basename(gitDir);
  const repoInstanceId = sha256(normalizeForCompare(commonDir));

  return {
    isGitRepo: true,
    gitAvailable: true,
    worktreeRoot,
    gitDir,
    commonDir,
    repoInstanceId,
    adminId,
    isMainWorktree,
    overrideArgs: safety.overrideArgs,
    overrideConfigPairs: safety.overrideConfigPairs,
    error: null,
  };
}

function pairsFromOverrideArgs(overrideArgs: string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < overrideArgs.length; i += 2) {
    if (overrideArgs[i] !== '-c') continue;
    const eq = overrideArgs[i + 1].indexOf('=');
    if (eq > 0) {
      pairs.push([overrideArgs[i + 1].slice(0, eq), overrideArgs[i + 1].slice(eq + 1)]);
    }
  }
  return pairs;
}

function execSafeGitText(
  realRootPath: string,
  overrideArgs: string[],
  args: string[],
  timeout = 3500,
): { ok: true; stdout: string } | { ok: false; code: number | null; stderr: string } {
  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe || isPathStrictlyInside(realRootPath, gitExe)) {
    return { ok: false, code: null, stderr: 'git_unavailable' };
  }
  try {
    const stdout = execFileSync(gitExe, [...BASE_SAFE_GIT_ARGS, ...overrideArgs, ...args], {
      cwd: realRootPath,
      env: buildSafeGitEnv(pairsFromOverrideArgs(overrideArgs)),
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (err: unknown) {
    const e = err as { status?: number; stderr?: Buffer | string; message?: string };
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf8')
          : e.message ?? String(err);
    return { ok: false, code: typeof e.status === 'number' ? e.status : null, stderr: stderr.trim() };
  }
}

function readSafeAdminText(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ADMIN_FILE_BYTES) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parsePackedRefs(commonDir: string): { map: Map<string, string>; incomplete: boolean } {
  const map = new Map<string, string>();
  const packedPath = join(commonDir, 'packed-refs');
  let st;
  try {
    st = lstatSync(packedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { map, incomplete: code !== 'ENOENT' };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PACKED_REFS_BYTES) {
    return { map, incomplete: true };
  }
  let raw: string;
  try {
    raw = readFileSync(packedPath, 'utf8');
  } catch {
    return { map, incomplete: true };
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('^')) continue;
    const sp = t.indexOf(' ');
    if (sp !== 40) continue;
    const oid = t.slice(0, 40).toLowerCase();
    const ref = t.slice(41).trim();
    if (FULL_OID_RE.test(oid) && ref) {
      map.set(ref, oid);
    }
  }
  return { map, incomplete: false };
}

function resolveRefPureNode(commonDir: string, refName: string, packed: Map<string, string>, depth = 0): string | null {
  if (depth > 5) return null;
  if (!refName.startsWith('refs/') || refName.includes('..') || refName.includes('\\')) return null;
  const loosePath = join(commonDir, ...refName.split('/'));
  const loose = readSafeAdminText(loosePath)?.trim();
  if (loose) {
    if (FULL_OID_RE.test(loose)) return loose.toLowerCase();
    if (loose.startsWith('ref:')) {
      return resolveRefPureNode(commonDir, loose.slice(4).trim(), packed, depth + 1);
    }
  }
  return packed.get(refName) ?? null;
}

function parseHeadFilePureNode(
  commonDir: string,
  headFilePath: string,
  packed: Map<string, string>,
): { headRef: string | null; headBranch: string | null; headOid: string | null; detached: boolean } {
  const raw = readSafeAdminText(headFilePath)?.trim();
  if (!raw) {
    return { headRef: null, headBranch: null, headOid: null, detached: false };
  }
  if (raw.startsWith('ref:')) {
    const ref = raw.slice(4).trim();
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    const oid = resolveRefPureNode(commonDir, ref, packed);
    return { headRef: ref, headBranch: branch, headOid: oid, detached: false };
  }
  if (FULL_OID_RE.test(raw)) {
    return { headRef: null, headBranch: null, headOid: raw.toLowerCase(), detached: true };
  }
  return { headRef: null, headBranch: null, headOid: null, detached: false };
}

function collectLocalBranchesPureNode(commonDir: string, packed: Map<string, string>): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const [ref, oid] of packed.entries()) {
    if (ref.startsWith('refs/heads/')) {
      map.set(ref.slice('refs/heads/'.length), oid);
    }
  }
  const headsRoot = join(commonDir, 'refs', 'heads');
  const walk = (dir: string, prefix: string) => {
    let entries;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      const next = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, next);
      } else if (ent.isFile()) {
        const oid = resolveRefPureNode(commonDir, `refs/heads/${next}`, packed);
        map.set(next, oid);
      }
    }
  };
  walk(headsRoot, '');
  return map;
}

/**
 * Detects project Git workflow mode ONLY from explicitly approved project convention documents
 * (never guessed by project name, branch prefix, tool name, directory name, or hash).
 */
export function detectProjectWorkflowMode(
  rootPath: string,
  realRootPath: string,
  allowedPaths: string[],
): { mode: WorkflowMode; reason: string } {
  const checkFiles = ['AGENTS.md', 'docs/CURRENT_HANDOFF.md', 'docs/ARCHITECTURE.md'];
  const allowedSet = new Set(allowedPaths);
  const texts: { rel: string; text: string }[] = [];

  for (const rel of checkFiles) {
    if (!allowedSet.has(rel)) continue;
    try {
      const buf = readBoundedFileInScope(rootPath, realRootPath, rel, 256 * 1024);
      if (!buf.includes(0)) {
        texts.push({ rel, text: buf.toString('utf8') });
      }
    } catch {
      // ignore missing/unreadable
    }
  }

  for (const { rel, text } of texts) {
    // Exclude fenced code blocks and example lines so rule examples NEVER trigger workflow modes!
    const stripped = text.replace(/```[\s\S]*?```/g, '');
    if (/主仓\s*`?main`?\s*直接单写|不强制(?:所有阶段)?建(?:开发)?分支|main\s*直接单写/.test(stripped)) {
      return {
        mode: 'main_single_writer',
        reason: `依据 ${rel} 声明采用主仓 main 直接单写模式（不强制任务分支）。`,
      };
    }
    if (/每个可独立验收的功能从已核实的\s*`?main`?\s*建一条短期分支|短期任务分支/.test(stripped)) {
      return {
        mode: 'short_task_branch',
        reason: `依据 ${rel} 声明按独立交付目标使用短期任务分支（单写入者工作流）。`,
      };
    }
  }

  return {
    mode: 'unspecified',
    reason: '已批准项目约定未声明固定分支策略，保持「未指定」（可由负责人按需选定）。',
  };
}

/**
 * Pure-Node preview of the Git common-admin worktree registry.
 * CRITICAL SECURITY INVARIANT: Reads ONLY inside `<commonDir>` and NEVER probes, stats,
 * or opens any unauthorized sibling worktree directory on disk!
 */
export function previewWorktreeRegistry(
  workspaceId: string,
  rootPath: string,
  realRootPath: string,
  allowGit: boolean,
  allowedPaths: string[],
  existingAuthorized: AuthorizedWorktreeEntry[],
): WorktreeRegistryPreview {
  const privacyBoundaryNotes = [
    '仅读取当前已授权仓库的共同 Git 管理目录（.git / worktrees/*/gitdir 与 HEAD），不探测未授权的兄弟目录。',
    '未单独勾选授权的兄弟工作树仅展示登记元数据，绝不宣称“干净”、不读其未提交内容、不读其忽略文件或构建包。',
    '具有相同远端 URL、路径名或提交号的不同克隆不会自动合并，仅按共同 Git 管理目录实例身份交叉核对。',
    '支持随时关闭历史读取、单棵撤权或退回手动逐棵选择目录。',
  ];

  const workflow = detectProjectWorkflowMode(rootPath, realRootPath, allowedPaths);

  if (!allowGit) {
    return {
      workspaceId,
      isGitRepo: false,
      gitAuthorized: false,
      repoInstanceId: null,
      commonDirHint: null,
      primaryAdminId: null,
      entries: [],
      uncheckedOutBranches: [],
      detectedWorkflowMode: workflow.mode,
      detectedWorkflowReason: workflow.reason,
      privacyBoundaryNotes,
      fallbackManualPickReason: '当前项目未开启「只读 Git 元数据」授权；如需跨工作树对照，请先在范围页开启 Git 授权或手动逐棵添加目录。',
      error: null,
    };
  }

  try {
    verifyRootIntegrity(rootPath, realRootPath);
  } catch (err) {
    return {
      workspaceId,
      isGitRepo: false,
      gitAuthorized: true,
      repoInstanceId: null,
      commonDirHint: null,
      primaryAdminId: null,
      entries: [],
      uncheckedOutBranches: [],
      detectedWorkflowMode: workflow.mode,
      detectedWorkflowReason: workflow.reason,
      privacyBoundaryNotes,
      fallbackManualPickReason: '授权根目录当前离线或身份改变，无法读取登记信息。',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo || !dirs.commonDir || !dirs.gitDir || !dirs.repoInstanceId) {
    return {
      workspaceId,
      isGitRepo: dirs.isGitRepo,
      gitAuthorized: true,
      repoInstanceId: null,
      commonDirHint: null,
      primaryAdminId: null,
      entries: [],
      uncheckedOutBranches: [],
      detectedWorkflowMode: workflow.mode,
      detectedWorkflowReason: workflow.reason,
      privacyBoundaryNotes,
      fallbackManualPickReason: dirs.error
        ? `Git 共同管理目录不可安全读取（${dirs.error}），已退回手动逐棵选择。`
        : '当前目录不是 Git 仓库（无 Git 登记），仍可按纯文件快照与手动交付清单核对。',
      error: dirs.error,
    };
  }

  const { map: packed } = parsePackedRefs(dirs.commonDir);
  const allBranches = collectLocalBranchesPureNode(dirs.commonDir, packed);
  const checkedOutBranches = new Set<string>();
  const entries: WorktreeRegistryEntry[] = [];

  const findAuth = (regPath: string, adminId: string): AuthorizedWorktreeEntry | undefined => {
    const normReg = normalizeForCompare(resolve(regPath));
    return existingAuthorized.find(
      (a) =>
        normalizeForCompare(a.realRootPath) === normReg ||
        normalizeForCompare(a.rootPath) === normReg ||
        (a.expectedAdminId !== null && a.expectedAdminId === adminId && a.expectedRepoInstanceId === dirs.repoInstanceId),
    );
  };

  // 1. Main worktree entry (from <commonDir>/HEAD — zero probing of main dir if primary is a linked tree!)
  const commonBase = basename(dirs.commonDir);
  if (commonBase.toLowerCase() === '.git') {
    const mainRegPath = dirname(dirs.commonDir);
    const head = parseHeadFilePureNode(dirs.commonDir, join(dirs.commonDir, 'HEAD'), packed);
    if (head.headBranch) checkedOutBranches.add(head.headBranch);
    const isPrimary = normalizeForCompare(mainRegPath) === normalizeForCompare(realRootPath);
    const existing = findAuth(mainRegPath, 'main');
    entries.push({
      adminId: 'main',
      isMainWorktree: true,
      isPrimaryWorkspace: isPrimary,
      registeredPath: mainRegPath,
      suggestedAlias: `主工作树 (${head.headBranch ?? (head.detached ? 'detached' : 'unborn')})`,
      headRef: head.headRef,
      headBranch: head.headBranch,
      headOid: head.headOid,
      detached: head.detached,
      locked: false,
      alreadyAuthorized: isPrimary || Boolean(existing),
      authorizedWorktreeKey: isPrimary ? 'primary' : (existing?.worktreeKey ?? null),
      registryNote: isPrimary ? '当前项目主授权位置' : '共同管理目录登记的主工作树（未单独授权前不探测该目录）',
    });
  }

  // 2. Linked worktrees from <commonDir>/worktrees/<adminId>/ (strictly inside commonDir!)
  const wtAdminParent = join(dirs.commonDir, 'worktrees');
  try {
    if (existsSync(wtAdminParent)) {
      const pst = lstatSync(wtAdminParent);
      if (!pst.isSymbolicLink() && pst.isDirectory()) {
        const subdirs = readdirSync(wtAdminParent, { withFileTypes: true });
        for (const ent of subdirs) {
          if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
          const adminId = ent.name;
          const adminPath = join(wtAdminParent, adminId);
          const gitdirText = readSafeAdminText(join(adminPath, 'gitdir'))?.trim();
          if (!gitdirText) continue;
          // gitdir file stores `<worktreeRoot>/.git`
          const normalizedGitFile = resolve(adminPath, gitdirText);
          const regPath =
            basename(normalizedGitFile).toLowerCase() === '.git'
              ? dirname(normalizedGitFile)
              : normalizedGitFile;
          const head = parseHeadFilePureNode(dirs.commonDir, join(adminPath, 'HEAD'), packed);
          if (head.headBranch) checkedOutBranches.add(head.headBranch);
          const locked = existsSync(join(adminPath, 'locked'));
          const isPrimary = normalizeForCompare(regPath) === normalizeForCompare(realRootPath);
          const existing = findAuth(regPath, adminId);
          entries.push({
            adminId,
            isMainWorktree: false,
            isPrimaryWorkspace: isPrimary,
            registeredPath: regPath,
            suggestedAlias: head.headBranch
              ? `工作树 ${head.headBranch}`
              : head.detached
                ? `分离头工作树 (${adminId.slice(0, 12)})`
                : `工作树 (${adminId.slice(0, 12)})`,
            headRef: head.headRef,
            headBranch: head.headBranch,
            headOid: head.headOid,
            detached: head.detached,
            locked,
            alreadyAuthorized: isPrimary || Boolean(existing),
            authorizedWorktreeKey: isPrimary ? 'primary' : (existing?.worktreeKey ?? null),
            registryNote: isPrimary
              ? '当前项目主授权位置'
              : locked
                ? '登记工作树（已锁定；未授权前不探测磁盘）'
                : '登记工作树（未授权前仅显示登记信息，不探测磁盘）',
          });
        }
      }
    }
  } catch {
    // non-fatal; return entries gathered so far
  }

  const uncheckedOutBranches: { branch: string; oid: string | null }[] = [];
  for (const [branch, oid] of allBranches.entries()) {
    if (!checkedOutBranches.has(branch)) {
      uncheckedOutBranches.push({ branch, oid });
    }
  }
  uncheckedOutBranches.sort((a, b) => a.branch.localeCompare(b.branch));

  return {
    workspaceId,
    isGitRepo: true,
    gitAuthorized: true,
    repoInstanceId: dirs.repoInstanceId,
    commonDirHint: basename(dirname(dirs.commonDir)) + '/' + basename(dirs.commonDir),
    primaryAdminId: dirs.adminId,
    entries,
    uncheckedOutBranches,
    detectedWorkflowMode: workflow.mode,
    detectedWorkflowReason: workflow.reason,
    privacyBoundaryNotes,
    fallbackManualPickReason: null,
    error: null,
  };
}

function unknownWorkingCopy(note: string): WorktreeWorkingCopy {
  return {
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
    note,
  };
}

type BatchCheckItem =
  | { found: true; type: string; oid: string }
  | { found: false };

function execSafeGitBatchCheck(
  realRootPath: string,
  overrideArgs: string[],
  specs: string[],
  timeout = 3000,
): BatchCheckItem[] | null {
  if (!specs.length) return [];
  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe || isPathStrictlyInside(realRootPath, gitExe)) return null;
  try {
    const stdout = execFileSync(
      gitExe,
      [...BASE_SAFE_GIT_ARGS, ...overrideArgs, 'cat-file', '--batch-check=%(objecttype) %(objectname)'],
      {
        cwd: realRootPath,
        env: buildSafeGitEnv(pairsFromOverrideArgs(overrideArgs)),
        input: `${specs.join('\n')}\n`,
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const lines = stdout.split(/\r?\n/);
    const out: BatchCheckItem[] = [];
    for (let i = 0; i < specs.length; i++) {
      const line = (lines[i] ?? '').trim();
      const parts = line.split(/\s+/);
      if (parts.length === 2 && FULL_OID_RE.test(parts[1])) {
        out.push({ found: true, type: parts[0], oid: parts[1].toLowerCase() });
      } else {
        out.push({ found: false });
      }
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Resolves a safe ref or unambiguous short/full commit OID strictly within an authorized Git repo.
 */
export function resolveCommitOidInRepo(
  realRootPath: string,
  overrideArgs: string[],
  refOrOid: string,
): { ok: true; oid: string } | { ok: false; reason: 'invalid_ref' | 'ambiguous_short_hash' | 'not_found' } {
  const raw = refOrOid.trim();
  if (!raw) return { ok: false, reason: 'invalid_ref' };

  if (FULL_OID_RE.test(raw)) {
    const batch = execSafeGitBatchCheck(realRootPath, overrideArgs, [`${raw}^{commit}`], 2000);
    const item = batch?.[0];
    if (item?.found && item.type === 'commit') {
      return { ok: true, oid: item.oid };
    }
    return { ok: false, reason: 'not_found' };
  }

  if (SHORT_HEX_RE.test(raw)) {
    // Must use `rev-parse --verify` so ambiguous short prefixes report `ambiguous` on stderr
    // (whereas `cat-file --batch-check` writes `<short>^{commit} missing` to stdout).
    const res = execSafeGitText(realRootPath, overrideArgs, ['rev-parse', '--verify', `${raw}^{commit}`], 2000);
    if (res.ok && FULL_OID_RE.test(res.stdout.trim())) {
      return { ok: true, oid: res.stdout.trim().toLowerCase() };
    }
    if (!res.ok && /ambiguous/i.test(res.stderr)) {
      return { ok: false, reason: 'ambiguous_short_hash' };
    }
    return { ok: false, reason: 'not_found' };
  }

  if (!isSafeGitRefInput(raw)) {
    return { ok: false, reason: 'invalid_ref' };
  }

  // Fast pure-Node resolution for HEAD, refs/heads/*, refs/remotes/* (0 git.exe spawns).
  // Falls through to Git whenever packed-refs is oversized/unreadable or repo uses reftable!
  const pureDirs = resolveGitAdminDirsPureNode(realRootPath);
  if (pureDirs.ok) {
    const { map: packed, incomplete: packedIncomplete } = parsePackedRefs(pureDirs.commonDir);
    const isReftable = existsSync(join(pureDirs.commonDir, 'reftable'));
    const pureCanProveAbsence = !packedIncomplete && !isReftable;
    if (raw === 'HEAD') {
      const head = parseHeadFilePureNode(pureDirs.commonDir, join(pureDirs.gitDir, 'HEAD'), packed);
      if (head.headOid) return { ok: true, oid: head.headOid };
      if (pureCanProveAbsence && head.headRef !== 'refs/heads/.invalid') {
        return { ok: false, reason: 'not_found' };
      }
    } else if (raw.startsWith('refs/heads/') || raw.startsWith('refs/remotes/')) {
      const oid = resolveRefPureNode(pureDirs.commonDir, raw, packed);
      if (oid) return { ok: true, oid };
      if (pureCanProveAbsence) return { ok: false, reason: 'not_found' };
    } else if (!raw.startsWith('refs/')) {
      const headOid = resolveRefPureNode(pureDirs.commonDir, `refs/heads/${raw}`, packed);
      if (headOid) return { ok: true, oid: headOid };
      const remOid = resolveRefPureNode(pureDirs.commonDir, `refs/remotes/${raw}`, packed);
      if (remOid) return { ok: true, oid: remOid };
      const tagOid = resolveRefPureNode(pureDirs.commonDir, `refs/tags/${raw}`, packed);
      if (tagOid) {
        const peeled = execSafeGitBatchCheck(realRootPath, overrideArgs, [`refs/tags/${raw}^{commit}`], 2000);
        if (peeled?.[0]?.found && peeled[0].type === 'commit') {
          return { ok: true, oid: peeled[0].oid };
        }
        return { ok: false, reason: 'not_found' };
      }
      if (pureCanProveAbsence) return { ok: false, reason: 'not_found' };
    }
  }

  const candidates =
    raw === 'HEAD' || raw.startsWith('refs/')
      ? [raw]
      : [`refs/heads/${raw}`, `refs/remotes/${raw}`, `refs/tags/${raw}`];
  const batch = execSafeGitBatchCheck(
    realRootPath,
    overrideArgs,
    candidates.map((c) => `${c}^{commit}`),
    2000,
  );
  if (batch) {
    for (const item of batch) {
      if (item.found && item.type === 'commit') return { ok: true, oid: item.oid };
    }
  }
  return { ok: false, reason: 'not_found' };
}

export function isShallowRepo(realRootPath: string, overrideArgs: string[], commonDir?: string | null): boolean {
  let effectiveCommonDir = commonDir ?? null;
  if (!effectiveCommonDir) {
    const pure = resolveGitAdminDirsPureNode(realRootPath);
    if (pure.ok) effectiveCommonDir = pure.commonDir;
  }
  if (effectiveCommonDir) {
    try {
      const st = lstatSync(join(effectiveCommonDir, 'shallow'));
      return !st.isSymbolicLink() && st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }
  const res = execSafeGitText(realRootPath, overrideArgs, ['rev-parse', '--is-shallow-repository'], 1500);
  return res.ok && res.stdout.trim() === 'true';
}

export function getCommitAuthorIso(realRootPath: string, overrideArgs: string[], oid: string): string | null {
  if (!FULL_OID_RE.test(oid)) return null;
  const res = execSafeGitText(realRootPath, overrideArgs, ['show', '-s', '--format=%cI', oid], 2000);
  if (!res.ok) return null;
  const val = res.stdout.trim();
  return val || null;
}

/**
 * Compares two commits strictly within the SAME local repository instance (`repoInstanceId`).
 * Distinguishes: mainOnly/targetOnly & direction, historical inclusion (`mainContainsTarget` vs
 * `targetContainsMain`), topological fast-forward only, divergence, no common history, shallow history,
 * identical tree across different commits (cherry-pick / rebase / squash / revert), and scoped subpaths!
 */
export function compareCommitsInRepo(input: {
  realRootPath: string;
  overrideArgs: string[];
  repoInstanceId: string;
  commonDir?: string | null;
  baseLabel: string;
  baseRef: string;
  targetLabel: string;
  targetRef: string;
  subpaths?: string[];
}): CommitComparison {
  const { realRootPath, overrideArgs, repoInstanceId, baseLabel, baseRef, targetLabel, targetRef } = input;
  const shallowHistory = isShallowRepo(realRootPath, overrideArgs, input.commonDir);
  const validSubpaths = (input.subpaths ?? []).filter((s) => isSafeSubpath(s));

  const failCompare = (
    baseOid: string | null,
    targetOid: string | null,
    errMsg: string,
  ): CommitComparison => ({
    repoInstanceId,
    baseLabel,
    baseRef,
    baseOid,
    targetLabel,
    targetRef,
    targetOid,
    mainOnlyCount: null,
    targetOnlyCount: null,
    directionSummary: '无法比较（对象不可解析）',
    mainContainsTarget: null,
    targetContainsMain: null,
    canFastForwardMainToTarget: null,
    diverged: false,
    noCommonHistory: false,
    shallowHistory,
    commonAncestorOid: null,
    sameTreeAsBase: null,
    scopedTrees: [],
    note: errMsg,
    error: errMsg,
  });

  // Resolve ref names / short hashes without redundant spawns when full OIDs are already supplied.
  const baseTrim = baseRef.trim();
  const targetTrim = targetRef.trim();
  let baseCandidate: string | null = null;
  let baseFailReason: string | null = null;
  let targetCandidate: string | null = null;
  let targetFailReason: string | null = null;

  if (FULL_OID_RE.test(baseTrim)) {
    baseCandidate = baseTrim.toLowerCase();
  } else {
    const r = resolveCommitOidInRepo(realRootPath, overrideArgs, baseTrim);
    if (r.ok) baseCandidate = r.oid;
    else baseFailReason = r.reason;
  }

  if (FULL_OID_RE.test(targetTrim)) {
    targetCandidate = targetTrim.toLowerCase();
  } else if (targetTrim === baseTrim && baseCandidate) {
    targetCandidate = baseCandidate;
  } else {
    const r = resolveCommitOidInRepo(realRootPath, overrideArgs, targetTrim);
    if (r.ok) targetCandidate = r.oid;
    else targetFailReason = r.reason;
  }

  if (!baseCandidate || !targetCandidate) {
    const errMsg = !baseCandidate
      ? `基线引用无法解析 (${baseRef}: ${baseFailReason ?? 'not_found'})`
      : `目标引用无法解析 (${targetRef}: ${targetFailReason ?? 'not_found'})`;
    return failCompare(baseCandidate, targetCandidate, errMsg);
  }

  // Same commit fast-path: ONE single cat-file --batch-check verifies commit + all subpath trees!
  if (baseCandidate === targetCandidate) {
    const specs = [`${baseCandidate}^{commit}`, ...validSubpaths.map((s) => `${baseCandidate}:${s}`)];
    const batch = execSafeGitBatchCheck(realRootPath, overrideArgs, specs, 2500);
    if (!batch || !batch[0]?.found || batch[0].type !== 'commit') {
      return failCompare(null, null, `基线引用无法解析 (${baseRef}: not_found)`);
    }
    const oid = batch[0].oid;
    const scopedTrees: CommitComparison['scopedTrees'] = validSubpaths.map((subpath, idx) => {
      const item = batch[idx + 1];
      const subOid = item?.found && (item.type === 'tree' || item.type === 'blob') ? item.oid : null;
      return {
        subpath,
        baseTree: subOid,
        targetTree: subOid,
        sameTree: subOid !== null ? true : null,
      };
    });
    return {
      repoInstanceId,
      baseLabel,
      baseRef,
      baseOid: oid,
      targetLabel,
      targetRef,
      targetOid: oid,
      mainOnlyCount: 0,
      targetOnlyCount: 0,
      directionSummary: `${baseLabel}独有 0 / ${targetLabel}独有 0（同一提交）`,
      mainContainsTarget: true,
      targetContainsMain: true,
      canFastForwardMainToTarget: false,
      diverged: false,
      noCommonHistory: false,
      shallowHistory,
      commonAncestorOid: oid,
      sameTreeAsBase: true,
      scopedTrees,
      note: shallowHistory
        ? '同一提交；注意当前仓库为浅历史（shallow clone），历史完整性受限。'
        : '基线与目标指向同一提交（注意：同提交不代表两棵工作树忽略产物或工作副本相同）。',
      error: null,
    };
  }

  // Different commits: ONE single cat-file --batch-check verifies both commits, root trees, and all subpaths!
  const specs = [
    `${baseCandidate}^{commit}`,
    `${targetCandidate}^{commit}`,
    `${baseCandidate}^{tree}`,
    `${targetCandidate}^{tree}`,
    ...validSubpaths.flatMap((s) => [`${baseCandidate}:${s}`, `${targetCandidate}:${s}`]),
  ];
  const batch = execSafeGitBatchCheck(realRootPath, overrideArgs, specs, 2500);
  const baseValid = Boolean(batch?.[0]?.found && batch[0].type === 'commit');
  const targetValid = Boolean(batch?.[1]?.found && batch[1].type === 'commit');
  if (!baseValid || !targetValid) {
    const resolvedBase = baseValid && batch?.[0]?.found ? batch[0].oid : null;
    const resolvedTarget = targetValid && batch?.[1]?.found ? batch[1].oid : null;
    const errMsg = !baseValid
      ? `基线引用无法解析 (${baseRef}: not_found)`
      : `目标引用无法解析 (${targetRef}: not_found)`;
    return failCompare(resolvedBase, resolvedTarget, errMsg);
  }

  const baseOid = (batch![0] as { found: true; oid: string }).oid;
  const targetOid = (batch![1] as { found: true; oid: string }).oid;
  const baseTreeItem = batch![2];
  const targetTreeItem = batch![3];
  const sameTreeAsBase =
    baseTreeItem?.found && baseTreeItem.type === 'tree' && targetTreeItem?.found && targetTreeItem.type === 'tree'
      ? baseTreeItem.oid === targetTreeItem.oid
      : null;

  const scopedTrees: CommitComparison['scopedTrees'] = [];
  for (let i = 0; i < validSubpaths.length; i++) {
    const bItem = batch![4 + i * 2];
    const tItem = batch![5 + i * 2];
    const baseTree = bItem?.found && (bItem.type === 'tree' || bItem.type === 'blob') ? bItem.oid : null;
    const targetTree = tItem?.found && (tItem.type === 'tree' || tItem.type === 'blob') ? tItem.oid : null;
    scopedTrees.push({
      subpath: validSubpaths[i],
      baseTree,
      targetTree,
      sameTree: baseTree !== null && targetTree !== null ? baseTree === targetTree : null,
    });
  }

  // Topological comparison: derive ancestor inclusion directly from symmetric-difference counts;
  // only run `git merge-base` when both sides have unique commits (diverged or disjoint roots)!
  const lrRes = execSafeGitText(
    realRootPath,
    overrideArgs,
    ['rev-list', '--left-right', '--count', `${baseOid}...${targetOid}`],
    3500,
  );
  let mainOnlyCount: number | null = null;
  let targetOnlyCount: number | null = null;
  if (lrRes.ok) {
    const parts = lrRes.stdout.trim().split(/\s+/);
    if (parts.length >= 2) {
      const l = Number(parts[0]);
      const r = Number(parts[1]);
      if (Number.isFinite(l) && Number.isFinite(r)) {
        mainOnlyCount = l;
        targetOnlyCount = r;
      }
    }
  }

  let noCommonHistory = false;
  let commonAncestorOid: string | null = null;
  let mainContainsTarget: boolean | null = null;
  let targetContainsMain: boolean | null = null;

  if (mainOnlyCount !== null && targetOnlyCount !== null) {
    if (targetOnlyCount === 0) {
      // Every commit reachable from target is reachable from base => target is ancestor of base.
      commonAncestorOid = targetOid;
      mainContainsTarget = true;
      targetContainsMain = mainOnlyCount === 0;
    } else if (mainOnlyCount === 0) {
      // Every commit reachable from base is reachable from target => base is ancestor of target.
      commonAncestorOid = baseOid;
      mainContainsTarget = false;
      targetContainsMain = true;
    } else {
      // Both sides have exclusive commits: merge-base distinguishes diverged vs disjoint history.
      const mbRes = execSafeGitText(realRootPath, overrideArgs, ['merge-base', baseOid, targetOid], 3000);
      noCommonHistory = !mbRes.ok;
      commonAncestorOid =
        mbRes.ok && FULL_OID_RE.test(mbRes.stdout.trim()) ? mbRes.stdout.trim().toLowerCase() : null;
      mainContainsTarget = false;
      targetContainsMain = false;
    }
  } else {
    const mbRes = execSafeGitText(realRootPath, overrideArgs, ['merge-base', baseOid, targetOid], 3000);
    noCommonHistory = !mbRes.ok;
    commonAncestorOid =
      mbRes.ok && FULL_OID_RE.test(mbRes.stdout.trim()) ? mbRes.stdout.trim().toLowerCase() : null;
    if (!noCommonHistory) {
      const ancTargetInBase = execSafeGitText(
        realRootPath,
        overrideArgs,
        ['merge-base', '--is-ancestor', targetOid, baseOid],
        2000,
      );
      const ancBaseInTarget = execSafeGitText(
        realRootPath,
        overrideArgs,
        ['merge-base', '--is-ancestor', baseOid, targetOid],
        2000,
      );
      mainContainsTarget = ancTargetInBase.ok ? true : ancTargetInBase.code === 1 ? false : null;
      targetContainsMain = ancBaseInTarget.ok ? true : ancBaseInTarget.code === 1 ? false : null;
    }
  }

  if (noCommonHistory) {
    return {
      repoInstanceId,
      baseLabel,
      baseRef,
      baseOid,
      targetLabel,
      targetRef,
      targetOid,
      mainOnlyCount: null,
      targetOnlyCount: null,
      directionSummary: '无共同历史（独立根提交或浅历史截断）',
      mainContainsTarget: false,
      targetContainsMain: false,
      canFastForwardMainToTarget: false,
      diverged: true,
      noCommonHistory: true,
      shallowHistory,
      commonAncestorOid: null,
      sameTreeAsBase,
      scopedTrees,
      note: sameTreeAsBase
        ? '无共同提交历史，但根树内容完全一致（可能为重建提交或孤立历史）。'
        : shallowHistory
          ? '无共同历史（浅仓库历史不完整，无法确认祖先关系）。'
          : '两提交没有共同祖先，不能推导主线包含关系。',
      error: null,
    };
  }

  // Fast-forward is strictly a topological condition (main is strict ancestor of target); NEVER acceptance/authorization!
  const canFastForwardMainToTarget =
    mainContainsTarget === false && targetContainsMain === true;
  const diverged =
    mainOnlyCount !== null && targetOnlyCount !== null && mainOnlyCount > 0 && targetOnlyCount > 0;

  let directionSummary =
    mainOnlyCount !== null && targetOnlyCount !== null
      ? `${baseLabel}独有 ${mainOnlyCount} / ${targetLabel}独有 ${targetOnlyCount}`
      : '提交计数不可用';

  const notes: string[] = [];
  if (mainContainsTarget === true) {
    notes.push(`${baseLabel}历史已包含${targetLabel}（目标落后或已被合入）。`);
  } else if (targetContainsMain === true) {
    notes.push(
      `${targetLabel}已包含${baseLabel}（注意：任务分支吸收主线不代表主线已包含任务；仅拓扑上可快进，不代表负责人接受或合入授权）。`,
    );
  } else if (diverged) {
    notes.push(`${baseLabel}与${targetLabel}已分叉（共同祖先仅作拓扑参考，不能代替明确任务起点）。`);
  }
  if (sameTreeAsBase === true) {
    notes.push('提交号不同但整棵代码树内容相同（可能为挑拣、变基、压缩合入或回退）。');
  }
  if (shallowHistory) {
    notes.push('当前为浅克隆仓库（shallow history），提交计数与历史包含关系可能不完整。');
  }

  return {
    repoInstanceId,
    baseLabel,
    baseRef,
    baseOid,
    targetLabel,
    targetRef,
    targetOid,
    mainOnlyCount,
    targetOnlyCount,
    directionSummary,
    mainContainsTarget,
    targetContainsMain,
    canFastForwardMainToTarget,
    diverged,
    noCommonHistory: false,
    shallowHistory,
    commonAncestorOid,
    sameTreeAsBase,
    scopedTrees,
    note: notes.join(' '),
    error: null,
  };
}

/**
 * Inspects an explicitly authorized worktree directory with strict identity cross-checking:
 * - Verifies directory integrity (no symlink/junction swap)
 * - Cross-checks repoInstanceId (same commonDir) and adminId (detects path reuse / separate clone!)
 * - Runs hardened `git status --porcelain=v2 -z --branch --untracked-files=all` separating
 *   staged / unstaged / visible untracked / conflicted files
 */
export function inspectAuthorizedWorktree(input: {
  entry: AuthorizedWorktreeEntry;
  allowGit: boolean;
  primaryRepoInstanceId: string | null;
  primaryRootPath: string;
  primaryOverrideArgs: string[];
  mainlineRef: string;
  mainlineOid: string | null;
  isPrimaryWorkspace: boolean;
  compareSubpaths?: string[];
}): WorktreeSampleState {
  const { entry, primaryRepoInstanceId, isPrimaryWorkspace } = input;
  const sampledAt = nowIso();

  if (entry.reauthRequired) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: entry.expectedAdminId,
      isMainWorktree: entry.expectedAdminId === 'main',
      isPrimaryWorkspace,
      authorizationState: 'reauth_required',
      repoInstanceId: entry.expectedRepoInstanceId,
      sameRepoInstance: Boolean(
        primaryRepoInstanceId && entry.expectedRepoInstanceId === primaryRepoInstanceId,
      ),
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy('从备份恢复后待重新授权，未读取该工作树磁盘与 Git 状态。'),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: 'reauth_required',
    };
  }

  try {
    verifyRootIntegrity(entry.rootPath, entry.realRootPath);
  } catch (err) {
    const code = err instanceof ScopeSecurityError ? err.code : 'offline';
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: entry.expectedAdminId,
      isMainWorktree: entry.expectedAdminId === 'main',
      isPrimaryWorkspace,
      authorizationState: code === 'root_identity_changed' || code === 'symlink_or_junction_rejected' ? 'identity_mismatch' : 'offline',
      repoInstanceId: entry.expectedRepoInstanceId,
      sameRepoInstance: Boolean(
        primaryRepoInstanceId && entry.expectedRepoInstanceId === primaryRepoInstanceId,
      ),
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy(`工作树目录当前不可读或身份已变（${code}），绝不宣称干净。`),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const dirs = input.allowGit ? resolveSafeGitDirs(entry.realRootPath) : null;
  if (!dirs?.isGitRepo) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: null,
      isMainWorktree: false,
      isPrimaryWorkspace,
      authorizationState: dirs && entry.expectedRepoInstanceId ? 'identity_mismatch' : 'authorized',
      repoInstanceId: null,
      sameRepoInstance: false,
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy(
        !dirs ? '未授权 Git，未读取工作树状态。' : entry.expectedRepoInstanceId
          ? '目录不再是原 Git 仓库（疑似路径复用或移除 .git）。'
          : '非 Git 目录（纯文件模式，无 Git 干净状态判定）。',
      ),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: dirs ? dirs.error : 'git_not_authorized',
    };
  }

  if (dirs.error) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: dirs.adminId,
      isMainWorktree: dirs.isMainWorktree,
      isPrimaryWorkspace,
      authorizationState: 'unsafe_config',
      repoInstanceId: dirs.repoInstanceId,
      sameRepoInstance: Boolean(primaryRepoInstanceId && dirs.repoInstanceId === primaryRepoInstanceId),
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy(`Git 配置安全检查拦截（${dirs.error}），未读取状态。`),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: dirs.error,
    };
  }

  // Identity cross-check: detect path reuse (different repoInstanceId or unexpected adminId)!
  const repoMismatch = Boolean(
    entry.expectedRepoInstanceId && dirs.repoInstanceId !== entry.expectedRepoInstanceId,
  );
  const adminMismatch = Boolean(
    entry.expectedAdminId && dirs.adminId && dirs.adminId !== entry.expectedAdminId,
  );
  const sameRepoInstance = Boolean(
    primaryRepoInstanceId && dirs.repoInstanceId === primaryRepoInstanceId,
  );

  if (repoMismatch || adminMismatch) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: dirs.adminId,
      isMainWorktree: dirs.isMainWorktree,
      isPrimaryWorkspace,
      authorizationState: 'identity_mismatch',
      repoInstanceId: dirs.repoInstanceId,
      sameRepoInstance,
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy(
        repoMismatch
          ? '路径复用警示：该目录当前属于另一个本机仓库实例（不同 commonDir），禁止自动合并。'
          : `工作树管理身份已变（预期 ${entry.expectedAdminId}，实际 ${dirs.adminId}），需重新确认。`,
      ),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: repoMismatch ? 'repo_instance_mismatch' : 'worktree_admin_id_mismatch',
    };
  }

  // Hardened read-only porcelain v2 status
  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe || isPathStrictlyInside(entry.realRootPath, gitExe)) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: dirs.adminId,
      isMainWorktree: dirs.isMainWorktree,
      isPrimaryWorkspace,
      authorizationState: 'authorized',
      repoInstanceId: dirs.repoInstanceId,
      sameRepoInstance,
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy('Git 可执行文件不可用。'),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: 'git_unavailable',
    };
  }

  let statusBuf: Buffer;
  try {
    statusBuf = execFileSync(
      gitExe,
      [
        ...BASE_SAFE_GIT_ARGS,
        ...dirs.overrideArgs,
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--untracked-files=all',
      ],
      {
        cwd: entry.realRootPath,
        env: buildSafeGitEnv(dirs.overrideConfigPairs),
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    return {
      worktreeKey: entry.worktreeKey,
      alias: entry.alias,
      adminId: dirs.adminId,
      isMainWorktree: dirs.isMainWorktree,
      isPrimaryWorkspace,
      authorizationState: 'authorized',
      repoInstanceId: dirs.repoInstanceId,
      sameRepoInstance,
      sampledAt,
      headOid: null,
      branch: null,
      detached: false,
      unbornHead: false,
      workingCopy: unknownWorkingCopy(`git status 读取失败：${err instanceof Error ? err.message : String(err)}`),
      backupBasis: 'unknown',
      vsMainline: null,
      roleHint: entry.roleHint,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const records = statusBuf.toString('utf8').split('\0');
  let headOid: string | null = null;
  let branch: string | null = null;
  let detached = false;
  let unbornHead = false;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let conflictedCount = 0;
  const stagedPaths: string[] = [];
  const unstagedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const conflictedPaths: string[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith('# branch.oid ')) {
      const oid = rec.slice('# branch.oid '.length).trim();
      if (oid === '(initial)') {
        unbornHead = true;
        headOid = null;
      } else if (FULL_OID_RE.test(oid)) {
        headOid = oid.toLowerCase();
      }
    } else if (rec.startsWith('# branch.head ')) {
      const b = rec.slice('# branch.head '.length).trim();
      if (b === '(detached)') {
        detached = true;
        branch = null;
      } else {
        branch = b;
      }
    } else if (rec.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const xy = rec.slice(2, 4);
      const pathPart = rec.split(' ').slice(8).join(' ');
      if (xy[0] && xy[0] !== '.') {
        stagedCount++;
        if (stagedPaths.length < MAX_STATUS_PATHS) stagedPaths.push(pathPart);
      }
      if (xy[1] && xy[1] !== '.') {
        unstagedCount++;
        if (unstagedPaths.length < MAX_STATUS_PATHS) unstagedPaths.push(pathPart);
      }
    } else if (rec.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const xy = rec.slice(2, 4);
      const pathPart = rec.split(' ').slice(9).join(' ');
      if (xy[0] && xy[0] !== '.') {
        stagedCount++;
        if (stagedPaths.length < MAX_STATUS_PATHS) stagedPaths.push(pathPart);
      }
      if (xy[1] && xy[1] !== '.') {
        unstagedCount++;
        if (unstagedPaths.length < MAX_STATUS_PATHS) unstagedPaths.push(pathPart);
      }
      i++; // consume origPath
    } else if (rec.startsWith('u ')) {
      const pathPart = rec.split(' ').slice(10).join(' ');
      conflictedCount++;
      if (conflictedPaths.length < MAX_STATUS_PATHS) conflictedPaths.push(pathPart);
    } else if (rec.startsWith('? ')) {
      const pathPart = rec.slice(2);
      untrackedCount++;
      if (untrackedPaths.length < MAX_STATUS_PATHS) untrackedPaths.push(pathPart);
    }
  }

  const totalDirty = stagedCount + unstagedCount + untrackedCount + conflictedCount;
  const clean = totalDirty === 0;
  const statusDigest = sha256(statusBuf);

  const noteParts: string[] = [];
  if (unbornHead) {
    noteParts.push('仓库尚未有首次提交（unborn HEAD）。');
  }
  if (clean) {
    noteParts.push('Git 跟踪区与可见未跟踪区干净（忽略文件未由 Git 状态检查，需按交付清单另核）。');
  } else {
    noteParts.push(
      `存在未提交变化：暂存 ${stagedCount} / 未暂存 ${unstagedCount} / 可见未跟踪 ${untrackedCount} / 冲突 ${conflictedCount}（忽略文件另核）。`,
    );
  }

  let vsMainline: CommitComparison | null = null;
  if (sameRepoInstance && headOid && input.mainlineOid && dirs.repoInstanceId) {
    vsMainline = compareCommitsInRepo({
      realRootPath: input.primaryRootPath,
      overrideArgs: input.primaryOverrideArgs,
      repoInstanceId: dirs.repoInstanceId,
      commonDir: dirs.commonDir,
      baseLabel: `主线(${input.mainlineRef})`,
      baseRef: input.mainlineOid,
      targetLabel: entry.alias,
      targetRef: headOid,
      subpaths: input.compareSubpaths,
    });
  }

  return {
    worktreeKey: entry.worktreeKey,
    alias: entry.alias,
    adminId: dirs.adminId,
    isMainWorktree: dirs.isMainWorktree,
    isPrimaryWorkspace,
    authorizationState: 'authorized',
    repoInstanceId: dirs.repoInstanceId,
    sameRepoInstance,
    sampledAt,
    headOid,
    branch,
    detached,
    unbornHead,
    workingCopy: {
      known: true,
      clean,
      stagedCount,
      unstagedCount,
      untrackedCount,
      conflictedCount,
      stagedPaths,
      unstagedPaths,
      untrackedPaths,
      conflictedPaths,
      statusDigest,
      note: noteParts.join(' '),
    },
    backupBasis: unbornHead
      ? 'uncommitted_no_backup'
      : clean
        ? 'committed_clean'
        : 'uncommitted_no_backup',
    vsMainline,
    roleHint: entry.roleHint,
    error: null,
  };
}

/**
 * Validates a user-selected directory for addition as an authorized worktree.
 * Never auto-merges separate clones silently; explicitly reports whether it belongs to the same repoInstanceId.
 */
export function validateSiblingWorktreeCandidate(
  inputPath: string,
  primaryRepoInstanceId: string | null,
): {
  rootPath: string;
  realRootPath: string;
  isGitRepo: boolean;
  isMainWorktree: boolean;
  repoInstanceId: string | null;
  adminId: string | null;
  sameRepoInstance: boolean;
  branch: string | null;
  headOid: string | null;
  suggestedAlias: string;
  warning: string | null;
} {
  const { rootPath, realRootPath } = validateAuthorizedRoot(inputPath);
  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo) {
    return {
      rootPath,
      realRootPath,
      isGitRepo: false,
      isMainWorktree: false,
      repoInstanceId: null,
      adminId: null,
      sameRepoInstance: false,
      branch: null,
      headOid: null,
      suggestedAlias: `目录 (${basename(realRootPath)})`,
      warning: '该目录不是 Git 仓库，将仅作纯文件核对位置，无法自动与主线做提交拓扑比较。',
    };
  }
  if (dirs.error) {
    throw new ScopeSecurityError('git_unsafe_config', `工作树 Git 配置未通过安全检查：${dirs.error}`);
  }
  const sameRepoInstance = Boolean(primaryRepoInstanceId && dirs.repoInstanceId === primaryRepoInstanceId);
  const headRes = execSafeGitText(realRootPath, dirs.overrideArgs, ['rev-parse', '--verify', '--quiet', 'HEAD'], 2000);
  const branchRes = execSafeGitText(realRootPath, dirs.overrideArgs, ['symbolic-ref', '--short', '-q', 'HEAD'], 2000);
  const headOid = headRes.ok && FULL_OID_RE.test(headRes.stdout.trim()) ? headRes.stdout.trim().toLowerCase() : null;
  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
  return {
    rootPath,
    realRootPath,
    isGitRepo: true,
    isMainWorktree: dirs.isMainWorktree,
    repoInstanceId: dirs.repoInstanceId,
    adminId: dirs.adminId,
    sameRepoInstance,
    branch,
    headOid,
    suggestedAlias: dirs.isMainWorktree
      ? `主工作树 (${branch ?? 'detached'})`
      : branch
        ? `工作树 ${branch}`
        : `工作树 (${basename(realRootPath)})`,
    warning: sameRepoInstance
      ? null
      : '独立仓库实例（不同共同 Git 管理目录）：已明确分列，绝不按相同远端或提交号自动合并克隆。',
  };
}

/**
 * Reads bounded linear/ancestry commit history for an authorized Git repo ONLY when
 * `allowWorktreeHistory` is explicitly enabled.
 */
export function readBoundedCommitHistory(
  realRootPath: string,
  overrideArgs: string[],
  refOrOid: string,
  limit: number,
): { truncated: boolean; shallow: boolean; commits: BoundedHistoryEntry[]; error: string | null } {
  const capped = clampHistoryLimit(limit);
  const shallow = isShallowRepo(realRootPath, overrideArgs);
  const resolved = resolveCommitOidInRepo(realRootPath, overrideArgs, refOrOid);
  if (!resolved.ok) {
    return { truncated: false, shallow, commits: [], error: resolved.reason };
  }

  const res = execSafeGitText(
    realRootPath,
    overrideArgs,
    ['log', `--max-count=${capped + 1}`, '--format=%H%x1f%P%x1f%aI%x1f%s', resolved.oid, '--'],
    4000,
  );
  if (!res.ok) {
    return { truncated: false, shallow, commits: [], error: res.stderr };
  }

  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = lines.length > capped;
  const commits: BoundedHistoryEntry[] = [];
  for (const line of lines.slice(0, capped)) {
    const [oid, parentsRaw, authoredAt, subject] = line.split('\x1f');
    if (!oid || !FULL_OID_RE.test(oid)) continue;
    commits.push({
      oid: oid.toLowerCase(),
      shortOid: oid.slice(0, 7).toLowerCase(),
      parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter((p) => FULL_OID_RE.test(p)) : [],
      authoredAt: authoredAt ?? '',
      subject: (subject ?? '').slice(0, 240),
    });
  }
  return { truncated, shallow, commits, error: null };
}
