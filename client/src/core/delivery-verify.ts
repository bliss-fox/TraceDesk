import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { parseMarkdownDocument } from './markdown.js';
import { normalizeRelativePath } from './project-scope.js';
import {
  isPathStrictlyInside,
  readBoundedFileInScope,
  ScopeSecurityError,
  sha256,
  verifyRootIntegrity,
} from './scope.js';
import type {
  DeliveryArtifactDiskCheck,
  DeliveryArtifactRole,
  DeliveryArtifactSpec,
  DeliveryArtifactVerification,
  DeliveryBuildInputs,
  DeliveryOwnerDecision,
  DeliveryPackageType,
  DeliveryRunInput,
  DeliveryRunRecord,
  DeliveryStatusAxes,
  ProjectCandidateRecord,
  RemoteVerificationReceipt,
  ReverseFileLookupResult,
  WorktreeSampleState,
} from './types.js';

export const MAX_DELIVERY_BINARY_BYTES = 512 * 1024 * 1024; // 512 MiB (covers packaged Electron exe & app.asar)
export const MAX_DELIVERY_MANIFEST_BYTES = 512 * 1024; // 512 KiB JSON/MD manifest
const HASH_CHUNK_BYTES = 1024 * 1024; // 1 MiB streaming buffer
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function nowIso(): string {
  return new Date().toISOString();
}

export type SafeBinaryHashResult =
  | {
      ok: true;
      sha256: string;
      sizeBytes: number;
      mtimeIso: string;
    }
  | {
      ok: false;
      status: 'missing_at_path' | 'unstable_mid_read' | 'read_error';
      code: string;
      reason: string;
    };

/**
 * Streams full SHA-256 of an authorized delivery file strictly within `realRootPath`.
 * - Verifies root integrity & every path segment (rejects symlinks, NTFS junctions, hardlinks nlink > 1, traversal)
 * - Caps file size at `maxBytes` (default 512 MiB) without loading whole file into RAM
 * - Double-checks `(size, mtimeMs)` before & after read to catch half-writes / mid-read replacements!
 */
export function hashAuthorizedDeliveryFile(
  rootPath: string,
  expectedRealRootPath: string,
  relPath: string,
  maxBytes = MAX_DELIVERY_BINARY_BYTES,
): SafeBinaryHashResult {
  // Inside packaged Electron utilityProcess, Electron's fs patch intercepts `*.asar` paths as virtual
  // directories unless `process.noAsar = true`. Since this routine is purely synchronous and never
  // loads JS modules, temporarily disabling ASAR interception lets us hash real `app.asar` packages!
  const proc = process as unknown as { noAsar?: boolean };
  const prevNoAsar = proc.noAsar;
  proc.noAsar = true;
  try {
    return hashAuthorizedDeliveryFileRaw(rootPath, expectedRealRootPath, relPath, maxBytes);
  } finally {
    if (prevNoAsar === undefined) delete proc.noAsar;
    else proc.noAsar = prevNoAsar;
  }
}

