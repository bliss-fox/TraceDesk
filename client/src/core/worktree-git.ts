import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizeRelativePath } from './project-scope.js';
import {
  BASE_SAFE_GIT_ARGS,
  buildSafeGitEnv,
  inspectGitWorktree,
  inspectRepoGitConfigSafety,
  isPathStrictlyInside,
  normalizeForCompare,
  parsePackedRefs,
  readBoundedFileInScope,
  resolveGitAdminDirsPureNode,
  resolveRefOidPureNode,
  resolveTrustedGitExecutable,
  sha256,
  verifyRootIntegrity,
} from './scope.js';
import type {
  CommitHistoryEntry,
  DiffHunk,
  DiffLine,
  GitPatchFile,
  GitPatchView,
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

const MAX_PATCH_LINES = 1500;
const MAX_PATCH_RAW_CHARS = 160_000;
const MAX_UNTRACKED_PREVIEW_BYTES = 256 * 1024;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parseUnifiedGitPatch(rawPatch: string): {
  files: GitPatchFile[];
  totalAdded: number;
  totalRemoved: number;
  truncated: boolean;
} {
  const files: GitPatchFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let renderedLines = 0;
  let truncated = false;

  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  let cur: GitPatchFile | null = null;
  let curHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const flushHunk = () => {
    if (cur && curHunk) {
      cur.hunks.push(curHunk);
      curHunk = null;
    }
  };
  const flushFile = () => {
    flushHunk();
    if (cur) {
      files.push(cur);
      cur = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      flushFile();
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      const pathB = m ? m[2] : line.slice('diff --git '.length).trim();
      const pathA = m ? m[1] : null;
      cur = {
        path: pathB,
        oldPath: pathA && pathA !== pathB ? pathA : null,
        changeType: 'modified',
        addedLines: 0,
        removedLines: 0,
        binary: false,
        hunks: [],
        note: null,
      };
      continue;
    }
    if (!cur) continue;

    if (line.startsWith('new file mode ')) {
      cur.changeType = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      cur.changeType = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      cur.changeType = 'renamed';
      cur.oldPath = line.slice('rename from '.length).trim();
      continue;
    }
    if (line.startsWith('rename to ')) {
      cur.changeType = 'renamed';
      cur.path = line.slice('rename to '.length).trim();
      continue;
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      cur.binary = true;
      cur.note = '二进制文件，略过文本行差异。';
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ') || line.startsWith('similarity ') || line.startsWith('old mode ') || line.startsWith('new mode ')) {
      continue;
    }

    const hm = HUNK_HEADER_RE.exec(line);
    if (hm) {
      flushHunk();
      oldLine = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      newLine = Number(hm[3]);
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      curHunk = { oldStart: oldLine, oldCount, newStart: newLine, newCount, lines: [] };
      continue;
    }

    if (!curHunk) continue;
    if (renderedLines >= MAX_PATCH_LINES) {
      truncated = true;
      if (!cur.note) cur.note = `差异超过 ${MAX_PATCH_LINES} 行上限，已截断展示。`;
      continue;
    }

    if (line.startsWith('+')) {
      const dl: DiffLine = { type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) };
      curHunk.lines.push(dl);
      cur.addedLines++;
      totalAdded++;
      renderedLines++;
    } else if (line.startsWith('-')) {
      const dl: DiffLine = { type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) };
      curHunk.lines.push(dl);
      cur.removedLines++;
      totalRemoved++;
      renderedLines++;
    } else if (line.startsWith(' ')) {
      const dl: DiffLine = { type: 'context', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) };
      curHunk.lines.push(dl);
      renderedLines++;
    }
  }
  flushFile();

  return { files, totalAdded, totalRemoved, truncated };
}

/**
 * Safely inspects a single commit's metadata and bounded unified diff patch (`--no-ext-diff --no-textconv`).
 */
export function readBoundedCommitPatch(
  realRootPath: string,
  allowGit: boolean,
  oid: string,
): GitPatchView {
  const empty: GitPatchView = {
    mode: 'commit',
    title: oid,
    subtitle: '',
    oid: null,
    shortOid: null,
    authorName: null,
    authoredAt: null,
    body: '',
    files: [],
    totalAdded: 0,
    totalRemoved: 0,
    truncated: false,
    rawPatch: '',
    error: null,
  };
  if (!allowGit) return { ...empty, error: 'git_not_authorized' };
  const cleanOid = oid.trim();
  if (!FULL_OID_RE.test(cleanOid)) return { ...empty, error: 'invalid_commit_oid' };

  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo || dirs.error) return { ...empty, error: dirs.error ?? 'not_git_repo' };

  const res = execSafeGitText(
    realRootPath,
    dirs.overrideArgs,
    dirs.overrideConfigPairs,
    [
      'show',
      '--no-ext-diff',
      '--no-textconv',
      '--patch',
      '--format=%H%x1f%h%x1f%an%x1f%cI%x1f%s%x1f%b%x1e',
      cleanOid,
    ],
    5000,
  );
  if (!res.ok) return { ...empty, error: res.stderr || 'commit_read_failed' };

  const sepIdx = res.stdout.indexOf('\x1e');
  const metaPart = sepIdx >= 0 ? res.stdout.slice(0, sepIdx) : '';
  const patchPart = sepIdx >= 0 ? res.stdout.slice(sepIdx + 1).trimStart() : res.stdout;
  const [fullOid, shortOid, authorName, authoredAt, subject, body] = metaPart.split('\x1f');

  const rawPatch =
    patchPart.length > MAX_PATCH_RAW_CHARS ? patchPart.slice(0, MAX_PATCH_RAW_CHARS) : patchPart;
  const parsed = parseUnifiedGitPatch(rawPatch);
  const truncated = parsed.truncated || patchPart.length > MAX_PATCH_RAW_CHARS;

  return {
    mode: 'commit',
    title: subject?.trim() || shortOid || cleanOid.slice(0, 7),
    subtitle: `${shortOid || cleanOid.slice(0, 7)} · ${authorName || '未知作者'}`,
    oid: fullOid || cleanOid,
    shortOid: shortOid || cleanOid.slice(0, 7),
    authorName: authorName || null,
    authoredAt: authoredAt || null,
    body: (body ?? '').trim(),
    files: parsed.files,
    totalAdded: parsed.totalAdded,
    totalRemoved: parsed.totalRemoved,
    truncated,
    rawPatch,
    error: null,
  };
}

