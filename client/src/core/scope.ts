import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { decode } from './domain.js';
import type { EvidenceFileView, Frame, SourceDigests, WorktreeIdentity } from './types.js';

export const MAX_EVIDENCE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_EXTRA_MANIFESTS = 256;
export const MAX_EXTRA_MANIFEST_BYTES = 256 * 1024; // 256 KiB
const MAX_GIT_CONFIG_BYTES = 256 * 1024;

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
    throw new ScopeSecurityError('invalid_root', '工作区路径无效');
  }
  const abs = resolve(inputPath);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new ScopeSecurityError('root_unavailable', '工作区目录不存在或不可访问');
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
    throw new ScopeSecurityError('root_identity_changed', '授权根目录真实路径已改变，需要重新授权');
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
  maxBytes = MAX_EVIDENCE_BYTES,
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
      throw new ScopeSecurityError('file_missing', `缺失授权文件：${cleanRel}`);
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
  maxBytes = MAX_EVIDENCE_BYTES,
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
 * Handles multiple section headers per line (`[core] [filter "x"]`), quoted subsections with escapes,
 * legacy dot subsections (`[diff.evil]`), inline `#`/`;` comments, and backslash line continuations.
 * Returns `{ ok: false, reason }` (fail-closed) on any malformed header or syntax anomaly.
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
    // Skip whitespace & BOM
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
      i++; // consume '['
      const secStart = i;
      while (i < len && /[A-Za-z0-9-]/.test(text[i])) i++;
      if (i === secStart) {
        return { ok: false, reason: 'git_config_unparseable_section' };
      }
      const section = text.slice(secStart, i).toLowerCase();
      let subsection: string | null = null;

      if (i < len && text[i] === '.') {
        // Legacy dot-separated subsection `[section.subsection]` (case-insensitive in Git)
        i++; // consume '.'
        const subStart = i;
        while (i < len && text[i] !== ']' && text[i] !== '\n' && text[i] !== '\r') i++;
        if (i >= len || text[i] !== ']') {
          return { ok: false, reason: 'git_config_unparseable_section' };
        }
        subsection = text.slice(subStart, i).toLowerCase();
        i++; // consume ']'
      } else if (i < len && (text[i] === ' ' || text[i] === '\t')) {
        while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
        if (i >= len || text[i] !== '"') {
          return { ok: false, reason: 'git_config_unparseable_section' };
        }
        i++; // consume opening '"'
        let sub = '';
        let closed = false;
        while (i < len) {
          const c = text[i];
          if (c === '\n' || c === '\r') {
            return { ok: false, reason: 'git_config_unparseable_section' };
          }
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
        i++; // consume ']'
      } else if (i < len && text[i] === ']') {
        i++; // consume ']'
      } else {
        return { ok: false, reason: 'git_config_unparseable_section' };
      }

      current = { section, subsection, keys: new Set<string>() };
      sections.push(current);
      // Immediately loop: Git allows another `[section]` or a key right after `]` on the same line!
      continue;
    }

    // Parse variable key (`key` or `key = value`) until unquoted/unescaped EOL
    const keyStart = i;
    while (i < len && /[A-Za-z0-9-]/.test(text[i])) i++;
    if (i === keyStart) {
      return { ok: false, reason: 'git_config_unparseable_key' };
    }
    const key = text.slice(keyStart, i).toLowerCase();
    if (current) current.keys.add(key);

    while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i < len && text[i] === '=') {
      i++; // consume '='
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
          if (inQuotes) {
            return { ok: false, reason: 'git_config_unclosed_quote' };
          }
          i++;
          break;
        }
        i++;
      }
      if (inQuotes) {
        return { ok: false, reason: 'git_config_unclosed_quote' };
      }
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
 * Inspects repo-local Git config files in pure Node (read-only, zero command execution)
 * to neutralize safe allowlisted `[filter "<name>"]`, `[diff "<name>"]`, `[merge "<name>"]`,
 * `[credential "<name>"]`, `[gpg "<name>"]`, and `[pager]` directives via BOTH CLI `-c` and
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_N`/`GIT_CONFIG_VALUE_N` overrides, and fails closed on
 * any `[include]`/`[includeIf]`, unsafe subsection names (e.g. containing `=`), or malformed syntax.
 */
export function inspectRepoGitConfigSafety(
  gitDir: string,
  commonDir: string | null,
):
  | { safe: true; overrideArgs: string[]; overrideConfigPairs: [string, string][] }
  | { safe: false; reason: string } {
  const candidates = new Set<string>([
    join(gitDir, 'config'),
    join(gitDir, 'config.worktree'),
  ]);
  if (commonDir) {
    candidates.add(join(commonDir, 'config'));
  }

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
    if (!parsed.ok) {
      return { safe: false, reason: parsed.reason };
    }

    for (const sec of parsed.sections) {
      if (sec.section === 'core' && sec.keys.has('autocrlf')) {
        repoSetsAutocrlf = true;
      }
      if (sec.section === 'include' || sec.section === 'includeif') {
        return { safe: false, reason: 'git_config_include_rejected' };
      }
      if (sec.section === 'filter') {
        if (!sec.subsection) {
          return { safe: false, reason: 'git_config_unparseable_filter_section' };
        }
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
          if (!SAFE_GIT_KEY_RE.test(k)) {
            return { safe: false, reason: 'git_config_unsafe_pager_key' };
          }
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
    if (hostAutocrlf) {
      pushOverride('core.autocrlf', hostAutocrlf);
    }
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

const MAX_DOTGIT_FILE_BYTES = 4096;
const FULL_HEX_OID_RE = /^[0-9a-f]{40}$/i;

/**
 * Pure-Node Git worktree root/admin directory resolution (zero `git.exe` spawns).
 * - Only accepts `realRootPath` when `.git` sits directly at `realRootPath` (rejects subfolders of parent repos).
 * - Rejects symlinks/junctions on `.git`, `HEAD`, `commondir`, `gitDir`, and `commonDir` BEFORE invoking Git.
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
    if (rawBuf.includes(0)) {
      return { ok: false, isGitRepo: false, error: null };
    }
    const firstLine = rawBuf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0]?.trim() ?? '';
    const m = /^gitdir:\s*(.+)$/.exec(firstLine);
    if (!m || !m[1].trim()) {
      return { ok: false, isGitRepo: false, error: null };
    }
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

  // Resolve realpath of gitDir FIRST and reject any intermediate symlink/junction traversal!
  let gitDir: string;
  try {
    gitDir = realpathSync(gitDirRaw);
  } catch {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
  }
  if (normalizeForCompare(resolve(gitDirRaw)) !== normalizeForCompare(gitDir)) {
    return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
  }

  // Valid Git admin directories must contain a non-symlink regular HEAD file.
  try {
    const headSt = lstatSync(join(gitDir, 'HEAD'));
    if (headSt.isSymbolicLink()) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    }
    if (!headSt.isFile()) {
      return { ok: false, isGitRepo: false, error: null };
    }
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }

  // Resolve optional commondir strictly relative to post-realpath `gitDir`, distinguishing ENOENT from invalid/unreadable!
  let commonDirRaw = gitDir;
  const commonDirFile = join(gitDir, 'commondir');
  let cmSt = null;
  try {
    cmSt = lstatSync(commonDirFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
  }
  if (cmSt !== null) {
    if (cmSt.isSymbolicLink()) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    }
    if (!cmSt.isFile() || cmSt.size <= 0 || cmSt.size > MAX_DOTGIT_FILE_BYTES) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    let cmBuf: Buffer;
    try {
      cmBuf = readFileSync(commonDirFile);
    } catch {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    if (cmBuf.includes(0)) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
    const cmText = cmBuf.toString('utf8').trim();
    if (!cmText) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_unreadable' };
    }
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

  // Valid Git repositories must also have a non-symlink `objects` directory inside commonDir.
  try {
    const objSt = lstatSync(join(commonDir, 'objects'));
    if (objSt.isSymbolicLink()) {
      return { ok: false, isGitRepo: true, error: 'git_admin_dir_symlink_rejected' };
    }
    if (!objSt.isDirectory()) {
      return { ok: false, isGitRepo: false, error: null };
    }
  } catch {
    return { ok: false, isGitRepo: false, error: null };
  }

  return { ok: true, isGitRepo: true, worktreeRoot: realRootPath, gitDir, commonDir };
}

function resolveRefOidPureNode(commonDir: string, refPath: string, depth = 0): string | null {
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
        return resolveRefOidPureNode(commonDir, raw.slice(4).trim(), depth + 1);
      }
    }
  } catch {
    // Fall through to packed-refs
  }

  const packedPath = join(commonDir, 'packed-refs');
  try {
    const st = lstatSync(packedPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024) {
      const raw = readFileSync(packedPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#') || t.startsWith('^')) continue;
        if (t.length > 41 && t[40] === ' ' && t.slice(41).trim() === refPath) {
          const oid = t.slice(0, 40);
          if (FULL_HEX_OID_RE.test(oid)) return oid.toLowerCase();
        }
      }
    }
  } catch {
    // No packed-refs
  }
  return null;
}

type GitWorktreeCoreResult = {
  worktree: WorktreeIdentity;
  upstreamRefName: string | null;
  commonDir: string | null;
  safety: { safe: true; overrideArgs: string[]; overrideConfigPairs: [string, string][] } | null;
};

function inspectGitWorktreeCore(realRootPath: string): GitWorktreeCoreResult {
  const empty: WorktreeIdentity = {
    isGitRepo: false,
    gitAvailable: true,
    worktreeRoot: null,
    gitDir: null,
    head: null,
    branch: null,
    detached: false,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    statusDigest: 'non-git',
    error: null,
  };

  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe) {
    return { worktree: { ...empty, gitAvailable: false, error: 'git_not_installed' }, upstreamRefName: null, commonDir: null, safety: null };
  }
  // Never execute a git binary located inside the workspace itself.
  if (isPathStrictlyInside(realRootPath, gitExe)) {
    return {
      worktree: { ...empty, gitAvailable: false, error: 'git_executable_inside_workspace_rejected' },
      upstreamRefName: null,
      commonDir: null,
      safety: null,
    };
  }

  const dirs = resolveGitAdminDirsPureNode(realRootPath);
  if (!dirs.ok) {
    if (!dirs.isGitRepo) {
      return { worktree: empty, upstreamRefName: null, commonDir: null, safety: null };
    }
    return {
      worktree: {
        ...empty,
        isGitRepo: true,
        worktreeRoot: realRootPath,
        statusDigest: 'git-unsafe-config',
        error: dirs.error,
      },
      upstreamRefName: null,
      commonDir: null,
      safety: null,
    };
  }

  const { worktreeRoot, gitDir, commonDir } = dirs;
  const safety = inspectRepoGitConfigSafety(gitDir, commonDir);
  if (!safety.safe) {
    return {
      worktree: {
        ...empty,
        isGitRepo: true,
        worktreeRoot,
        gitDir,
        statusDigest: 'git-unsafe-config',
        error: safety.reason,
      },
      upstreamRefName: null,
      commonDir,
      safety: null,
    };
  }

  const statusEnv = buildSafeGitEnv(safety.overrideConfigPairs);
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
        env: statusEnv,
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    return {
      worktree: {
        ...empty,
        isGitRepo: true,
        worktreeRoot,
        gitDir,
        statusDigest: 'git-status-error',
        error: err instanceof Error ? err.message : String(err),
      },
      upstreamRefName: null,
      commonDir,
      safety,
    };
  }

  const records = statusBuf.toString('utf8').split('\0');
  let head: string | null = null;
  let branch: string | null = null;
  let detached = false;
  let upstreamRefName: string | null = null;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let conflictedCount = 0;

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
      if (u) upstreamRefName = u;
    } else if (rec.startsWith('1 ') || rec.startsWith('2 ')) {
      const xy = rec.slice(2, 4);
      if (xy[0] && xy[0] !== '.') stagedCount++;
      if (xy[1] && xy[1] !== '.') unstagedCount++;
      if (rec.startsWith('2 ')) i++; // rename/copy has an extra NUL-terminated original path
    } else if (rec.startsWith('u ')) {
      conflictedCount++;
    } else if (rec.startsWith('? ')) {
      untrackedCount++;
    }
  }

  const dirty = stagedCount + unstagedCount + untrackedCount + conflictedCount > 0;
  const statusDigest = sha256(statusBuf);

  return {
    worktree: {
      isGitRepo: true,
      gitAvailable: true,
      worktreeRoot,
      gitDir,
      head,
      branch,
      detached,
      dirty,
      stagedCount,
      unstagedCount,
      untrackedCount,
      conflictedCount,
      statusDigest,
      error: null,
    },
    upstreamRefName,
    commonDir,
    safety,
  };
}

/**
 * Strictly read-only Git worktree inspection. Never executes hooks, clean/smudge/process filters,
 * or external diff drivers. Falls back gracefully to non-git file-level facts if not a Git repo.
 */
export function inspectGitWorktree(realRootPath: string): WorktreeIdentity {
  return inspectGitWorktreeCore(realRootPath).worktree;
}

export type ProjectGitDetails = {
  worktree: WorktreeIdentity;
  trackingRef: { refName: string; oid: string } | null;
  treeHashes: Record<string, { headTree: string | null; dirty: boolean; commitTrees: Record<string, string | null> }>;
};

const SAFE_HEX_REF_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_SUBPATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * Hardened read-only Git inspection for P2.1-A projects.
 * - ONLY invoked when the user has explicitly authorized `allowGit`.
 * - Never touches the network (only queries local refs/object DB).
 * - Uses identical pure-Node repo-config safety checks and CLI overrides as `inspectGitWorktree`.
 */
export function inspectProjectGitDetails(
  realRootPath: string,
  options?: { treeSubpaths?: string[]; compareCommits?: string[] },
): ProjectGitDetails {
  const core = inspectGitWorktreeCore(realRootPath);
  const { worktree, upstreamRefName, commonDir, safety } = core;
  const emptyResult: ProjectGitDetails = {
    worktree,
    trackingRef: null,
    treeHashes: {},
  };
  if (!worktree.isGitRepo || !worktree.gitAvailable || worktree.error || !worktree.gitDir || !commonDir || !safety) {
    return emptyResult;
  }

  const gitExe = resolveTrustedGitExecutable();
  if (!gitExe || isPathStrictlyInside(realRootPath, gitExe)) {
    return emptyResult;
  }

  const safeEnv = buildSafeGitEnv(safety.overrideConfigPairs);

  // Query local tracking ref ONLY when porcelain v2 reported `# branch.upstream` (never contacts remote).
  let trackingRef: { refName: string; oid: string } | null = null;
  if (!worktree.detached && worktree.branch && upstreamRefName) {
    const pureOid =
      resolveRefOidPureNode(commonDir, `refs/remotes/${upstreamRefName}`) ??
      resolveRefOidPureNode(commonDir, `refs/heads/${upstreamRefName}`);
    if (pureOid) {
      trackingRef = { refName: upstreamRefName, oid: pureOid };
    } else {
      try {
        const oid = execFileSync(
          gitExe,
          [...BASE_SAFE_GIT_ARGS, ...safety.overrideArgs, 'rev-parse', '--verify', '@{upstream}'],
          {
            cwd: realRootPath,
            env: safeEnv,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        ).trim();
        if (SAFE_HEX_REF_RE.test(oid)) {
          trackingRef = { refName: upstreamRefName, oid };
        }
      } catch {
        // Upstream ref not locally fetched yet — normal.
      }
    }
  }

  const treeHashes: ProjectGitDetails['treeHashes'] = {};
  const subpaths = (options?.treeSubpaths ?? []).filter((p) => SAFE_SUBPATH_RE.test(p) && !p.includes('..'));
  const commits = (options?.compareCommits ?? []).filter((c) => SAFE_HEX_REF_RE.test(c));

  if (subpaths.length > 0) {
    // Batch all HEAD:<subpath> and <commit>:<subpath> lookups into ONE cat-file --batch-check spawn.
    const batchSpecs: string[] = [];
    for (const sub of subpaths) {
      batchSpecs.push(`HEAD:${sub}`);
      for (const c of commits) batchSpecs.push(`${c}:${sub}`);
    }
    const batchOids: (string | null)[] = new Array(batchSpecs.length).fill(null);
    try {
      const batchOut = execFileSync(
        gitExe,
        [...BASE_SAFE_GIT_ARGS, ...safety.overrideArgs, 'cat-file', '--batch-check=%(objecttype) %(objectname)'],
        {
          cwd: realRootPath,
          env: safeEnv,
          input: `${batchSpecs.join('\n')}\n`,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          maxBuffer: 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const outLines = batchOut.split(/\r?\n/);
      for (let i = 0; i < batchSpecs.length && i < outLines.length; i++) {
        const parts = outLines[i].trim().split(/\s+/);
        if (parts.length === 2 && (parts[0] === 'tree' || parts[0] === 'blob') && SAFE_HEX_REF_RE.test(parts[1])) {
          batchOids[i] = parts[1].toLowerCase();
        }
      }
    } catch {
      // Leave null entries on error
    }

    let cursor = 0;
    for (const sub of subpaths) {
      const headTree = batchOids[cursor++];
      const commitTrees: Record<string, string | null> = {};
      for (const c of commits) {
        commitTrees[c] = batchOids[cursor++];
      }

      let dirty = false;
      try {
        const stBuf = execFileSync(
          gitExe,
          [
            ...BASE_SAFE_GIT_ARGS,
            ...safety.overrideArgs,
            'status',
            '--porcelain=v2',
            '-z',
            '--untracked-files=all',
            '--',
            sub,
          ],
          {
            cwd: realRootPath,
            env: safeEnv,
            windowsHide: true,
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        dirty = stBuf.length > 0;
      } catch {
        dirty = true;
      }

      treeHashes[sub] = { headTree, dirty, commitTrees };
    }
  }

  return { worktree, trackingRef, treeHashes };
}

export type ScopedReadBatch = {
  fingerprint: string;
  frame: Frame;
  worktree: WorktreeIdentity;
  sourceDigests: SourceDigests;
};

function readExplicitManifestList(
  rootPath: string,
  realRootPath: string,
): { present: boolean; indexBuf?: Buffer; files: string[] } {
  const indexRel = 'manifests/index.json';
  const indexCandidate = join(realRootPath, 'manifests', 'index.json');
  let st;
  try {
    st = lstatSync(indexCandidate);
  } catch {
    return { present: false, files: [] };
  }
  if (st.isSymbolicLink()) {
    throw new ScopeSecurityError(
      'symlink_or_junction_rejected',
      `拒绝通过符号链接读取清单索引：${indexRel}`,
    );
  }
  const indexBuf = readBoundedFileInScope(rootPath, realRootPath, indexRel, MAX_EXTRA_MANIFEST_BYTES);
  const parsed = JSON.parse(indexBuf.toString('utf8'));
  if (parsed?.schema !== 1 || !Array.isArray(parsed.files)) {
    throw new ScopeSecurityError('invalid_manifest_index', 'manifests/index.json 格式无效');
  }
  if (parsed.files.length > MAX_EXTRA_MANIFESTS) {
    throw new ScopeSecurityError('too_many_manifests', '显式清单数量超出 P1 限制');
  }
  const files: string[] = [];
  for (const rel of parsed.files) {
    if (typeof rel !== 'string' || !rel.startsWith('manifests/') || rel.includes('..')) {
      throw new ScopeSecurityError('invalid_manifest_entry', '显式清单只允许引用 manifests/ 内路径');
    }
    files.push(rel.replace(/\\/g, '/'));
  }
  return { present: true, indexBuf, files };
}

function readExtraManifestsIfExplicit(
  rootPath: string,
  realRootPath: string,
): { count: number; digest: string | null } {
  const listed = readExplicitManifestList(rootPath, realRootPath);
  if (!listed.present || !listed.indexBuf) {
    return { count: 0, digest: null };
  }
  const parts: string[] = [sha256(listed.indexBuf)];
  for (const rel of listed.files) {
    const content = readBoundedFileInScope(rootPath, realRootPath, rel, MAX_EXTRA_MANIFEST_BYTES);
    parts.push(`${rel}:${sha256(content)}`);
  }
  return { count: listed.files.length, digest: sha256(parts.join('\n')) };
}

function readScopeOnce(rootPath: string, realRootPath: string): ScopedReadBatch {
  const artifactBuf = readBoundedFileInScope(rootPath, realRootPath, 'Genesis/artifact.bin');
  const manifestBuf = readBoundedFileInScope(rootPath, realRootPath, 'Genesis/runs.json');
  const matcherBuf = readBoundedFileInScope(rootPath, realRootPath, 'ReplayDelta/matcher.json');
  const extra = readExtraManifestsIfExplicit(rootPath, realRootPath);

  const targetSha256 = sha256(artifactBuf);
  const manifestSha256 = sha256(manifestBuf);
  const matcherSha256 = sha256(matcherBuf);
  const frame = decode(targetSha256, manifestBuf.toString('utf8'), matcherBuf.toString('utf8'));
  const worktree = inspectGitWorktree(realRootPath);

  // Never mask a broken/corrupted Git worktree or unsafe repo config as a healthy readable snapshot.
  if (worktree.isGitRepo && worktree.error) {
    throw new ScopeSecurityError('git_worktree_unreadable', `Git 工作树不可读：${worktree.error}`);
  }

  // Distinguish branch literally named "detached" from detached HEAD, and include statusDigest so
  // dirty edits and merge conflicts produce an explicit snapshot delta instead of staying invisible.
  const worktreeKey = worktree.isGitRepo
    ? `git:${worktree.detached ? 'detached' : `branch:${worktree.branch ?? ''}`}:${worktree.head ?? 'initial'}:${worktree.statusDigest}`
    : 'non-git';

  const fingerprint = sha256(
    [
      targetSha256,
      manifestSha256,
      matcherSha256,
      extra.digest ?? 'no-extra',
      worktreeKey,
      'p1-v2',
    ].join('/'),
  );

  return {
    fingerprint,
    frame,
    worktree,
    sourceDigests: {
      targetSha256,
      manifestSha256,
      matcherSha256,
      extraManifestCount: extra.count,
      extraManifestDigest: extra.digest,
    },
  };
}

/**
 * Double-read consistency check per design.md §2.2:
 * Reads authorized sources twice; if fingerprint or worktree identity shifts mid-read,
 * reports unknown (`inconsistent_read`) rather than inventing partial truth.
 */
export function readScopeDoubleCheck(
  rootPath: string,
  realRootPath: string,
): { ok: true; batch: ScopedReadBatch } | { ok: false; reason: string } {
  try {
    const a = readScopeOnce(rootPath, realRootPath);
    const b = readScopeOnce(rootPath, realRootPath);
    if (
      a.fingerprint !== b.fingerprint ||
      a.worktree.head !== b.worktree.head ||
      a.worktree.branch !== b.worktree.branch ||
      a.worktree.statusDigest !== b.worktree.statusDigest
    ) {
      return { ok: false, reason: 'inconsistent_read' };
    }
    return { ok: true, batch: b };
  } catch (err) {
    if (err instanceof ScopeSecurityError) {
      return { ok: false, reason: `${err.code}: ${err.message}` };
    }
    if (err instanceof Error) {
      return { ok: false, reason: err.message };
    }
    throw err;
  }
}

const ALLOWED_CORE_EVIDENCE_FILES = new Set([
  'Genesis/runs.json',
  'ReplayDelta/matcher.json',
  'Genesis/artifact.bin',
  'manifests/index.json',
]);

export function readAuthorizedEvidencePreview(
  workspaceId: string,
  rootPath: string,
  realRootPath: string,
  relativePath: string,
): EvidenceFileView {
  const cleanRel = relativePath.replace(/\\/g, '/');
  try {
    let allowed = ALLOWED_CORE_EVIDENCE_FILES.has(cleanRel);
    if (!allowed && cleanRel.startsWith('manifests/')) {
      // Strictly enforce explicit manifest listing (review-contract.md: 禁止递归/隐式发现材料).
      const listed = readExplicitManifestList(rootPath, realRootPath);
      allowed = listed.present && listed.files.includes(cleanRel);
    }
    if (!allowed) {
      return {
        workspaceId,
        relativePath: cleanRel,
        readable: false,
        sha256: null,
        sizeBytes: null,
        contentPreview: null,
        truncated: false,
        reason: 'file_not_in_authorized_manifest_scope',
      };
    }

    const buf = readBoundedFileInScope(rootPath, realRootPath, cleanRel);
    const digest = sha256(buf);
    if (cleanRel.endsWith('.bin')) {
      const hexHead = buf.subarray(0, 64).toString('hex');
      return {
        workspaceId,
        relativePath: cleanRel,
        readable: true,
        sha256: digest,
        sizeBytes: buf.length,
        contentPreview: `[binary artifact · ${buf.length} bytes · head hex: ${hexHead}${buf.length > 64 ? '…' : ''}]`,
        truncated: buf.length > 64,
        reason: null,
      };
    }
    const maxPreview = 32 * 1024;
    const text = buf.toString('utf8');
    const truncated = text.length > maxPreview;
    return {
      workspaceId,
      relativePath: cleanRel,
      readable: true,
      sha256: digest,
      sizeBytes: buf.length,
      contentPreview: truncated ? text.slice(0, maxPreview) + '\n…(已截断显示)' : text,
      truncated,
      reason: null,
    };
  } catch (err) {
    return {
      workspaceId,
      relativePath: cleanRel,
      readable: false,
      sha256: null,
      sizeBytes: null,
      contentPreview: null,
      truncated: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
