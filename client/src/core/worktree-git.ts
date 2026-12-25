import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  BASE_SAFE_GIT_ARGS,
  buildSafeGitEnv,
  inspectGitWorktree,
  inspectRepoGitConfigSafety,
  isPathStrictlyInside,
  normalizeForCompare,
  parsePackedRefs,
  resolveGitAdminDirsPureNode,
  resolveRefOidPureNode,
  resolveTrustedGitExecutable,
  sha256,
} from './scope.js';
import type {
  CommitHistoryEntry,
  LinkedWorktreeInfo,
  LocalBranchInfo,
  RepoGitOverview,
} from './types.js';

const FULL_OID_RE = /^[0-9a-f]{40}$/i;
const SAFE_REF_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const MAX_ADMIN_FILE_BYTES = 128 * 1024;
const MAX_HISTORY_LIMIT = 200;
const MIN_HISTORY_LIMIT = 5;

export function isSafeGitRefInput(val: string): boolean {
  const s = val.trim();
  if (!s || s.length > 200) return false;
  if (s === 'HEAD') return true;
  if (s.startsWith('-') || s.includes('..') || s.includes('@{') || s.includes('^') || s.includes('~') || s.includes(':')) {
    return false;
  }
  return SAFE_REF_RE.test(s);
}

export function clampHistoryLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return 40;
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
 * Resolves Git admin directories for an authorized directory and checks repo-local Git config safety.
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
  if (!gitExe) return { ...empty, gitAvailable: false, error: 'git_not_installed' };
  if (isPathStrictlyInside(realRootPath, gitExe)) {
    return { ...empty, gitAvailable: false, error: 'git_executable_inside_workspace_rejected' };
  }

  const pure = resolveGitAdminDirsPureNode(realRootPath);
  if (!pure.ok) {
    if (!pure.isGitRepo) return empty;
    return { ...empty, isGitRepo: true, worktreeRoot: realRootPath, error: pure.error };
  }

  const safety = inspectRepoGitConfigSafety(pure.gitDir, pure.commonDir);
  if (!safety.safe) {
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot: pure.worktreeRoot,
      gitDir: pure.gitDir,
      commonDir: pure.commonDir,
      error: safety.reason,
    };
  }

  const isMainWorktree = normalizeForCompare(pure.gitDir) === normalizeForCompare(pure.commonDir);
  return {
    isGitRepo: true,
    gitAvailable: true,
    worktreeRoot: pure.worktreeRoot,
    gitDir: pure.gitDir,
    commonDir: pure.commonDir,
    repoInstanceId: sha256(normalizeForCompare(pure.commonDir)),
    adminId: isMainWorktree ? 'main' : basename(pure.gitDir),
    isMainWorktree,
    overrideArgs: safety.overrideArgs,
    overrideConfigPairs: safety.overrideConfigPairs,
    error: null,
  };
}

function execSafeGitText(
  realRootPath: string,
  overrideArgs: string[],
  overrideConfigPairs: readonly (readonly [string, string])[],
  args: string[],
  timeout = 3500,
): { ok: true; stdout: string } | { ok: false; stderr: string } {
  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe || isPathStrictlyInside(realRootPath, gitExe)) {
    return { ok: false, stderr: 'git_unavailable' };
  }
  try {
    const stdout = execFileSync(gitExe, [...BASE_SAFE_GIT_ARGS, ...overrideArgs, ...args], {
      cwd: realRootPath,
      env: buildSafeGitEnv(overrideConfigPairs),
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; message?: string };
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf8')
          : e.message ?? String(err);
    return { ok: false, stderr: stderr.trim() };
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

function parseHeadFilePureNode(
  commonDir: string,
  headFilePath: string,
  packed: Map<string, string>,
): { headBranch: string | null; headOid: string | null; detached: boolean } {
  const raw = readSafeAdminText(headFilePath)?.trim();
  if (!raw) return { headBranch: null, headOid: null, detached: false };
  if (raw.startsWith('ref:')) {
    const ref = raw.slice(4).trim();
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    const oid = resolveRefOidPureNode(commonDir, ref, packed);
    return { headBranch: branch, headOid: oid, detached: false };
  }
  if (FULL_OID_RE.test(raw)) {
    return { headBranch: null, headOid: raw.toLowerCase(), detached: true };
  }
  return { headBranch: null, headOid: null, detached: false };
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
        const oid = resolveRefOidPureNode(commonDir, `refs/heads/${next}`, packed);
        map.set(next, oid);
      }
    }
  };
  walk(headsRoot, '');
  return map;
}