/**
 * Safely inspects a single working-tree file's live Git diff against HEAD (or bounded preview if untracked).
 */
export function readBoundedDirtyFileDiff(
  rootPath: string,
  realRootPath: string,
  allowGit: boolean,
  relativePath: string,
): GitPatchView {
  const cleanRel = normalizeRelativePath(relativePath);
  verifyRootIntegrity(rootPath, realRootPath);

  const empty: GitPatchView = {
    mode: 'dirty_file',
    title: cleanRel,
    subtitle: '工作副本实时差异 (HEAD vs 当前磁盘)',
    oid: null,
    shortOid: null,
    authorName: null,
    authoredAt: null,
    body: '',
    files: [],
    totalAdded: 0,
    totalRemoved: 0,
    truncated: false,
    rawPatch: '',
    error: null,
  };
  if (!allowGit) return { ...empty, error: 'git_not_authorized' };

  const dirs = resolveSafeGitDirs(realRootPath);
  if (!dirs.isGitRepo || dirs.error) return { ...empty, error: dirs.error ?? 'not_git_repo' };

  // Try diff against HEAD first (covers staged + unstaged modifications & deletions).
  let patchOut = '';
  const diffHead = execSafeGitText(
    realRootPath,
    dirs.overrideArgs,
    dirs.overrideConfigPairs,
    ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', cleanRel],
    4000,
  );
  if (diffHead.ok && diffHead.stdout.trim()) {
    patchOut = diffHead.stdout;
  } else {
    // Unborn HEAD or staged-only fallback
    const diffCached = execSafeGitText(
      realRootPath,
      dirs.overrideArgs,
      dirs.overrideConfigPairs,
      ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', cleanRel],
      4000,
    );
    const diffWt = execSafeGitText(
      realRootPath,
      dirs.overrideArgs,
      dirs.overrideConfigPairs,
      ['diff', '--no-ext-diff', '--no-textconv', '--', cleanRel],
      4000,
    );
    patchOut = [diffCached.ok ? diffCached.stdout : '', diffWt.ok ? diffWt.stdout : '']
      .filter((s) => s.trim().length > 0)
      .join('\n');
  }

  if (patchOut.trim()) {
    const rawPatch =
      patchOut.length > MAX_PATCH_RAW_CHARS ? patchOut.slice(0, MAX_PATCH_RAW_CHARS) : patchOut;
    const parsed = parseUnifiedGitPatch(rawPatch);
    return {
      ...empty,
      files: parsed.files,
      totalAdded: parsed.totalAdded,
      totalRemoved: parsed.totalRemoved,
      truncated: parsed.truncated || patchOut.length > MAX_PATCH_RAW_CHARS,
      rawPatch,
    };
  }

  // Check whether the file is tracked in Git index; if tracked with empty diff, it is clean vs HEAD.
  const trackedCheck = execSafeGitText(
    realRootPath,
    dirs.overrideArgs,
    dirs.overrideConfigPairs,
    ['ls-files', '--error-unmatch', '--', cleanRel],
    3000,
  );
  if (trackedCheck.ok) {
    return {
      ...empty,
      subtitle: '相对 HEAD 无未提交改动',
    };
  }

  // Untracked file on disk: safely preview bounded content via readBoundedFileInScope (blocks symlinks & hardlinks!)
  try {
    const buf = readBoundedFileInScope(rootPath, realRootPath, cleanRel, MAX_UNTRACKED_PREVIEW_BYTES);
    if (buf.includes(0)) {
      return {
        ...empty,
        subtitle: '未跟踪的二进制文件',
        files: [
          {
            path: cleanRel,
            oldPath: null,
            changeType: 'added',
            addedLines: 0,
            removedLines: 0,
            binary: true,
            hunks: [],
            note: '未跟踪的二进制文件，无法按文本行预览。',
          },
        ],
      };
    }
    const text = buf.toString('utf8').replace(/\r\n/g, '\n');
    const allLines = text.length === 0 ? [] : text.split('\n');
    const truncated = allLines.length > MAX_PATCH_LINES;
    const shown = truncated ? allLines.slice(0, MAX_PATCH_LINES) : allLines;
    const diffLines: DiffLine[] = shown.map((t, idx) => ({
      type: 'add',
      oldLine: null,
      newLine: idx + 1,
      text: t,
    }));
    const rawPatch = shown.map((t) => `+${t}`).join('\n');
    return {
      ...empty,
      subtitle: '未跟踪的新文件（尚未加入 Git）',
      files: [
        {
          path: cleanRel,
          oldPath: null,
          changeType: 'added',
          addedLines: shown.length,
          removedLines: 0,
          binary: false,
          hunks: shown.length
            ? [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: shown.length, lines: diffLines }]
            : [],
          note: truncated ? `文件超过 ${MAX_PATCH_LINES} 行，已截断预览。` : null,
        },
      ],
      totalAdded: shown.length,
      totalRemoved: 0,
      truncated,
      rawPatch,
    };
  } catch (err) {
    return {
      ...empty,
      error: err instanceof Error ? err.message : 'file_unreadable',
    };
  }
}