function hashAuthorizedDeliveryFileRaw(
  rootPath: string,
  expectedRealRootPath: string,
  relPath: string,
  maxBytes = MAX_DELIVERY_BINARY_BYTES,
): SafeBinaryHashResult {
  try {
    verifyRootIntegrity(rootPath, expectedRealRootPath);
  } catch (err) {
    return {
      ok: false,
      status: 'read_error',
      code: err instanceof ScopeSecurityError ? err.code : 'root_unavailable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  let cleanRel: string;
  try {
    cleanRel = normalizeRelativePath(relPath);
  } catch (err) {
    return {
      ok: false,
      status: 'read_error',
      code: 'path_traversal_rejected',
      reason: err instanceof Error ? err.message : '非法相对路径',
    };
  }

  const segments = cleanRel.split('/');
  let cursor = expectedRealRootPath;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      return {
        ok: false,
        status: 'missing_at_path',
        code: 'file_missing',
        reason: `指定路径不存在：${cleanRel}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        status: 'read_error',
        code: 'symlink_or_junction_rejected',
        reason: `拒绝通过符号链接或目录联接读取交付文件：${cleanRel}`,
      };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return {
        ok: false,
        status: 'missing_at_path',
        code: 'invalid_directory',
        reason: `路径中间段不是目录：${cleanRel}`,
      };
    }
    if (isLast) {
      if (!st.isFile()) {
        return {
          ok: false,
          status: 'read_error',
          code: 'not_regular_file',
          reason: `目标不是普通文件：${cleanRel}`,
        };
      }
      if (st.nlink > 1) {
        return {
          ok: false,
          status: 'read_error',
          code: 'hardlink_rejected',
          reason: `拒绝读取多硬链接交付文件（可能越出授权根）：${cleanRel}`,
        };
      }
      if (st.size > maxBytes) {
        return {
          ok: false,
          status: 'read_error',
          code: 'file_too_large',
          reason: `交付文件超出读取上限 (${maxBytes} bytes)：${cleanRel}`,
        };
      }
    }
  }

  let targetReal: string;
  try {
    targetReal = realpathSync(cursor);
  } catch {
    return {
      ok: false,
      status: 'missing_at_path',
      code: 'file_missing',
      reason: `文件在核对前已消失：${cleanRel}`,
    };
  }

  if (!isPathStrictlyInside(expectedRealRootPath, targetReal)) {
    return {
      ok: false,
      status: 'read_error',
      code: 'cross_root_escape_rejected',
      reason: `交付文件真实路径越出授权根：${cleanRel}`,
    };
  }
  const relCheck = relative(expectedRealRootPath, targetReal);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    return {
      ok: false,
      status: 'read_error',
      code: 'cross_root_escape_rejected',
      reason: `交付文件相对路径越界：${cleanRel}`,
    };
  }

  let fd: number | null = null;
  try {
    fd = openSync(targetReal, 'r');
    const stBefore = fstatSync(fd);
    if (!stBefore.isFile() || stBefore.nlink > 1 || stBefore.size > maxBytes) {
      return {
        ok: false,
        status: 'read_error',
        code: 'file_constraint_failed',
        reason: `交付文件打开后安全检查失败：${cleanRel}`,
      };
    }

    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(4096, stBefore.size)));
    let totalRead = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        return {
          ok: false,
          status: 'read_error',
          code: 'file_too_large',
          reason: `读取过程超出大小上限：${cleanRel}`,
        };
      }
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }

    const stAfter = fstatSync(fd);
    let pathStAfter;
    try {
      pathStAfter = lstatSync(cursor);
    } catch {
      return {
        ok: false,
        status: 'unstable_mid_read',
        code: 'file_removed_mid_read',
        reason: `文件在计算摘要期间被移除：${cleanRel}`,
      };
    }

    if (
      stBefore.size !== stAfter.size ||
      stBefore.mtimeMs !== stAfter.mtimeMs ||
      totalRead !== stAfter.size ||
      pathStAfter.isSymbolicLink() ||
      pathStAfter.size !== stAfter.size ||
      pathStAfter.mtimeMs !== stAfter.mtimeMs
    ) {
      return {
        ok: false,
        status: 'unstable_mid_read',
        code: 'file_changed_mid_read',
        reason: `文件在计算 SHA-256 期间发生变化（疑似正在写入或覆盖）：${cleanRel}`,
      };
    }

    return {
      ok: true,
      sha256: hash.digest('hex').toLowerCase(),
      sizeBytes: stAfter.size,
      mtimeIso: new Date(stAfter.mtimeMs).toISOString(),
    };
  } catch (err) {
    return {
      ok: false,
      status: 'read_error',
      code: 'read_failed',
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export type ParsedDeliverySource = {
  sourcePath: string;
  format: 'json_manifest_v1' | 'handoff_markdown_table' | 'manual_selection';
  taskId: string | null;
  roundLabel: string | null;
  candidateLabel: string | null;
  revisionLabel: string | null;
  ruleVersion: string | null;
  baselineCommit: string | null;
  frozenCodeCommit: string | null;
  integrationCommit: string | null;
  handoffCommit: string | null;
  signoffOrArchiveCommit: string | null;
  buildInputs: DeliveryBuildInputs | null;
  artifacts: DeliveryArtifactSpec[];
  rejectedArtifactTypes: DeliveryPackageType[];
  runs: DeliveryRunInput[];
  ownerDecision: DeliveryOwnerDecision | null;
  remoteReceipts: RemoteVerificationReceipt[];
  warnings: string[];
};

function classifyArtifactPackageType(label: string, relPath: string): {
  packageType: DeliveryPackageType;
  role: DeliveryArtifactRole;
} {
  const lower = `${label} ${relPath}`.toLowerCase();
  const isTest = /test-build|测试专用|测试包|with-test-bridge|test_build/.test(lower);
  const isRelease = /release|正式发布|正式包|无测试桥/.test(lower);
  const isExe = /\.exe$/i.test(relPath) || /可执行文件/.test(label);
  const isAsar = /\.asar$/i.test(relPath) || /应用归档|app\.asar/.test(lower);

  if (isTest) {
    return {
      packageType: 'test_build',
      role: isExe ? 'test_exe' : isAsar ? 'test_asar' : 'binary',
    };
  }
  if (isRelease) {
    return {
      packageType: 'release',
      role: isExe ? 'release_exe' : isAsar ? 'release_asar' : 'binary',
    };
  }
  if (/\.(dll|so|dylib|lib)$/i.test(relPath)) {
    return { packageType: 'other', role: 'library' };
  }
  if (/\.(md|txt|json)$/i.test(relPath)) {
    return { packageType: 'code_only', role: 'doc' };
  }
  return { packageType: 'other', role: isExe || isAsar ? 'binary' : 'other' };
}

/**
 * Parses explicit versioned JSON delivery manifest (`schemaVersion: 1`, `kind: 'tracedesk-delivery-manifest'`).
 */
export function parseDeliveryManifestJson(
  sourcePath: string,
  text: string,
): { ok: true; parsed: ParsedDeliverySource } | { ok: false; error: string } {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, error: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
  if (raw?.schemaVersion !== 1 || raw?.kind !== 'tracedesk-delivery-manifest') {
    return {
      ok: false,
      error: `不支持的交付清单格式或版本（需 schemaVersion=1 且 kind=tracedesk-delivery-manifest）`,
    };
  }

  const warnings: string[] = [];
  const artifacts: DeliveryArtifactSpec[] = [];
  const rejectedArtifactTypes: DeliveryPackageType[] = [];
  const validPkgTypes = new Set<DeliveryPackageType>(['release', 'test_build', 'code_only', 'other']);
  if (Array.isArray(raw.artifacts)) {
    for (let i = 0; i < raw.artifacts.length; i++) {
      const a = (raw.artifacts[i] ?? {}) as Record<string, unknown>;
      const rawPath = typeof a.relativePath === 'string' ? a.relativePath : '';
      const label = typeof a.label === 'string' && a.label.trim() ? a.label.trim() : rawPath;
      const inferred = classifyArtifactPackageType(label, rawPath);
      const packageType = validPkgTypes.has(a.packageType as DeliveryPackageType)
        ? (a.packageType as DeliveryPackageType) : inferred.packageType;
      let normPath: string;
      try {
        normPath = normalizeRelativePath(rawPath);
      } catch {
        if (!a.historicalRetained) rejectedArtifactTypes.push(packageType);
        warnings.push(`第 ${i + 1} 条产物的 relativePath 缺失或非法，已拒绝。`);
        continue;
      }
      const validRoles = new Set<DeliveryArtifactRole>([
        'release_exe',
        'release_asar',
        'test_exe',
        'test_asar',
        'binary',
        'library',
        'doc',
        'other',
      ]);
      const expectedSha =
        typeof a.expectedSha256 === 'string' && SHA256_HEX_RE.test(a.expectedSha256.trim())
          ? a.expectedSha256.trim().toLowerCase()
          : null;
      if (a.expectedSha256 && !expectedSha) {
        warnings.push(`产物 ${label} 的 expectedSha256 不是合法 64 位 SHA-256，按缺失处理。`);
      }

      artifacts.push({
        id: typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `art-${i + 1}`,
        label,
        packageType,
        role: validRoles.has(a.role as DeliveryArtifactRole)
          ? (a.role as DeliveryArtifactRole)
          : inferred.role,
        relativePath: normPath,
        expectedSha256: expectedSha,
        sizeBytes: typeof a.sizeBytes === 'number' ? a.sizeBytes : null,
        loadedBy: typeof a.loadedBy === 'string' ? a.loadedBy : null,
        historicalRetained: Boolean(a.historicalRetained),
        notes: typeof a.notes === 'string' ? a.notes : undefined,
      });
    }
  }

  let buildInputs: DeliveryBuildInputs | null = null;
  if (raw.buildInputs && typeof raw.buildInputs === 'object') {
    const b = raw.buildInputs as Record<string, unknown>;
    buildInputs = {
      sourceCommit: typeof b.sourceCommit === 'string' ? b.sourceCommit.trim().toLowerCase() : null,
      workingTreeScope: typeof b.workingTreeScope === 'string' ? b.workingTreeScope : null,
      config: typeof b.config === 'string' ? b.config : null,
      dependencies: Array.isArray(b.dependencies) ? b.dependencies.map(String) : [],
      targetPlatform: typeof b.targetPlatform === 'string' ? b.targetPlatform : null,
      buildId: typeof b.buildId === 'string' ? b.buildId : null,
      builtAt: typeof b.builtAt === 'string' ? b.builtAt : null,
    };
  }

  const runs: DeliveryRunInput[] = [];
  if (Array.isArray(raw.runs)) {
    for (const r of raw.runs) {
      if (!r || typeof r !== 'object') continue;
      const obj = r as Record<string, unknown>;
      const contentSha =
        typeof obj.contentSha256 === 'string' && obj.contentSha256.trim()
          ? obj.contentSha256.trim().toLowerCase()
          : sha256(JSON.stringify(obj));
      const verdict = (['pass', 'fail', 'blocked', 'unverified'].includes(String(obj.verdict))
        ? String(obj.verdict)
        : 'unverified') as DeliveryRunInput['verdict'];
      const method = (['direct_run', 'material_review', 'forwarded_report'].includes(String(obj.method))
        ? String(obj.method)
        : 'material_review') as DeliveryRunInput['method'];
      runs.push({
        projectNs: typeof obj.project === 'string' && obj.project.trim() ? obj.project.trim() : 'unknown',
        sourceNs:
          typeof obj.sourceNamespace === 'string' && obj.sourceNamespace.trim()
            ? obj.sourceNamespace.trim()
            : 'unknown',
        runId: typeof obj.runId === 'string' && obj.runId.trim() ? obj.runId.trim() : null,
        batchId: typeof obj.batchId === 'string' && obj.batchId.trim() ? obj.batchId.trim() : null,
        contentSha256: contentSha,
        loadedArtifacts: Array.isArray(obj.loadedArtifacts)
          ? obj.loadedArtifacts.map((x) => String(x).trim().toLowerCase())
          : [],
        verdict,
        method,
        forwardedBy: Array.isArray(obj.forwardedBy) ? obj.forwardedBy.map(String) : [],
        worktreeReusePermitted: Boolean(obj.worktreeReusePermitted),
        scopeNote: typeof obj.scopeNote === 'string' ? obj.scopeNote : '',
      });
    }
  }

  let ownerDecision: DeliveryOwnerDecision | null = null;
  if (raw.ownerDecision && typeof raw.ownerDecision === 'object') {
    const d = raw.ownerDecision as Record<string, unknown>;
    const valid = new Set(['undecided', 'accepted_limited', 'accepted', 'reverify', 'rejected']);
    ownerDecision = {
      status: (valid.has(String(d.status)) ? String(d.status) : 'undecided') as DeliveryOwnerDecision['status'],
      owner: typeof d.owner === 'string' ? d.owner : null,
      decidedAt: typeof d.decidedAt === 'string' ? d.decidedAt : null,
      scopeNote: typeof d.scopeNote === 'string' ? d.scopeNote : null,
      expiresAt: d.expiresAt == null ? null : typeof d.expiresAt === 'string' ? d.expiresAt : '',
    };
  }

  const remoteReceipts: RemoteVerificationReceipt[] = [];
  if (Array.isArray(raw.remoteReceipts)) {
    for (let i = 0; i < raw.remoteReceipts.length; i++) {
      const rr = raw.remoteReceipts[i] as Record<string, unknown>;
      if (!rr || typeof rr.fullOid !== 'string' || !/^[0-9a-f]{40}$/i.test(rr.fullOid.trim())) continue;
      remoteReceipts.push({
        id: typeof rr.id === 'string' ? rr.id : `rcpt-${i + 1}`,
        source: typeof rr.source === 'string' ? rr.source : 'manifest_receipt',
        remoteName: typeof rr.remoteName === 'string' ? rr.remoteName : 'origin',
        targetRef: typeof rr.targetRef === 'string' ? rr.targetRef : 'refs/heads/main',
        fullOid: rr.fullOid.trim().toLowerCase(),
        verifiedAt: typeof rr.verifiedAt === 'string' ? rr.verifiedAt : '',
        note: typeof rr.note === 'string' ? rr.note : '',
      });
    }
  }

  return {
    ok: true,
    parsed: {
      sourcePath,
      format: 'json_manifest_v1',
      taskId: typeof raw.taskId === 'string' ? raw.taskId : null,
      roundLabel: typeof raw.round === 'string' ? raw.round : null,
      candidateLabel: typeof raw.candidate === 'string' ? raw.candidate : null,
      revisionLabel: typeof raw.revision === 'string' ? raw.revision : null,
      ruleVersion: typeof raw.ruleVersion === 'string' ? raw.ruleVersion : null,
      baselineCommit: typeof raw.baselineCommit === 'string' ? raw.baselineCommit.trim().toLowerCase() : null,
      frozenCodeCommit: typeof raw.frozenCodeCommit === 'string' ? raw.frozenCodeCommit.trim().toLowerCase() : null,
      integrationCommit: typeof raw.integrationCommit === 'string' ? raw.integrationCommit.trim().toLowerCase() : null,
      handoffCommit: typeof raw.handoffCommit === 'string' ? raw.handoffCommit.trim().toLowerCase() : null,
      signoffOrArchiveCommit:
        typeof raw.signoffOrArchiveCommit === 'string' ? raw.signoffOrArchiveCommit.trim().toLowerCase() : null,
      buildInputs,
      artifacts,
      rejectedArtifactTypes,
      runs,
      ownerDecision,
      remoteReceipts,
      warnings,
    },
  };
}

/**
 * Extracts delivery artifact tables (`| 产物 | 路径 | SHA-256 |`) from existing TraceDesk handoff Markdown files.
 * Strictly ignores fenced code blocks, blockquotes, and clearly distinguishes active candidate packages
 * from historical retained packages (`原包零改动保留` / `已归档`).
 */
export function parseHandoffArtifactTable(sourcePath: string, text: string): ParsedDeliverySource | null {
  const rejectedArtifactTypes: DeliveryPackageType[] = [];
  const parsed = parseMarkdownDocument(text);
  const artifacts: DeliveryArtifactSpec[] = [];
  const warnings: string[] = [];

  let candidateLabel: string | null = null;
  let revisionLabel: string | null = null;
  let frozenCodeCommit: string | null = null;
  let taskId: string | null = null;

  const h1 = parsed.sections.find((s) => s.level === 1);
  if (h1) {
    const phaseMatch = h1.title.match(/\b(P\d+(?:\.\d+)?(?:-[A-Z])?|M\d+(?:\.\d+)?)\b/);
    if (phaseMatch) taskId = phaseMatch[1];
    const candMatch = h1.title.match(/候选\s*#(\d+)(?:\s*rev\s*(\d+))?/i);
    if (candMatch) {
      candidateLabel = `候选 #${candMatch[1]}`;
      if (candMatch[2]) revisionLabel = `rev ${candMatch[2]}`;
    }
  }

  for (const sec of parsed.sections) {
    if (sec.isNonAuthoritativeZone) continue;
    const secCodeMatch = sec.title.match(/对应代码\s*`?([0-9a-f]{7,40})`?/i);
    if (secCodeMatch && !frozenCodeCommit) {
      frozenCodeCommit = secCodeMatch[1].toLowerCase();
    }

    for (const table of sec.tables) {
      if (!table.separatorValid || table.headers.length < 3) continue;
      const h0 = table.headers[0].trim();
      const h1c = table.headers[1].trim();
      const h2 = table.headers[2].trim();
      if (!/产物|Artifact/i.test(h0) || !/路径|Path/i.test(h1c) || !/SHA-?256/i.test(h2)) {
        continue;
      }

      for (let idx = 0; idx < table.rows.length; idx++) {
        const row = table.rows[idx];
        const label = (row.cells[0] ?? '').replace(/`/g, '').trim();
        const rawPath = (row.cells[1] ?? '').replace(/`/g, '').trim();
        const rawSha = (row.cells[2] ?? '').replace(/`/g, '').trim();
        const historicalRetained = /原包零改动保留|零改动保留|已归档\s*P1|旧包/.test(label);
        const { packageType, role } = classifyArtifactPackageType(label, rawPath);
        let normPath: string;
        try {
          normPath = normalizeRelativePath(rawPath);
        } catch {
          if (!historicalRetained) rejectedArtifactTypes.push(packageType);
          warnings.push(`交接产物表第 ${row.line} 行路径缺失或非法，已拒绝。`);
          continue;
        }
        const expectedSha256 = SHA256_HEX_RE.test(rawSha) ? rawSha.toLowerCase() : null;
        if (!expectedSha256) warnings.push(`交接产物表第 ${row.line} 行 SHA-256 缺失或非法。`);
        artifacts.push({
          id: `handoff-L${row.line}`,
          label,
          role,
          packageType,
          relativePath: normPath,
          expectedSha256,
          historicalRetained,
          notes: historicalRetained ? '交接表标注为历史保留原包（非当前候选主包）' : undefined,
        });
      }
    }
  }

  if (!artifacts.length && !warnings.length) return null;

  return {
    sourcePath,
    format: 'handoff_markdown_table',
    taskId,
    roundLabel: null,
    candidateLabel,
    revisionLabel,
    ruleVersion: null,
    baselineCommit: null,
    frozenCodeCommit,
    integrationCommit: null,
    handoffCommit: null,
    signoffOrArchiveCommit: null,
    buildInputs: null,
    artifacts,
    rejectedArtifactTypes,
    runs: [],
    ownerDecision: null,
    remoteReceipts: [],
    warnings,
  };
}

/**
 * Loads explicitly approved delivery manifest files from an authorized worktree (JSON v1 or Handoff Markdown).
 */
export function loadDeliverySourcesFromWorktree(
  rootPath: string,
  realRootPath: string,
  manifestPaths: string[],
): {
  sources: ParsedDeliverySource[];
  errors: { path: string; reason: string }[];
  fileDigests: Record<string, string | null>;
} {
  const sources: ParsedDeliverySource[] = [];
  const errors: { path: string; reason: string }[] = [];
  const fileDigests: Record<string, string | null> = {};

  for (const rel of manifestPaths) {
    let cleanRel: string;
    try {
      cleanRel = normalizeRelativePath(rel);
    } catch (err) {
      fileDigests[rel] = null;
      errors.push({ path: rel, reason: err instanceof Error ? err.message : '非法清单路径' });
      continue;
    }

    let buf: Buffer;
    try {
      buf = readBoundedFileInScope(rootPath, realRootPath, cleanRel, MAX_DELIVERY_MANIFEST_BYTES);
    } catch (err) {
      fileDigests[rel] = null;
      errors.push({
        path: cleanRel,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    fileDigests[rel] = sha256(buf);

    if (buf.includes(0)) {
      errors.push({ path: cleanRel, reason: '清单文件包含 NUL 字节，疑似损坏或半写' });
      continue;
    }

    const text = buf.toString('utf8');
    if (cleanRel.toLowerCase().endsWith('.json')) {
      const res = parseDeliveryManifestJson(cleanRel, text);
      if (res.ok) sources.push(res.parsed);
      else errors.push({ path: cleanRel, reason: res.error });
    } else if (cleanRel.toLowerCase().endsWith('.md')) {
      const parsed = parseHandoffArtifactTable(cleanRel, text);
      if (parsed) sources.push(parsed);
    } else {
      errors.push({ path: cleanRel, reason: '仅支持 .json（schemaVersion=1）或 .md 交接产物表' });
    }
  }

  return { sources, errors, fileDigests };
}

// A decision is a historical record. Only its applicability changes with time.
export function evaluateOwnerDecision(
  decision: DeliveryOwnerDecision | null | undefined, sampledAt: string,
): DeliveryStatusAxes['ownerDecision'] {
  if (!decision) return {
    status: 'undecided', epistemic: 'unknown',
    detail: '未见当前交付对象的明确负责人裁决，请核对本轮候选或清单。',
  };
  const { expiresAt, scopeNote, owner, decidedAt } = decision;
  let status: DeliveryStatusAxes['ownerDecision']['status'] = decision.status;
  if ((status === 'accepted' || status === 'accepted_limited') && expiresAt != null) {
    // Date.parse normalizes impossible dates such as February 30.
    const deadline = Date.parse(expiresAt);
    const day = String(expiresAt).slice(0, 10);
    const calendarDay = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(deadline) || !Number.isFinite(calendarDay.getTime()) ||
        calendarDay.toISOString().slice(0, 10) !== day) status = 'invalid_expiry';
    else if (deadline <= Date.parse(sampledAt)) status = 'expired';
  }
  return {
    status, epistemic: 'project_record',
    detail: [
      status === 'expired' ? '已到期，需重新确认' : status === 'invalid_expiry' ? '期限无效，需重新确认' : null,
      decision.status, `责任人 ${owner ?? '未署名'}`, decidedAt, scopeNote && `范围：${scopeNote}`,
      expiresAt && `有效期至 ${expiresAt}`,
    ].filter(Boolean).join(' · '),
  };
}

// Multiple copies may have different transport metadata. A changed verdict
// or set of loaded digests is different evidence even with the same stated hash.
export function runEvidenceKey(run: Pick<DeliveryRunInput, 'contentSha256' | 'verdict' | 'loadedArtifacts'>) {
  const hashes = [...new Set(run.loadedArtifacts.map((hash) => hash.toLowerCase()))].sort();
  return JSON.stringify([run.contentSha256.toLowerCase(), run.verdict, hashes]);
}

/**
 * Normalizes delivery runs according to `docs/review-contract.md`:
 * - Same identity and evidence => 1 unique run with all forwarders.
 * - Same (projectNs, sourceNs, runId, batchId) + different contentSha256 => QUARANTINES BOTH with conflictFlag=true!
 * - Different runId with identical output => separate unique runs!
 * - Missing runId or batchId => marked pending/missingIdentity, never guessed from path!
 */
export function aggregateDeliveryRuns(runs: DeliveryRunRecord[]): {
  uniqueRunCount: number;
  totalForwardCount: number;
  conflictCount: number;
  missingIdentityCount: number;
  unpermittedCrossTreeCount: number;
  normalized: DeliveryRunRecord[];
} {
  let missingIdentityCount = 0;
  let unpermittedCrossTreeCount = 0;
  const byIdentity = new Map<string, DeliveryRunRecord[]>();
  const normalized: DeliveryRunRecord[] = [];

  for (const r of runs) {
    if (!r.runId || !r.batchId) {
      missingIdentityCount += 1;
      normalized.push({
        ...r,
        conflictDetail: r.conflictDetail ?? '缺少来源运行 ID 或批次号（按契约待核，不按文件路径猜测执行次数）',
      });
      continue;
    }
    const key = `${r.projectNs}\0${r.sourceNs}\0${r.runId}\0${r.batchId}`;
    const list = byIdentity.get(key) ?? [];
    list.push(r);
    byIdentity.set(key, list);
  }

  let conflictCount = 0;
  let uniqueRunCount = 0;
  let totalForwardCount = 0;

  for (const group of byIdentity.values()) {
    const versions = new Map<string, DeliveryRunRecord>();
    for (const item of group) {
      const key = runEvidenceKey(item);
      const version = versions.get(key);
      if (version) {
        version.importCount += item.importCount;
        version.forwardedBy = [...new Set([...version.forwardedBy, ...item.forwardedBy])];
        // Conservatively reflect unpermitted cross-tree declarations so displayed status matches unpermittedCrossTreeCount.
        version.worktreeReusePermitted = version.worktreeReusePermitted && item.worktreeReusePermitted;
      } else {
        versions.set(key, { ...item });
      }
    }
    if (group.some(missingCrossTreePermission)) unpermittedCrossTreeCount += 1;
    if (versions.size > 1 || group.some((r) => r.conflictFlag)) {
      conflictCount += 1;
      for (const item of versions.values()) {
        normalized.push({
          ...item, conflictFlag: true,
          conflictDetail: `同身份运行 (${item.projectNs}/${item.sourceNs}/${item.runId}/${item.batchId}) 的内容摘要、运行结论或加载记录冲突，已隔离。`,
        });
      }
    } else {
      const [run] = versions.values();
      uniqueRunCount += 1;
      totalForwardCount += Math.max(run.forwardedBy.length, run.importCount);
      normalized.push(run);
    }
  }

  return {
    uniqueRunCount,
    totalForwardCount,
    conflictCount,
    missingIdentityCount,
    unpermittedCrossTreeCount,
    normalized,
  };
}

function runKey(r: DeliveryRunRecord) {
  return JSON.stringify([r.projectNs, r.sourceNs, r.runId, r.batchId, runEvidenceKey(r)]);
}

// Count one logical run while preserving the permission on each declaration.
// A manifest copy of a persisted run is not another database import.
export function collectDeliveryRuns(
  workspaceId: string, stored: DeliveryRunRecord[], sources: ParsedDeliverySource[], sampledAt: string,
) {
  const storedKeys = new Set(stored.map(runKey));
  const byManifest = new Map<ParsedDeliverySource, DeliveryRunRecord[]>();
  const byCandidate = new Map<string | null, DeliveryRunRecord[]>();
  const records = [...stored];
  for (const r of stored) {
    const group = byCandidate.get(r.candidateId) ?? [];
    group.push(r);
    byCandidate.set(r.candidateId, group);
  }
  let id = -1;
  for (const source of sources) {
    const entries = source.runs.map((run): DeliveryRunRecord => ({
      ...run, id: id--, workspaceId, candidateId: null, importCount: 1, conflictFlag: false,
      conflictDetail: null, createdAt: sampledAt, updatedAt: sampledAt,
    }));
    byManifest.set(source, entries);
    for (const entry of entries) {
      if (storedKeys.has(runKey(entry))) entry.importCount = 0;
      records.push(entry);
    }
  }
  const aggregatedRuns = aggregateDeliveryRuns(records);
  const eligibleKeys = new Set(aggregatedRuns.normalized
    .filter((r) => r.runId && r.batchId && !r.conflictFlag).map(runKey));
  const usable = (r: DeliveryRunRecord) => eligibleKeys.has(runKey(r)) && !missingCrossTreePermission(r);
  return { aggregatedRuns, byManifest, byCandidate, usable };
}

export function missingCrossTreePermission(run: DeliveryRunRecord): boolean {
  return (
    !run.worktreeReusePermitted &&
    /跨树|跨工作树|实施树|另树|cross-worktree|sibling\s+worktree|other\s+worktree/i.test(run.scopeNote)
  );
}

export type VerifyWorktreeTarget = {
  worktreeKey: string;
  alias: string;
  rootPath: string;
  realRootPath: string;
  allowDeliveryFiles: boolean;
  authorizationState: WorktreeSampleState['authorizationState'];
  headOid: string | null;
};

/**
 * Verifies delivery artifacts across explicitly authorized worktrees, strictly separating:
 * 1. Source declaration (expected path, SHA-256, packageType)
 * 2. Disk verification per authorized tree (matched / missing / hash_mismatch / unauthorized / unstable)
 * 3. Loaded runtime record (checked against recorded runs' `loadedArtifacts`)
 * 4. Review conclusion & unverified gaps (NEVER claims "全机唯一" when matched only in authorized trees!)
 */
export function verifyDeliveryArtifacts(input: {
  items: { artifact: DeliveryArtifactSpec; sourceOrigin: string; buildInputs: DeliveryBuildInputs | null }[];
  worktreeTargets: VerifyWorktreeTarget[];
  registryOnlyCount: number;
  allowDeliveryFilesGlobal: boolean;
  runs: DeliveryRunRecord[];
  commitAuthorIso: string | null;
}): DeliveryArtifactVerification[] {
  const { items, worktreeTargets, registryOnlyCount, allowDeliveryFilesGlobal, runs, commitAuthorIso } = input;
  const sampledAt = nowIso();

  // A run can identify the loaded binary even when it could not finish.
  const loaded = new Map<string, Set<DeliveryRunRecord['verdict']>>();
  for (const run of runs) {
    if (run.conflictFlag || missingCrossTreePermission(run)) continue;
    for (const hash of run.loadedArtifacts) {
      const key = hash.toLowerCase();
      const verdicts = loaded.get(key) ?? new Set<DeliveryRunRecord['verdict']>();
      verdicts.add(run.verdict);
      loaded.set(key, verdicts);
    }
  }

  return items.map(({ artifact, sourceOrigin, buildInputs }) => {
    const diskChecks: DeliveryArtifactDiskCheck[] = [];
    const matchedWorktreeKeys: string[] = [];
    const mismatchWorktreeAliases: string[] = [];
    const missingWorktreeAliases: string[] = [];
    const gaps: string[] = [];

    for (const wt of worktreeTargets) {
      if (!allowDeliveryFilesGlobal || !wt.allowDeliveryFiles) {
        diskChecks.push({
          worktreeKey: wt.worktreeKey,
          worktreeAlias: wt.alias,
          status: 'delivery_unpermitted',
          actualSha256: null,
          sizeBytes: null,
          mtimeIso: null,
          sampledAt,
          reason: '未开启该工作树的「指定交付文件核对」权限，未读取磁盘文件。',
        });
        continue;
      }

      if (wt.authorizationState !== 'authorized') {
        diskChecks.push({
          worktreeKey: wt.worktreeKey,
          worktreeAlias: wt.alias,
          status: 'unauthorized_worktree',
          actualSha256: null,
          sizeBytes: null,
          mtimeIso: null,
          sampledAt,
          reason: `工作树当前状态为 ${wt.authorizationState}，未读取磁盘文件。`,
        });
        continue;
      }

      const hashed = hashAuthorizedDeliveryFile(wt.rootPath, wt.realRootPath, artifact.relativePath);
      if (!hashed.ok) {
        if (hashed.status === 'missing_at_path') {
          missingWorktreeAliases.push(wt.alias);
        }
        diskChecks.push({
          worktreeKey: wt.worktreeKey,
          worktreeAlias: wt.alias,
          status: hashed.status,
          actualSha256: null,
          sizeBytes: null,
          mtimeIso: null,
          sampledAt,
          reason: hashed.reason,
        });
        continue;
      }

      if (artifact.expectedSha256) {
        if (hashed.sha256 === artifact.expectedSha256.toLowerCase()) {
          matchedWorktreeKeys.push(wt.worktreeKey);
          diskChecks.push({
            worktreeKey: wt.worktreeKey,
            worktreeAlias: wt.alias,
            status: 'matched',
            actualSha256: hashed.sha256,
            sizeBytes: hashed.sizeBytes,
            mtimeIso: hashed.mtimeIso,
            sampledAt,
            reason: '磁盘完整 SHA-256 与来源声明精确匹配。',
          });
        } else {
          mismatchWorktreeAliases.push(wt.alias);
          diskChecks.push({
            worktreeKey: wt.worktreeKey,
            worktreeAlias: wt.alias,
            status: 'hash_mismatch',
            actualSha256: hashed.sha256,
            sizeBytes: hashed.sizeBytes,
            mtimeIso: hashed.mtimeIso,
            sampledAt,
            reason: `同名异文：磁盘 SHA-256 (${hashed.sha256.slice(0, 12)}) ≠ 声明 (${artifact.expectedSha256.slice(0, 12)})。`,
          });
        }
      } else {
        // Manual file without expected SHA-256: report observed hash cleanly without claiming match to a manifest!
        diskChecks.push({
          worktreeKey: wt.worktreeKey,
          worktreeAlias: wt.alias,
          status: 'matched',
          actualSha256: hashed.sha256,
          sizeBytes: hashed.sizeBytes,
          mtimeIso: hashed.mtimeIso,
          sampledAt,
          reason: '已测得磁盘完整 SHA-256（未提供预期摘要，仅记录实测值，未与权威清单比对）。',
        });
        matchedWorktreeKeys.push(wt.worktreeKey);
        gaps.push('缺少预期 SHA-256 声明，当前仅测得本机磁盘摘要。');
      }
    }

    // Build timing & build record checks
    if (!buildInputs && !artifact.historicalRetained) {
      gaps.push('缺少实际构建输入记录（构建配置、依赖与构建标识），仅凭文件名/提交/状态无法证明构建输入。');
    } else if (buildInputs?.builtAt && commitAuthorIso) {
      const builtMs = Date.parse(buildInputs.builtAt);
      const commitMs = Date.parse(commitAuthorIso);
      if (Number.isFinite(builtMs) && Number.isFinite(commitMs) && builtMs < commitMs) {
        gaps.push(
          `构建时间早于目标提交（构建 ${buildInputs.builtAt} < 提交 ${commitAuthorIso}），须核对构建输入是否滞后于代码。`,
        );
      }
    }

    // Separate loaded record status from disk existence!
    let loadedRecordStatus: DeliveryArtifactVerification['loadedRecordStatus'] = 'unrecorded';
    let loadedRecordDetail = '未见包含该产物 SHA-256 的进程实际加载记录（磁盘存在不能证明测试进程实际加载了它）。';
    if (artifact.expectedSha256) {
      const exp = artifact.expectedSha256.toLowerCase();
      const verdicts = loaded.get(exp);
      if (verdicts) {
        const passed = verdicts.size === 1 && verdicts.has('pass');
        loadedRecordStatus = passed ? 'verified' : 'matched';
        loadedRecordDetail = `已记录加载摘要 ${exp.slice(0, 12)}…，运行结论 ${[...verdicts].join('、')}。`;
        if (verdicts.has('fail')) {
          loadedRecordDetail += '存在失败运行，须保留反证。';
          gaps.push('加载该产物的运行存在失败记录。');
        }
        if (!verdicts.has('pass') && !verdicts.has('fail')) gaps.push('已记录加载该产物，运行阻断或未验。');
      } else if (loaded.size > 0) {
        loadedRecordStatus = 'mismatch';
        loadedRecordDetail =
          '已有运行记录了实际加载产物摘要，但不包含此文件摘要（可能加载了不同版本的库或归档）。';
        if (!artifact.historicalRetained && artifact.packageType === 'test_build') {
          gaps.push('测试运行记录的加载产物摘要与该测试包文件不匹配。');
        }
      } else if (!artifact.historicalRetained) {
        gaps.push('缺少进程实际加载回执（磁盘文件匹配不等于运行进程实际加载了该文件）。');
      }
    }

    if (mismatchWorktreeAliases.length > 0) {
      gaps.push(`在 ${mismatchWorktreeAliases.join('、')} 发现同名异文（SHA-256 不匹配）。`);
    }

    const checkedCount = diskChecks.filter(
      (c) => c.status !== 'unauthorized_worktree' && c.status !== 'delivery_unpermitted',
    ).length;

    let reviewStatus: DeliveryArtifactVerification['reviewStatus'];
    if (mismatchWorktreeAliases.length > 0) {
      reviewStatus = 'mismatch';
    } else if (matchedWorktreeKeys.length > 0) {
      reviewStatus = artifact.expectedSha256 ? 'verified' : 'unverified_gap';
    } else if (checkedCount === 0) {
      reviewStatus = 'unverified_gap';
      gaps.push('尚未在任何已授权且开启交付文件权限的工作树中完成磁盘校验。');
    } else {
      reviewStatus = 'missing_in_authorized_trees';
      gaps.push(`在已授权核对的 ${checkedCount} 棵工作树中指定路径均未找到该文件。`);
    }

    const matchedAliases = diskChecks
      .filter((c) => c.status === 'matched')
      .map((c) => c.worktreeAlias);

    // CRITICAL RULE (Scenario B): NEVER claim "全机唯一" (machine-wide unique)!
    const scopeBoundary =
      registryOnlyCount > 0
        ? `（仅核对已授权且允许读交付文件的 ${checkedCount} 棵树，另有 ${registryOnlyCount} 棵未授权登记树及机内其他目录未扫描，不宣称全机唯一）`
        : `（仅核对已授权且允许读交付文件的 ${checkedCount} 棵树，未扫描机内其他目录，不宣称全机唯一）`;

    let coverageNote: string;
    if (matchedAliases.length > 0) {
      coverageNote =
        `已在 ${matchedAliases.join('、')} 核实匹配` +
        (missingWorktreeAliases.length > 0 ? `；${missingWorktreeAliases.join('、')} 指定路径缺失` : '') +
        scopeBoundary;
    } else if (mismatchWorktreeAliases.length > 0) {
      coverageNote = `在 ${mismatchWorktreeAliases.join('、')} 发现同名异文，未在已授权位置找到匹配件${scopeBoundary}`;
    } else {
      coverageNote = `已检查 ${checkedCount} 棵树，指定路径均缺失${scopeBoundary}`;
    }

    const pkgLabel =
      artifact.packageType === 'release'
        ? '正式包'
        : artifact.packageType === 'test_build'
          ? '测试包'
          : artifact.packageType === 'code_only'
            ? '纯代码/文档'
            : '其他产物';

    return {
      artifact,
      sourceOrigin,
      sourceClaimSummary: `${pkgLabel} · ${artifact.label} · 声明路径 ${artifact.relativePath}${
        artifact.expectedSha256 ? ` · 预期 SHA-256 ${artifact.expectedSha256.slice(0, 12)}…` : ' · 未提供预期 SHA-256'
      }`,
      diskChecks,
      matchedWorktreeKeys,
      coverageNote,
      loadedRecordStatus,
      loadedRecordDetail,
      reviewStatus,
      gaps,
    };
  });
}

/**
 * Reverse-looks up a user-selected file inside an authorized worktree by full SHA-256 against
 * all authorized manifests, handoff tables, candidates, runs, decisions, and remote receipts!
 */
export function reverseLookupDeliveryFile(input: {
  worktree: VerifyWorktreeTarget;
  relativePath: string;
  allowDeliveryFilesGlobal: boolean;
  sources: ParsedDeliverySource[];
  candidates: ProjectCandidateRecord[];
  runs: DeliveryRunRecord[];
  remoteReceipts: RemoteVerificationReceipt[];
}): ReverseFileLookupResult {
  const { worktree, relativePath, allowDeliveryFilesGlobal, sources, candidates, runs, remoteReceipts } = input;
  if (!allowDeliveryFilesGlobal || !worktree.allowDeliveryFiles) {
    return {
      worktreeKey: worktree.worktreeKey,
      worktreeAlias: worktree.alias,
      relativePath,
      readable: false,
      actualSha256: null,
      sizeBytes: null,
      reason: 'delivery_files_not_authorized',
      matches: [],
      samePathHashCollisions: [],
      unmatchedNote: '未授权读取该工作树的指定交付文件，拒绝访问磁盘。',
    };
  }
  if (worktree.authorizationState !== 'authorized') {
    return {
      worktreeKey: worktree.worktreeKey,
      worktreeAlias: worktree.alias,
      relativePath,
      readable: false,
      actualSha256: null,
      sizeBytes: null,
      reason: `worktree_${worktree.authorizationState}`,
      matches: [],
      samePathHashCollisions: [],
      unmatchedNote: `工作树当前不可读（${worktree.authorizationState}）。`,
    };
  }

  let cleanRel: string;
  try {
    cleanRel = normalizeRelativePath(relativePath);
  } catch (err) {
    return {
      worktreeKey: worktree.worktreeKey,
      worktreeAlias: worktree.alias,
      relativePath,
      readable: false,
      actualSha256: null,
      sizeBytes: null,
      reason: err instanceof Error ? err.message : 'invalid_path',
      matches: [],
      samePathHashCollisions: [],
      unmatchedNote: '非法相对路径。',
    };
  }

  const hashed = hashAuthorizedDeliveryFile(worktree.rootPath, worktree.realRootPath, cleanRel);
  if (!hashed.ok) {
    return {
      worktreeKey: worktree.worktreeKey,
      worktreeAlias: worktree.alias,
      relativePath: cleanRel,
      readable: false,
      actualSha256: null,
      sizeBytes: null,
      reason: hashed.reason,
      matches: [],
      samePathHashCollisions: [],
      unmatchedNote: hashed.reason,
    };
  }

  const actualSha = hashed.sha256;
  const matches: ReverseFileLookupResult['matches'] = [];
  const samePathHashCollisions: ReverseFileLookupResult['samePathHashCollisions'] = [];
  const citations = new Map<DeliveryArtifactSpec, string[]>();
  const repeated = new Set<DeliveryArtifactSpec>();

  const sampledAt = nowIso();
  const history = collectDeliveryRuns(runs[0]?.workspaceId ?? '', runs, sources, sampledAt);
  const matchedRuns = history.aggregatedRuns.normalized.filter((r) => r.loadedArtifacts.includes(actualSha));
  const checkCatalog = (
    sourceLabel: string,
    candLabel: string,
    artifacts: DeliveryArtifactSpec[],
    decisionText: string,
    codeCommit: string | null,
    sourceRuns: DeliveryRunRecord[],
  ) => {
    const usable = new Set(sourceRuns.filter(history.usable).map(runKey));
    const sourceUnpermitted = new Set(
      sourceRuns.filter((r) => !history.usable(r) && missingCrossTreePermission(r)).map(runKey),
    );
    const runsSummary = matchedRuns.length
      ? `命中 ${matchedRuns.length} 条历史运行（${matchedRuns.map((r) => {
          const rk = runKey(r);
          const scope = r.conflictFlag
            ? '内容冲突'
            : !r.runId || !r.batchId
              ? '标识待核'
              : usable.has(rk)
                ? '本来源'
                : sourceUnpermitted.has(rk)
                  ? '仅历史命中（本来源缺跨树许可，未用于本来源）'
                  : '仅历史命中，未用于本来源';
          return `${r.runId ?? '缺ID'}:${r.verdict} · ${scope}`;
        }).join('、')}）`
      : '无记录加载该摘要的历史运行';
    const matchedReceipts = codeCommit
      ? remoteReceipts.filter((rc) => rc.fullOid.startsWith(codeCommit))
      : [];
    const receiptSummary =
      matchedReceipts.length > 0
        ? `关联远端回执：${matchedReceipts.map((r) => `${r.targetRef}@${r.fullOid.slice(0, 7)}`).join('、')}`
        : '无对应远端核实回执（离线未核）';

    for (const art of artifacts) {
      if (repeated.has(art)) continue;
      const source = [sourceLabel, ...(citations.get(art) ?? [])].join('、');
      if (art.expectedSha256 && art.expectedSha256.toLowerCase() === actualSha) {
        matches.push({
          source,
          candidateLabel: candLabel,
          packageType: art.packageType,
          role: art.role,
          expectedPath: art.relativePath,
          pathMatches: art.relativePath.toLowerCase() === cleanRel.toLowerCase(),
          runsSummary,
          decisionSummary: decisionText,
          receiptSummary,
        });
      } else if (
        art.relativePath.toLowerCase() === cleanRel.toLowerCase() &&
        art.expectedSha256 &&
        art.expectedSha256.toLowerCase() !== actualSha
      ) {
        samePathHashCollisions.push({
          source,
          candidateLabel: candLabel,
          expectedSha256: art.expectedSha256.toLowerCase(),
          actualSha256: actualSha,
        });
      }
    }
  };

  // A handoff table may repeat the JSON manifest. Keep both citations on one
  // result only when the declaration identifies exactly one matching build.
  const manifests = sources.filter((src) => src.format === 'json_manifest_v1');
  for (const table of sources) {
    if (table.format !== 'handoff_markdown_table' || !table.frozenCodeCommit || !table.candidateLabel) continue;
    const code = table.frozenCodeCommit;
    const sameCandidate = manifests.filter((src) => src.taskId === table.taskId &&
      src.candidateLabel === table.candidateLabel && src.revisionLabel === table.revisionLabel &&
      src.frozenCodeCommit?.startsWith(code));
    for (const row of table.artifacts) {
      if (row.historicalRetained || !row.expectedSha256) continue;
      const entries = sameCandidate.flatMap((src) => src.artifacts.filter((art) =>
        !art.historicalRetained && art.relativePath === row.relativePath && art.role === row.role &&
        art.packageType === row.packageType && art.expectedSha256 === row.expectedSha256));
      if (entries.length !== 1) continue;
      repeated.add(row);
      citations.set(entries[0], [...(citations.get(entries[0]) ?? []), table.sourcePath]);
    }
  }
  for (const src of sources) {
    const candLbl = [src.taskId, src.candidateLabel, src.revisionLabel].filter(Boolean).join(' ') || src.sourcePath;
    const decTxt = evaluateOwnerDecision(src.ownerDecision, sampledAt).detail;
    checkCatalog(src.sourcePath, candLbl, src.artifacts, decTxt, src.frozenCodeCommit,
      history.byManifest.get(src) ?? []);
  }

  for (const cand of candidates) {
    const candLbl = `${cand.candidateLabel}${cand.revisionLabel ? ' ' + cand.revisionLabel : ''} (${cand.roundLabel})`;
    const decTxt = evaluateOwnerDecision(cand.ownerDecision, sampledAt).detail;
    checkCatalog(`frozen:${cand.candidateId}`, candLbl, cand.artifacts, decTxt, cand.frozenCodeCommit,
      history.byCandidate.get(cand.candidateId) ?? []);
  }

  return {
    worktreeKey: worktree.worktreeKey,
    worktreeAlias: worktree.alias,
    relativePath: cleanRel,
    readable: true,
    actualSha256: actualSha,
    sizeBytes: hashed.sizeBytes,
    reason: null,
    matches,
    samePathHashCollisions,
    unmatchedNote:
      matches.length === 0
        ? samePathHashCollisions.length > 0
          ? '该路径在已授权清单中有登记，但磁盘完整 SHA-256 不一致（同名异文，不可冒充原包）。'
          : '在全部已授权清单与冻结候选中未命中该完整 SHA-256（可能是未登记构建、新修订或未授权清单）。'
        : null,
  };
}

/**
 * Evaluates remote verification status strictly offline using user-provided receipts.
 * Local tracking refs (e.g. origin/main) NEVER count as remote verification!
 */
export function evaluateRemoteVerification(
  receipts: RemoteVerificationReceipt[],
  targetRef: string,
  targetOid: string | null,
  localTrackingRef: { refName: string; oid: string } | null,
  expectedRemoteName?: string,
): {
  status: 'verified_by_receipt' | 'receipt_stale' | 'not_checked_offline';
  detail: string;
  receiptId: string | null;
} {
  const normalizedTarget = targetRef.startsWith('refs/') ? targetRef : `refs/heads/${targetRef}`;
  const derivedRemote =
    expectedRemoteName?.trim() ||
    (localTrackingRef?.refName?.includes('/') ? localTrackingRef.refName.split('/')[0] : '') ||
    'origin';
  const expectedRemoteLower = derivedRemote.toLowerCase();

  const parseReceiptTime = (iso: string): number => {
    if (!iso) return Number.NEGATIVE_INFINITY;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  const compareReceiptsDesc = (a: RemoteVerificationReceipt, b: RemoteVerificationReceipt): number => {
    const ta = parseReceiptTime(a.verifiedAt);
    const tb = parseReceiptTime(b.verifiedAt);
    if (ta !== tb) return tb - ta;
    return (b.verifiedAt || '').localeCompare(a.verifiedAt || '');
  };

  const refReceipts = receipts.filter((r) => {
    const rr = r.targetRef.startsWith('refs/') ? r.targetRef : `refs/heads/${r.targetRef}`;
    return rr === normalizedTarget;
  });
  const matchingRefReceipts = refReceipts
    .filter((r) => (r.remoteName?.trim() || 'origin').toLowerCase() === expectedRemoteLower)
    .sort(compareReceiptsDesc);

  if (matchingRefReceipts.length === 0) {
    const otherRemotes = [...new Set(refReceipts.map((r) => r.remoteName?.trim() || 'unknown'))];
    const otherNote =
      otherRemotes.length > 0
        ? `（仅有其他远端 ${otherRemotes.join('/')} 的回执，未匹配预期远端 ${derivedRemote}）`
        : '';
    const localNote = localTrackingRef
      ? `（本机跟踪引用 ${localTrackingRef.refName}@${localTrackingRef.oid.slice(0, 7)} 仅为本地缓存观察，不等同于远端核实）`
      : '（离线默认关闭联网，无远端核实回执）';
    return {
      status: 'not_checked_offline',
      detail: `远端未核${otherNote}${localNote}。`,
      receiptId: null,
    };
  }

  const latest = matchingRefReceipts[0];
  if (targetOid && latest.fullOid.toLowerCase() === targetOid.toLowerCase()) {
    return {
      status: 'verified_by_receipt',
      detail: `已有远端核实回执：${latest.remoteName} ${latest.targetRef} @ ${latest.fullOid.slice(0, 12)}（来源：${latest.source}，时点：${latest.verifiedAt || '未记时点'}）。`,
      receiptId: latest.id,
    };
  }

  return {
    status: 'receipt_stale',
    detail: `已有远端回执已过期或目标已变：回执记录 ${latest.targetRef} @ ${latest.fullOid.slice(0, 12)}（${latest.verifiedAt || '未记时点'}），当前目标为 ${targetOid ? targetOid.slice(0, 12) : '未知'}。`,
    receiptId: latest.id,
  };
}
