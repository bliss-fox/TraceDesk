import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { GitDirtyFile, GitDirtyFileStatus, WorktreeIdentity } from './types.js';

export const MAX_FILE_READ_BYTES = 1024 * 1024; // 1 MiB
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_DOTGIT_FILE_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024;
const MAX_DIRTY_FILES = 200;
const FULL_HEX_OID_RE = /^[0-9a-f]{40}$/i;

export class ScopeSecurityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ScopeSecurityError';
    this.code = code;
  }
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function normalizeForCompare(p: string): string {
  const norm = normalize(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function isPathStrictlyInside(rootReal: string, targetReal: string): boolean {
  const rootNorm = normalizeForCompare(rootReal).replace(/[\\/]+$/, '');
  const targetNorm = normalizeForCompare(targetReal);
  return targetNorm === rootNorm || targetNorm.startsWith(rootNorm + sep);
}

/**
 * Validates and canonicalizes an authorized workspace root directory.
 * Rejects symlinks / NTFS junctions as root to avoid hidden cross-directory mounts.
 */
export function validateAuthorizedRoot(inputPath: string): { rootPath: string; realRootPath: string } {
  if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
    throw new ScopeSecurityError('invalid_root', '项目路径无效');
  }
  const abs = resolve(inputPath);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new ScopeSecurityError('root_unavailable', '项目目录不存在或不可访问');
  }
  if (st.isSymbolicLink()) {
    throw new ScopeSecurityError('symlink_root_rejected', '拒绝将符号链接或目录联接直接作为授权根目录');
  }
  if (!st.isDirectory()) {
    throw new ScopeSecurityError('root_not_directory', '授权目标必须是普通目录');
  }
  const realRootPath = realpathSync(abs);
  return { rootPath: abs, realRootPath };
}

/**
 * Verifies the authorized root still exists, is not swapped to a symlink/junction,
 * and still resolves to the exact canonical realRootPath captured at authorization time.
 */
export function verifyRootIntegrity(rootPath: string, expectedRealRootPath: string): void {
  let st;
  try {
    st = lstatSync(rootPath);
  } catch {
    throw new ScopeSecurityError('root_offline', '授权根目录已离线或不可访问');
  }
  if (st.isSymbolicLink()) {
    throw new ScopeSecurityError('symlink_or_junction_rejected', '授权根目录已被替换为符号链接或目录联接');
  }
  if (!st.isDirectory()) {
    throw new ScopeSecurityError('root_not_directory', '授权根目录不再是目录');
  }
  const currentReal = realpathSync(rootPath);
  if (normalizeForCompare(currentReal) !== normalizeForCompare(expectedRealRootPath)) {
    throw new ScopeSecurityError('root_identity_changed', '授权根目录真实路径已改变');
  }
}

/**
 * Checks a file's metadata without opening its contents, rejecting:
 * - absolute paths, `..` traversal, NUL bytes
 * - symlinks / NTFS directory junctions / reparse points on ANY path segment
 * - NTFS hardlinks (nlink > 1) that could alias files outside the authorized root
 * - files exceeding `maxBytes`
 */