function computeAheadBehind(
  realRootPath: string,
  overrideArgs: string[],
  overrideConfigPairs: readonly (readonly [string, string])[],
  mainlineOid: string | null,
  targetOid: string | null,
): { ahead: number | null; behind: number | null } {
  if (!mainlineOid || !targetOid || !FULL_OID_RE.test(mainlineOid) || !FULL_OID_RE.test(targetOid)) {
    return { ahead: null, behind: null };
  }
  if (mainlineOid === targetOid) return { ahead: 0, behind: 0 };
  const res = execSafeGitText(
    realRootPath,
    overrideArgs,
    overrideConfigPairs,
    ['rev-list', '--left-right', '--count', `${mainlineOid}...${targetOid}`],
    2500,
  );
  if (!res.ok) return { ahead: null, behind: null };
  const parts = res.stdout.trim().split(/\s+/);
  if (parts.length !== 2) return { ahead: null, behind: null };
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return { ahead: null, behind: null };
  return { ahead, behind };
}

/**
 * Safely reads bounded commit history for an authorized Git repository.
 */
export function readBoundedCommitHistory(
  realRootPath: string,
  refOrOid = 'HEAD',
  limit = 40,
): { truncated: boolean; shallow: boolean; commits: CommitHistoryEntry[]; error: string | null } {
  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo || !dirs.commonDir) {
    return { truncated: false, shallow: false, commits: [], error: dirs.error ?? 'not_a_git_repo' };
  }
  if (dirs.error) {
    return { truncated: false, shallow: false, commits: [], error: dirs.error };
  }
  if (!isSafeGitRefInput(refOrOid)) {
    return { truncated: false, shallow: false, commits: [], error: 'invalid_git_ref' };
  }

  const capped = clampHistoryLimit(limit);
  const shallow = existsSync(join(dirs.commonDir, 'shallow'));

  const res = execSafeGitText(
    realRootPath,
    dirs.overrideArgs,
    dirs.overrideConfigPairs,
    ['log', `--max-count=${capped + 1}`, '--format=%H%x1f%P%x1f%aI%x1f%an%x1f%s', refOrOid, '--'],
    4000,
  );
  if (!res.ok) {
    // Unborn branch with zero commits returns non-zero cleanly
    if (/does not have any commits yet|unknown revision|bad default revision/i.test(res.stderr)) {
      return { truncated: false, shallow, commits: [], error: null };
    }
    return { truncated: false, shallow, commits: [], error: res.stderr };
  }

  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  const truncated = lines.length > capped;
  const commits: CommitHistoryEntry[] = [];
  for (const line of lines.slice(0, capped)) {
    const [oid, parentsRaw, authoredAt, authorName, subject] = line.split('\x1f');
    if (!oid || !FULL_OID_RE.test(oid)) continue;
    commits.push({
      oid: oid.toLowerCase(),
      shortOid: oid.slice(0, 7).toLowerCase(),
      parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter((p) => FULL_OID_RE.test(p)) : [],
      authoredAt: authoredAt ?? '',
      authorName: (authorName ?? '').slice(0, 80),
      subject: (subject ?? '').slice(0, 240),
    });
  }
  return { truncated, shallow, commits, error: null };
}

/**
 * Verifies that `candidateRealPath` is an actually registered main or linked worktree
 * belonging to the same Git repository instance as `primaryRealRoot` (preventing crafted
 * external directories with forged `.git` pointer files from passing Explorer reveal checks).
 */