export function inspectBoundedFileInScope(
  rootPath: string,
  expectedRealRootPath: string,
  relPath: string,
  maxBytes = MAX_FILE_READ_BYTES,
): { targetReal: string; sizeBytes: number } {
  verifyRootIntegrity(rootPath, expectedRealRootPath);

  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new ScopeSecurityError('path_traversal_rejected', '非法相对路径');
  }
  const cleanRel = relPath.replace(/\\/g, '/');
  const segments = cleanRel.split('/').filter(Boolean);
  if (!segments.length || segments.some((s) => s === '.' || s === '..' || s.includes(':'))) {
    throw new ScopeSecurityError('path_traversal_rejected', '拒绝越界或含保留字符的路径');
  }

  let cursor = expectedRealRootPath;
  let sizeBytes = 0;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new ScopeSecurityError('file_missing', `缺失文件：${cleanRel}`);
    }
    if (st.isSymbolicLink()) {
      throw new ScopeSecurityError(
        'symlink_or_junction_rejected',
        `拒绝通过符号链接或目录联接读取：${cleanRel}`,
      );
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new ScopeSecurityError('invalid_directory', `路径中间段不是目录：${cleanRel}`);
    }
    if (isLast) {
      sizeBytes = st.size;
      if (!st.isFile()) {
        throw new ScopeSecurityError('not_regular_file', `目标不是普通文件：${cleanRel}`);
      }
      if (st.nlink > 1) {
        throw new ScopeSecurityError(
          'hardlink_rejected',
          `拒绝读取多硬链接文件（可能指向授权根目录之外）：${cleanRel}`,
        );
      }
      if (st.size > maxBytes) {
        throw new ScopeSecurityError('file_too_large', `文件超出读取上限 (${maxBytes} bytes)：${cleanRel}`);
      }
    }
  }

  const targetReal = realpathSync(cursor);
  if (!isPathStrictlyInside(expectedRealRootPath, targetReal)) {
    throw new ScopeSecurityError('cross_root_escape_rejected', `目标真实路径越出授权根：${cleanRel}`);
  }
  const relCheck = relative(expectedRealRootPath, targetReal);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new ScopeSecurityError('cross_root_escape_rejected', `目标相对路径越界：${cleanRel}`);
  }

  return { targetReal, sizeBytes };
}