export function isRegisteredWorktreeOfRepo(primaryRealRoot: string, candidateRealPath: string): boolean {
  const primaryDirs = resolveSafeGitDirs(primaryRealRoot);
  if (!primaryDirs.isGitRepo || primaryDirs.error || !primaryDirs.commonDir || !primaryDirs.repoInstanceId) {
    return false;
  }
  const targetDirs = resolveSafeGitDirs(candidateRealPath);
  if (!targetDirs.isGitRepo || targetDirs.error || targetDirs.repoInstanceId !== primaryDirs.repoInstanceId) {
    return false;
  }

  const candNorm = normalizeForCompare(candidateRealPath);
  const registeredRealPaths = new Set<string>();
  const addIfValidDir = (rawDir: string) => {
    try {
      const st = lstatSync(rawDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        registeredRealPaths.add(normalizeForCompare(realpathSync(rawDir)));
      }
    } catch {
      // ignore missing/inaccessible worktree
    }
  };

  if (basename(primaryDirs.commonDir).toLowerCase() === '.git') {
    addIfValidDir(dirname(primaryDirs.commonDir));
  }

  const wtAdminParent = join(primaryDirs.commonDir, 'worktrees');
  try {
    if (existsSync(wtAdminParent)) {
      const pst = lstatSync(wtAdminParent);
      if (!pst.isSymbolicLink() && pst.isDirectory()) {
        for (const ent of readdirSync(wtAdminParent, { withFileTypes: true })) {
          if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
          const adminPath = join(wtAdminParent, ent.name);
          const gitdirText = readSafeAdminText(join(adminPath, 'gitdir'))?.trim();
          if (!gitdirText) continue;
          const normalizedGitFile = resolve(adminPath, gitdirText);
          const regPath =
            basename(normalizedGitFile).toLowerCase() === '.git'
              ? dirname(normalizedGitFile)
              : normalizedGitFile;
          addIfValidDir(regPath);
        }
      }
    }
  } catch {
    // ignore
  }

  return registeredRealPaths.has(candNorm);
}

/**
 * Inspects a Git repository's linked worktrees, branches, ahead/behind counts relative to mainline,
 * dirty summaries (for safely verified same-repo worktree directories), and bounded commit history.
 */