export function readBoundedFileInScope(
  rootPath: string,
  expectedRealRootPath: string,
  relPath: string,
  maxBytes = MAX_FILE_READ_BYTES,
): Buffer {
  const { targetReal } = inspectBoundedFileInScope(rootPath, expectedRealRootPath, relPath, maxBytes);
  const fd = openSync(targetReal, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ScopeSecurityError('non_regular_file_rejected', `目标不是普通文件：${relPath}`);
    }
    if (st.size > maxBytes) {
      throw new ScopeSecurityError('file_too_large', `读取字节数超出上限：${relPath}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    while (true) {
      const n = readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, maxBytes + 1 - total), null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new ScopeSecurityError('file_too_large', `读取字节数超出上限：${relPath}`);
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Validates that a relative path resolves to a safe existing file OR directory inside the root
 * (used for Explorer reveal / open-folder desktop integration).
 */
export function resolveSafeEntryInScope(
  rootPath: string,
  expectedRealRootPath: string,
  relPath: string,
): { targetReal: string; isDirectory: boolean } {
  verifyRootIntegrity(rootPath, expectedRealRootPath);
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new ScopeSecurityError('path_traversal_rejected', '非法相对路径');
  }
  const cleanRel = relPath.replace(/\\/g, '/');
  const segments = cleanRel.split('/').filter(Boolean);
  if (!segments.length || segments.some((s) => s === '.' || s === '..' || s.includes(':'))) {
    throw new ScopeSecurityError('path_traversal_rejected', '拒绝越界路径');
  }
  let cursor = expectedRealRootPath;
  let lastIsDir = false;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new ScopeSecurityError('file_missing', `路径不存在：${cleanRel}`);
    }
    if (st.isSymbolicLink()) {
      throw new ScopeSecurityError('symlink_or_junction_rejected', `拒绝打开符号链接：${cleanRel}`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new ScopeSecurityError('invalid_directory', `路径中间段不是目录：${cleanRel}`);
    }
    if (isLast) {
      lastIsDir = st.isDirectory();
      if (!st.isFile() && !st.isDirectory()) {
        throw new ScopeSecurityError('not_regular_file', `目标不是普通文件或目录：${cleanRel}`);
      }
    }
  }
  const targetReal = realpathSync(cursor);
  if (!isPathStrictlyInside(expectedRealRootPath, targetReal)) {
    throw new ScopeSecurityError('cross_root_escape_rejected', `目标越出授权根：${cleanRel}`);
  }
  return { targetReal, isDirectory: lastIsDir };
}

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

let cachedTrustedGitExe: string | null | undefined = undefined;
let cachedHostAutocrlf: string | null | undefined = undefined;

function resolveHostAutocrlf(gitExe: string): string | null {
  if (cachedHostAutocrlf !== undefined) return cachedHostAutocrlf;
  for (const scopeFlag of ['--global', '--system']) {
    try {
      const val = execFileSync(gitExe, ['config', scopeFlag, '--get', 'core.autocrlf'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .trim()
        .toLowerCase();
      if (val === 'true' || val === 'false' || val === 'input') {
        cachedHostAutocrlf = val;
        return cachedHostAutocrlf;
      }
    } catch {
      // continue
    }
  }
  cachedHostAutocrlf = null;
  return null;
}

export function resolveTrustedGitExecutable(): string | null {
  if (cachedTrustedGitExe !== undefined) return cachedTrustedGitExe;
  const pathEnv = process.env.PATH || process.env.Path || '';
  const pathDirs = pathEnv
    .split(process.platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of pathDirs) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, exeName);
    try {
      const st = lstatSync(candidate);
      if (st.isFile() || st.isSymbolicLink()) {
        cachedTrustedGitExe = realpathSync(candidate);
        return cachedTrustedGitExe;
      }
    } catch {
      // continue
    }
  }
  if (process.platform === 'win32') {
    for (const fallback of [
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Program Files\\Git\\bin\\git.exe',
    ]) {
      if (existsSync(fallback)) {
        cachedTrustedGitExe = fallback;
        return cachedTrustedGitExe;
      }
    }
  }
  cachedTrustedGitExe = null;
  return null;
}

export function buildSafeGitEnv(
  extraConfigPairs: readonly (readonly [string, string])[] = [],
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase().startsWith('GIT_')) continue;
    cleanEnv[k] = v;
  }
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1';
  cleanEnv.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  cleanEnv.GIT_ATTR_NOSYSTEM = '1';
  cleanEnv.GIT_TERMINAL_PROMPT = '0';
  cleanEnv.GIT_OPTIONAL_LOCKS = '0';
  cleanEnv.GIT_EXTERNAL_DIFF = '';
  cleanEnv.GIT_PAGER = 'cat';
  if (extraConfigPairs.length > 0) {
    cleanEnv.GIT_CONFIG_COUNT = String(extraConfigPairs.length);
    for (let i = 0; i < extraConfigPairs.length; i++) {
      cleanEnv[`GIT_CONFIG_KEY_${i}`] = extraConfigPairs[i][0];
      cleanEnv[`GIT_CONFIG_VALUE_${i}`] = extraConfigPairs[i][1];
    }
  }
  return cleanEnv;
}

export const BASE_SAFE_GIT_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'credential.helper=',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'core.pager=cat',
  '-c',
  'core.sshCommand=',
  '-c',
  'core.askPass=',
  '-c',
  'core.editor=',
  '-c',
  'sequence.editor=',
  '-c',
  'gpg.program=',
  '-c',
  'diff.external=',
];

const SAFE_GIT_SUBSECTION_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_GIT_KEY_RE = /^[A-Za-z0-9-]+$/;

type ParsedGitConfigSection = {
  section: string;
  subsection: string | null;
  keys: Set<string>;
};

/**
 * Pure-Node lexical Git config scanner modeled after Git's config.c grammar.
 * Handles multiple section headers per line, quoted subsections with escapes,
 * legacy dot subsections, inline comments, and backslash continuations.
 * Fails closed on any malformed syntax.
 */
function parseGitConfigLexical(
  text: string,
): { ok: true; sections: ParsedGitConfigSection[] } | { ok: false; reason: string } {
  const sections: ParsedGitConfigSection[] = [];
  let current: ParsedGitConfigSection | null = null;
  const len = text.length;
  let i = 0;

  const skipCommentToEol = () => {
    while (i < len && text[i] !== '\n') i++;
    if (i < len && text[i] === '\n') i++;
  };

  while (i < len) {
    while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n' || text[i] === '\ufeff')) {
      i++;
    }
    if (i >= len) break;

    const ch = text[i];
    if (ch === '#' || ch === ';') {
      skipCommentToEol();
      continue;
    }

    if (ch === '[') {
      i++;
      const secStart = i;
      while (i < len && /[A-Za-z0-9-]/.test(text[i])) i++;
      if (i === secStart) return { ok: false, reason: 'git_config_unparseable_section' };
      const section = text.slice(secStart, i).toLowerCase();
      let subsection: string | null = null;

      if (i < len && text[i] === '.') {
        i++;
        const subStart = i;
        while (i < len && text[i] !== ']' && text[i] !== '\n' && text[i] !== '\r') i++;
        if (i >= len || text[i] !== ']') return { ok: false, reason: 'git_config_unparseable_section' };
        subsection = text.slice(subStart, i).toLowerCase();
        i++;
      } else if (i < len && (text[i] === ' ' || text[i] === '\t')) {
        while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
        if (i >= len || text[i] !== '"') return { ok: false, reason: 'git_config_unparseable_section' };
        i++;
        let sub = '';
        let closed = false;
        while (i < len) {
          const c = text[i];
          if (c === '\n' || c === '\r') return { ok: false, reason: 'git_config_unparseable_section' };
          if (c === '\\') {
            i++;
            if (i >= len || text[i] === '\n' || text[i] === '\r') {
              return { ok: false, reason: 'git_config_unparseable_section' };
            }
            sub += text[i++];
            continue;
          }
          if (c === '"') {
            i++;
            closed = true;
            break;
          }
          sub += c;
          i++;
        }
        if (!closed || i >= len || text[i] !== ']') {
          return { ok: false, reason: 'git_config_unparseable_section' };
        }
        subsection = sub;
        i++;
      } else if (i < len && text[i] === ']') {
        i++;
      } else {
        return { ok: false, reason: 'git_config_unparseable_section' };
      }

      current = { section, subsection, keys: new Set<string>() };
      sections.push(current);
      continue;
    }

    const keyStart = i;
    while (i < len && /[A-Za-z0-9-]/.test(text[i])) i++;
    if (i === keyStart) return { ok: false, reason: 'git_config_unparseable_key' };
    const key = text.slice(keyStart, i).toLowerCase();
    if (current) current.keys.add(key);

    while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i < len && text[i] === '=') {
      i++;
      let inQuotes = false;
      while (i < len) {
        const c = text[i];
        if (c === '\\') {
          i++;
          if (i < len && text[i] === '\r') {
            i++;
            if (i < len && text[i] === '\n') i++;
            continue;
          }
          if (i < len && text[i] === '\n') {
            i++;
            continue;
          }
          if (i < len) i++;
          continue;
        }
        if (c === '"') {
          inQuotes = !inQuotes;
          i++;
          continue;
        }
        if (!inQuotes && (c === '#' || c === ';')) {
          skipCommentToEol();
          break;
        }
        if (c === '\n') {
          if (inQuotes) return { ok: false, reason: 'git_config_unclosed_quote' };
          i++;
          break;
        }
        i++;
      }
      if (inQuotes) return { ok: false, reason: 'git_config_unclosed_quote' };
    } else if (i < len && (text[i] === '#' || text[i] === ';')) {
      skipCommentToEol();
    } else if (i < len && (text[i] === '\r' || text[i] === '\n')) {
      if (text[i] === '\r') i++;
      if (i < len && text[i] === '\n') i++;
    } else if (i < len) {
      return { ok: false, reason: 'git_config_unparseable_key' };
    }
  }

  return { ok: true, sections };
}

/**
 * Pure-Node repo Git config safety inspection: neutralizes allowlisted drivers via BOTH `-c`
 * and `GIT_CONFIG_*`, and fails closed on `[include]`/`[includeIf]` or unsafe subsection names.
 */
export function inspectRepoGitConfigSafety(
  gitDir: string,
  commonDir: string | null,
):
  | { safe: true; overrideArgs: string[]; overrideConfigPairs: [string, string][] }
  | { safe: false; reason: string } {
  const candidates = new Set<string>([join(gitDir, 'config'), join(gitDir, 'config.worktree')]);
  if (commonDir) candidates.add(join(commonDir, 'config'));

  const filterNames = new Set<string>();
  const diffDrivers = new Set<string>();
  const mergeDrivers = new Set<string>();
  const credentialSubsections = new Set<string>();
  const gpgSubsections = new Set<string>();
  const pagerCommands = new Set<string>();
  let repoSetsAutocrlf = false;

  for (const cfgPath of candidates) {
    let st;
    try {
      st = lstatSync(cfgPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { safe: false, reason: 'git_config_symlink_rejected' };
    }
    if (st.size > MAX_GIT_CONFIG_BYTES) {
      return { safe: false, reason: 'git_config_too_large' };
    }
    const text = readFileSync(cfgPath, 'utf8');
    const parsed = parseGitConfigLexical(text);
    if (!parsed.ok) return { safe: false, reason: parsed.reason };

    for (const sec of parsed.sections) {
      if (sec.section === 'core' && sec.keys.has('autocrlf')) {
        repoSetsAutocrlf = true;
      }
      if (sec.section === 'include' || sec.section === 'includeif') {
        return { safe: false, reason: 'git_config_include_rejected' };
      }
      if (sec.section === 'filter') {
        if (!sec.subsection) return { safe: false, reason: 'git_config_unparseable_filter_section' };
        if (!SAFE_GIT_SUBSECTION_RE.test(sec.subsection)) {
          return { safe: false, reason: 'git_config_unsafe_filter_subsection' };
        }
        filterNames.add(sec.subsection);
        continue;
      }
      if (sec.section === 'diff' && sec.subsection !== null) {
        if (!sec.subsection || !SAFE_GIT_SUBSECTION_RE.test(sec.subsection)) {
          return { safe: false, reason: 'git_config_unsafe_diff_subsection' };
        }
        diffDrivers.add(sec.subsection);
        continue;
      }
      if (sec.section === 'merge' && sec.subsection !== null && sec.keys.has('driver')) {
        if (!sec.subsection || !SAFE_GIT_SUBSECTION_RE.test(sec.subsection)) {
          return { safe: false, reason: 'git_config_unsafe_merge_subsection' };
        }
        mergeDrivers.add(sec.subsection);
        continue;
      }
      if (sec.section === 'credential' && sec.subsection !== null && sec.keys.has('helper')) {
        if (!sec.subsection || !SAFE_GIT_SUBSECTION_RE.test(sec.subsection)) {
          return { safe: false, reason: 'git_config_unsafe_credential_subsection' };
        }
        credentialSubsections.add(sec.subsection);
        continue;
      }
      if (sec.section === 'gpg' && sec.subsection !== null && sec.keys.has('program')) {
        if (!sec.subsection || !SAFE_GIT_SUBSECTION_RE.test(sec.subsection)) {
          return { safe: false, reason: 'git_config_unsafe_gpg_subsection' };
        }
        gpgSubsections.add(sec.subsection);
        continue;
      }
      if (sec.section === 'pager') {
        for (const k of sec.keys) {
          if (!SAFE_GIT_KEY_RE.test(k)) return { safe: false, reason: 'git_config_unsafe_pager_key' };
          pagerCommands.add(k);
        }
      }
    }
  }

  const overrideArgs: string[] = [];
  const overrideConfigPairs: [string, string][] = [];
  const pushOverride = (key: string, value: string) => {
    overrideArgs.push('-c', `${key}=${value}`);
    overrideConfigPairs.push([key, value]);
  };

  if (!repoSetsAutocrlf) {
    const gitExe = resolveTrustedGitExecutable();
    const hostAutocrlf = gitExe ? resolveHostAutocrlf(gitExe) : null;
    if (hostAutocrlf) pushOverride('core.autocrlf', hostAutocrlf);
  }
  for (const name of filterNames) {
    pushOverride(`filter.${name}.clean`, '');
    pushOverride(`filter.${name}.smudge`, '');
    pushOverride(`filter.${name}.process`, '');
    pushOverride(`filter.${name}.required`, 'false');
  }
  for (const name of diffDrivers) {
    pushOverride(`diff.${name}.command`, '');
    pushOverride(`diff.${name}.textconv`, '');
  }
  for (const name of mergeDrivers) {
    pushOverride(`merge.${name}.driver`, '');
  }
  for (const name of credentialSubsections) {
    pushOverride(`credential.${name}.helper`, '');
  }
  for (const name of gpgSubsections) {
    pushOverride(`gpg.${name}.program`, '');
  }
  for (const cmd of pagerCommands) {
    pushOverride(`pager.${cmd}`, 'false');
  }

  return { safe: true, overrideArgs, overrideConfigPairs };
}

export type PureNodeGitDirsResult =
  | {
      ok: true;
      isGitRepo: true;
      worktreeRoot: string;
      gitDir: string;
      commonDir: string;
    }
  | {
      ok: false;
      isGitRepo: boolean;
      error: string | null;
    };

/**
 * Pure-Node Git worktree root/admin directory resolution (zero `git.exe` spawns).
 * Rejects symlinks/junctions on `.git`, `HEAD`, `commondir`, `gitDir`, `commonDir`, and `objects/`.
 */
export function resolveGitAdminDirsPureNode(realRootPath: string): PureNodeGitDirsResult {
  const dotGitPath = join(realRootPath, '.git');
  let dotGitSt;
  try {
    dotGitSt = lstatSync(dotGitPath);
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }

  if (dotGitSt.isSymbolicLink()) {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
  }

  let gitDirRaw: string;
  if (dotGitSt.isDirectory()) {
    gitDirRaw = dotGitPath;
  } else if (dotGitSt.isFile()) {
    if (dotGitSt.size <= 0 || dotGitSt.size > MAX_DOTGIT_FILE_BYTES) {
      return { ok: false, isGitRepo: false, error: null };
    }
    let rawBuf: Buffer;
    try {
      rawBuf = readFileSync(dotGitPath);
    } catch {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    if (rawBuf.includes(0)) return { ok: false, isGitRepo: false, error: null };
    const firstLine = rawBuf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0]?.trim() ?? '';
    const m = /^gitdir:\s*(.+)$/.exec(firstLine);
    if (!m || !m[1].trim()) return { ok: false, isGitRepo: false, error: null };
    gitDirRaw = resolve(realRootPath, m[1].trim());
  } else {
    return { ok: false, isGitRepo: false, error: null };
  }

  let gst;
  try {
    gst = lstatSync(gitDirRaw);
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }
  if (gst.isSymbolicLink() || !gst.isDirectory()) {
    return {
      ok: false,
      isGitRepo: true,
      error: gst.isSymbolicLink() ? 'git_admin_dir_symlink_rejected' : 'git_admin_dir_unreadable',
    };
  }

  let gitDir: string;
  try {
    gitDir = realpathSync(gitDirRaw);
  } catch {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
  }
  if (normalizeForCompare(resolve(gitDirRaw)) !== normalizeForCompare(gitDir)) {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
  }

  try {
    const headSt = lstatSync(join(gitDir, 'HEAD'));
    if (headSt.isSymbolicLink()) return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    if (!headSt.isFile()) return { ok: false, isGitRepo: false, error: null };
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }

  let commonDirRaw = gitDir;
  const commonDirFile = join(gitDir, 'commondir');
  let cmSt = null;
  try {
    cmSt = lstatSync(commonDirFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
  }
  if (cmSt !== null) {
    if (cmSt.isSymbolicLink()) return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    if (!cmSt.isFile() || cmSt.size <= 0 || cmSt.size > MAX_DOTGIT_FILE_BYTES) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    let cmBuf: Buffer;
    try {
      cmBuf = readFileSync(commonDirFile);
    } catch {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    if (cmBuf.includes(0)) return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    const cmText = cmBuf.toString('utf8').trim();
    if (!cmText) return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    commonDirRaw = resolve(gitDir, cmText);
  }

  let cst;
  try {
    cst = lstatSync(commonDirRaw);
  } catch {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
  }
  if (cst.isSymbolicLink() || !cst.isDirectory()) {
    return {
      ok: false,
      isGitRepo: true,
      error: cst.isSymbolicLink() ? 'git_admin_dir_symlink_rejected' : 'git_admin_dir_unreadable',
    };
  }

  let commonDir: string;
  try {
    commonDir = realpathSync(commonDirRaw);
  } catch {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
  }
  if (normalizeForCompare(resolve(commonDirRaw)) !== normalizeForCompare(commonDir)) {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
  }

  try {
    const objSt = lstatSync(join(commonDir, 'objects'));
    if (objSt.isSymbolicLink()) return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    if (!objSt.isDirectory()) return { ok: false, isGitRepo: false, error: null };
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }

  return { ok: true, isGitRepo: true, worktreeRoot: realRootPath, gitDir, commonDir };
}

/**
 * Shared pure-Node `packed-refs` parser reused by both `scope.ts` and `worktree-git.ts`.
 */
export function parsePackedRefs(commonDir: string): { map: Map<string, string>; incomplete: boolean } {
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
    if (t.length > 41 && t[40] === ' ') {
      const oid = t.slice(0, 40).toLowerCase();
      const ref = t.slice(41).trim();
      if (FULL_HEX_OID_RE.test(oid) && ref) {
        map.set(ref, oid);
      }
    }
  }
  return { map, incomplete: false };
}

export function resolveRefOidPureNode(
  commonDir: string,
  refPath: string,
  packed?: Map<string, string>,
  depth = 0,
): string | null {
  if (depth > 5 || !refPath.startsWith('refs/') || refPath.includes('..') || refPath.includes('\\')) {
    return null;
  }
  const loosePath = join(commonDir, ...refPath.split('/'));
  try {
    const st = lstatSync(loosePath);
    if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_DOTGIT_FILE_BYTES) {
      const raw = readFileSync(loosePath, 'utf8').trim();
      if (FULL_HEX_OID_RE.test(raw)) return raw.toLowerCase();
      if (raw.startsWith('ref:')) {
        return resolveRefOidPureNode(commonDir, raw.slice(4).trim(), packed, depth + 1);
      }
    }
  } catch {
    // Fall through to packed-refs
  }
  const packedMap = packed ?? parsePackedRefs(commonDir).map;
  return packedMap.get(refPath) ?? null;
}

function classifyDirtyStatus(xy: string, isRename: boolean): GitDirtyFileStatus {
  if (isRename) return 'renamed';
  const x = xy[0] ?? '.';
  const y = xy[1] ?? '.';
  if (x !== '.' && y !== '.') return 'both';
  if (x !== '.') return 'staged';
  return 'unstaged';
}

function extractPorcelainV2Path(rec: string, skipFields: number): string {
  // Format: `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` (8 space-separated prefixes before path)
  // Format: `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>` (9 prefixes)
  // Format: `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>` (10 prefixes)
  let pos = 0;
  for (let f = 0; f < skipFields; f++) {
    const next = rec.indexOf(' ', pos);
    if (next < 0) return '';
    pos = next + 1;
  }
  return rec.slice(pos);
}

export function emptyNonGitWorktree(reason: string | null = null): WorktreeIdentity {
  return {
    isGitRepo: false,
    gitAvailable: true,
    worktreeRoot: null,
    gitDir: null,
    head: null,
    branch: null,
    detached: false,
    upstreamRef: null,
    aheadCount: null,
    behindCount: null,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    dirtyFiles: [],
    dirtyFilesTruncated: false,
    statusDigest: reason ? `non-git:${reason}` : 'non-git',
    error: reason,
  };
}

/**
 * Strictly read-only Git worktree inspection. Never executes hooks, clean/smudge/process filters,
 * or external diff drivers. Parses branch, HEAD, upstream ahead/behind, and actual dirty file paths
 * in a single `git status --porcelain=v2 -z --branch --untracked-files=all` invocation.
 */
export function inspectGitWorktree(realRootPath: string): WorktreeIdentity {
  const empty = emptyNonGitWorktree();
  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe) {
    return { ...empty, gitAvailable: false, error: 'git_not_installed' };
  }
  if (isPathStrictlyInside(realRootPath, gitExe)) {
    return { ...empty, gitAvailable: false, error: 'git_executable_inside_workspace_rejected' };
  }

  const dirs = resolveGitAdminDirsPureNode(realRootPath);
  if (!dirs.ok) {
    if (!dirs.isGitRepo) return empty;
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot: realRootPath,
      statusDigest: 'git-unsafe-config',
      error: dirs.error,
    };
  }

  const { worktreeRoot, gitDir, commonDir } = dirs;
  const safety = inspectRepoGitConfigSafety(gitDir, commonDir);
  if (!safety.safe) {
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot,
      gitDir,
      statusDigest: 'git-unsafe-config',
      error: safety.reason,
    };
  }

  let statusBuf: Buffer;
  try {
    statusBuf = execFileSync(
      gitExe,
      [
        ...BASE_SAFE_GIT_ARGS,
        ...safety.overrideArgs,
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--untracked-files=all',
      ],
      {
        cwd: realRootPath,
        env: buildSafeGitEnv(safety.overrideConfigPairs),
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    return {
      ...empty,
      isGitRepo: true,
      worktreeRoot,
      gitDir,
      statusDigest: 'git-status-error',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const records = statusBuf.toString('utf8').split('\0');
  let head: string | null = null;
  let branch: string | null = null;
  let detached = false;
  let upstreamRef: string | null = null;
  let aheadCount: number | null = null;
  let behindCount: number | null = null;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let conflictedCount = 0;
  const dirtyFiles: GitDirtyFile[] = [];
  let dirtyFilesTruncated = false;

  const pushDirty = (item: GitDirtyFile) => {
    if (dirtyFiles.length < MAX_DIRTY_FILES) {
      dirtyFiles.push(item);
    } else {
      dirtyFilesTruncated = true;
    }
  };

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith('# branch.oid ')) {
      const oid = rec.slice('# branch.oid '.length).trim();
      head = oid === '(initial)' ? null : oid;
    } else if (rec.startsWith('# branch.head ')) {
      const b = rec.slice('# branch.head '.length).trim();
      if (b === '(detached)') {
        detached = true;
        branch = null;
      } else {
        branch = b;
      }
    } else if (rec.startsWith('# branch.upstream ')) {
      const u = rec.slice('# branch.upstream '.length).trim();
      if (u) upstreamRef = u;
    } else if (rec.startsWith('# branch.ab ')) {
      const m = /^\+(\d+)\s+-(\d+)$/.exec(rec.slice('# branch.ab '.length).trim());
      if (m) {
        aheadCount = Number(m[1]);
        behindCount = Number(m[2]);
      }
    } else if (rec.startsWith('1 ')) {
      const xy = rec.slice(2, 4);
      if (xy[0] && xy[0] !== '.') stagedCount++;
      if (xy[1] && xy[1] !== '.') unstagedCount++;
      const filePath = extractPorcelainV2Path(rec, 8);
      if (filePath) {
        pushDirty({ path: filePath, code: xy, status: classifyDirtyStatus(xy, false) });
      }
    } else if (rec.startsWith('2 ')) {
      const xy = rec.slice(2, 4);
      if (xy[0] && xy[0] !== '.') stagedCount++;
      if (xy[1] && xy[1] !== '.') unstagedCount++;
      const filePath = extractPorcelainV2Path(rec, 9);
      const originalPath = records[i + 1] ?? null;
      i++; // consume extra NUL-terminated original path
      if (filePath) {
        pushDirty({ path: filePath, originalPath, code: xy, status: classifyDirtyStatus(xy, true) });
      }
    } else if (rec.startsWith('u ')) {
      conflictedCount++;
      const xy = rec.slice(2, 4);
      const filePath = extractPorcelainV2Path(rec, 10);
      if (filePath) {
        pushDirty({ path: filePath, code: xy, status: 'conflicted' });
      }
    } else if (rec.startsWith('? ')) {
      untrackedCount++;
      const filePath = rec.slice(2);
      if (filePath) {
        pushDirty({ path: filePath, code: '??', status: 'untracked' });
      }
    }
  }

  const dirty = stagedCount + unstagedCount + untrackedCount + conflictedCount > 0;
  return {
    isGitRepo: true,
    gitAvailable: true,
    worktreeRoot,
    gitDir,
    head,
    branch,
    detached,
    upstreamRef,
    aheadCount,
    behindCount,
    dirty,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictedCount,
    dirtyFiles,
    dirtyFilesTruncated,
    statusDigest: sha256(statusBuf),
    error: null,
  };
}