export function inspectRepoGitOverview(
  realRootPath: string,
  allowGit: boolean,
  commitLimit = 40,
): RepoGitOverview {
  if (!allowGit) {
    return {
      isGitRepo: false,
      gitAuthorized: false,
      mainlineBranch: null,
      worktrees: [],
      uncheckedOutBranches: [],
      commits: [],
      commitsTruncated: false,
      shallow: false,
      error: null,
    };
  }

  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo || !dirs.commonDir || !dirs.gitDir || !dirs.repoInstanceId) {
    return {
      isGitRepo: dirs.isGitRepo,
      gitAuthorized: true,
      mainlineBranch: null,
      worktrees: [],
      uncheckedOutBranches: [],
      commits: [],
      commitsTruncated: false,
      shallow: false,
      error: dirs.error,
    };
  }

  const { map: packed } = parsePackedRefs(dirs.commonDir);
  const allBranches = collectLocalBranchesPureNode(dirs.commonDir, packed);

  // Determine mainline ref: prefer `main`, then `master`, then main worktree branch.
  const mainHead = parseHeadFilePureNode(dirs.commonDir, join(dirs.commonDir, 'HEAD'), packed);
  let mainlineBranch: string | null = null;
  let mainlineOid: string | null = null;
  if (allBranches.has('main')) {
    mainlineBranch = 'main';
    mainlineOid = allBranches.get('main') ?? null;
  } else if (allBranches.has('master')) {
    mainlineBranch = 'master';
    mainlineOid = allBranches.get('master') ?? null;
  } else if (mainHead.headBranch) {
    mainlineBranch = mainHead.headBranch;
    mainlineOid = mainHead.headOid;
  }

  const checkedOutBranches = new Set<string>();
  const worktrees: LinkedWorktreeInfo[] = [];

  const inspectSafeWorktreeDir = (
    regPath: string,
    adminId: string,
    isMain: boolean,
    headInfo: { headBranch: string | null; headOid: string | null; detached: boolean },
    locked: boolean,
  ) => {
    if (headInfo.headBranch) checkedOutBranches.add(headInfo.headBranch);
    let isCurrent = normalizeForCompare(regPath) === normalizeForCompare(realRootPath);
    let exists = false;
    let dirty: boolean | null = null;
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;
    let note: string | null = null;

    try {
      const st = lstatSync(regPath);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const targetReal = realpathSync(regPath);
        isCurrent = normalizeForCompare(targetReal) === normalizeForCompare(realRootPath);
        const targetDirs = resolveSafeGitDirs(targetReal);
        if (targetDirs.isGitRepo && !targetDirs.error && targetDirs.repoInstanceId === dirs.repoInstanceId) {
          exists = true;
          const wt = inspectGitWorktree(targetReal);
          if (!wt.error) {
            dirty = wt.dirty;
            stagedCount = wt.stagedCount;
            unstagedCount = wt.unstagedCount;
            untrackedCount = wt.untrackedCount;
          } else {
            note = `状态读取受限：${wt.error}`;
          }
        } else {
          note = '目录不属于同一 Git 实例或配置未通过安全检查';
        }
      } else {
        note = '登记目录为符号链接或非目录';
      }
    } catch {
      note = '登记目录当前不存在或已移动';
    }

    const { ahead, behind } = computeAheadBehind(
      realRootPath,
      dirs.overrideArgs,
      dirs.overrideConfigPairs,
      mainlineOid,
      headInfo.headOid,
    );

    worktrees.push({
      adminId,
      path: regPath,
      exists,
      isMain,
      isCurrent,
      branch: headInfo.headBranch,
      headOid: headInfo.headOid,
      shortHead: headInfo.headOid ? headInfo.headOid.slice(0, 7) : null,
      detached: headInfo.detached,
      locked,
      dirty,
      stagedCount,
      unstagedCount,
      untrackedCount,
      aheadOfMain: ahead,
      behindMain: behind,
      note,
    });
  };

  // 1. Main worktree
  if (basename(dirs.commonDir).toLowerCase() === '.git') {
    const mainRegPath = dirname(dirs.commonDir);
    inspectSafeWorktreeDir(mainRegPath, 'main', true, mainHead, false);
  }

  // 2. Linked worktrees from <commonDir>/worktrees/<adminId>/
  const wtAdminParent = join(dirs.commonDir, 'worktrees');
  try {
    if (existsSync(wtAdminParent)) {
      const pst = lstatSync(wtAdminParent);
      if (!pst.isSymbolicLink() && pst.isDirectory()) {
        for (const ent of readdirSync(wtAdminParent, { withFileTypes: true })) {
          if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
          const adminId = ent.name;
          const adminPath = join(wtAdminParent, adminId);
          const gitdirText = readSafeAdminText(join(adminPath, 'gitdir'))?.trim();
          if (!gitdirText) continue;
          const normalizedGitFile = resolve(adminPath, gitdirText);
          const regPath =
            basename(normalizedGitFile).toLowerCase() === '.git'
              ? dirname(normalizedGitFile)
              : normalizedGitFile;
          const head = parseHeadFilePureNode(dirs.commonDir, join(adminPath, 'HEAD'), packed);
          const locked = existsSync(join(adminPath, 'locked'));
          inspectSafeWorktreeDir(regPath, adminId, false, head, locked);
        }
      }
    }
  } catch {
    // non-fatal
  }

  const uncheckedOutBranches: LocalBranchInfo[] = [];
  for (const [branch, oid] of allBranches.entries()) {
    if (checkedOutBranches.has(branch)) continue;
    uncheckedOutBranches.push({
      branch,
      oid,
      shortOid: oid ? oid.slice(0, 7) : null,
      checkedOut: false,
    });
  }
  uncheckedOutBranches.sort((a, b) => a.branch.localeCompare(b.branch));

  const history = readBoundedCommitHistory(realRootPath, 'HEAD', commitLimit);

  return {
    isGitRepo: true,
    gitAuthorized: true,
    mainlineBranch,
    worktrees,
    uncheckedOutBranches,
    commits: history.commits,
    commitsTruncated: history.truncated,
    shallow: history.shallow,
    error: history.error,
  };
}
