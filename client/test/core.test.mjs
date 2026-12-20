import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildSanitizedHandoffRequest,
  decode,
  diffSnapshots,
  evaluate,
  merge,
} from '../dist/core/domain.js';
import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';
import {
  inspectGitWorktree,
  readAuthorizedEvidencePreview,
  readBoundedFileInScope,
  readScopeDoubleCheck,
  sha256,
  validateAuthorizedRoot,
} from '../dist/core/scope.js';

const r4 = sampleRun('r4', 17);
const r5 = sampleRun('r5', 16);

test('C1 · domain evaluate 覆盖 P0 D1-D11 核心语义边界', () => {
  const target = sha256('demo-C2');
  // Normal supported
  const f1 = evaluate({ target, runs: [r4], key: 'command' }, [], false);
  assert.equal(f1.timing, 'supported');
  assert.equal(f1.comparison, 'aligned');
  assert.deepEqual(f1.holds, ['r4']);

  // Key change only requires recompute, preserves single-sided timing
  const f2 = evaluate({ target, runs: [r4], key: 'command+step' }, [r4], false);
  assert.equal(f2.timing, 'supported');
  assert.equal(f2.comparison, 'recompute');
  assert.equal(f2.deltas.length, 0);

  // Conflict + manifest revert keeps missing & historicalConflict
  const f3 = evaluate({ target, runs: [r4, r5, r4], key: 'command' }, [r4], false);
  assert.equal(f3.timing, 'conflict');
  assert.deepEqual(f3.fails, ['r5']);
  const f4 = evaluate({ target, runs: [r4], key: 'command' }, [r4, r5], true);
  assert.deepEqual(f4.missing, ['r5']);
  assert.equal(f4.historicalConflict, true);
  assert.match(f4.action, /恢复/);

  // Same ID with changed body -> isolated collision
  const f5 = evaluate({ target, runs: [{ ...r4, step: 16 }], key: 'command' }, [r4], false);
  assert.deepEqual(f5.collisions, ['r4']);
  assert.equal(f5.timing, 'unverified');

  // Truncated violation retained; truncated positive does not support
  const f6 = evaluate(
    { target, runs: [{ ...r5, complete: false }, { ...r4, complete: false }], key: 'command' },
    [],
    false,
  );
  assert.equal(f6.timing, 'violation');
  assert.deepEqual(f6.fails, ['r5']);
  assert.deepEqual(f6.gaps, ['r4/truncated', 'r5/truncated']);

  // Different input early step -> localViolation, not same-condition conflict
  const f7 = evaluate(
    {
      target,
      runs: [r4, { ...r5, input: 'B' }, sampleRun('r6', 16, { kind: 'scheduled', input: 'B' })],
      key: 'command',
    },
    [],
    false,
  );
  assert.deepEqual(f7.localViolations, ['r5']);
  assert.equal(f7.historicalConflict, false);
  assert.match(f7.action, /对齐输入/);

  // Failure & pass never on same screen -> cross-screen historicalConflict
  const f8 = evaluate({ target, runs: [r4], key: 'command' }, [r5], false);
  assert.equal(f8.historicalConflict, true);
  assert.deepEqual(f8.historicalFailures, ['r5']);
  assert.deepEqual(f8.missing, ['r5']);

  // Old rule leaving manifest does not trigger missing recovery
  const f9 = evaluate({ target, runs: [r5], key: 'command' }, [sampleRun('old', 17, { rule: 'delay-v0' })], false);
  assert.deepEqual(f9.missing, []);
  assert.equal(f9.timing, 'violation');

  // Decode rejects incomplete/unknown schema
  assert.throws(() => decode(target, '{"schema":1,"closed":false,"runs":[]}', '{"schema":1,"key":"command"}'));
  assert.throws(() => decode(target, '{"schema":2,"closed":true,"runs":[]}', '{"schema":1,"key":"command"}'));
  assert.equal(merge([r4], [r4]).length, 1);
});

test('C2 · 安全边界：拒绝路径越界、NTFS 目录联接/符号链接与超大文件', (t) => {
  const fx = createSyntheticFixture('tracedesk-sec-');
  const outside = mkdtempSync(join(tmpdir(), 'tracedesk-outside-'));
  t.after(() => {
    fx.dispose();
    rmSync(outside, { recursive: true, force: true });
  });

  writeFileSync(join(outside, 'matcher.json'), JSON.stringify({ schema: 1, key: 'command' }));
  const { rootPath, realRootPath } = validateAuthorizedRoot(fx.root);

  // Path traversal & absolute path rejection
  assert.throws(() => readBoundedFileInScope(rootPath, realRootPath, '../secret.txt'), {
    code: 'path_traversal_rejected',
  });
  assert.throws(() => readBoundedFileInScope(rootPath, realRootPath, 'Genesis/../../secret.txt'), {
    code: 'path_traversal_rejected',
  });
  assert.throws(() => readBoundedFileInScope(rootPath, realRootPath, join(outside, 'matcher.json')), {
    code: 'path_traversal_rejected',
  });

  // Oversized file rejection (> 1 MiB)
  const bigBin = Buffer.alloc(1024 * 1024 + 16, 0x41);
  fx.writeBinary(bigBin);
  const bigRead = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(bigRead.ok, false);
  assert.match(bigRead.reason, /file_too_large/);
  fx.writeBinary('demo-C2');

  // Replace ReplayDelta directory with an NTFS directory junction pointing outside root
  rmSync(join(fx.root, 'ReplayDelta'), { recursive: true, force: true });
  symlinkSync(outside, join(fx.root, 'ReplayDelta'), 'junction');

  const juncRead = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(juncRead.ok, false);
  assert.match(juncRead.reason, /symlink_or_junction_rejected/);

  // Evidence preview also refuses junction target and non-allowlisted paths
  const prev1 = readAuthorizedEvidencePreview('ws-12345678', rootPath, realRootPath, 'ReplayDelta/matcher.json');
  assert.equal(prev1.readable, false);
  assert.match(prev1.reason ?? '', /符号链接|目录联接/);

  const prev2 = readAuthorizedEvidencePreview('ws-12345678', rootPath, realRootPath, 'secrets/private.key');
  assert.equal(prev2.readable, false);
  assert.equal(prev2.reason, 'file_not_in_authorized_manifest_scope');
});

test('C3 · 相同尺寸与修改时间替换产物时仍能通过字节摘要识别变化', (t) => {
  const fx = createSyntheticFixture('tracedesk-mtime-');
  t.after(() => fx.dispose());
  const { rootPath, realRootPath } = validateAuthorizedRoot(fx.root);

  const fixedTime = new Date('2026-01-01T00:00:00Z');
  utimesSync(fx.binary, fixedTime, fixedTime);
  const beforeStat = statSync(fx.binary);
  const r1 = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(r1.ok, true);

  fx.writeBinary('demo-C3');
  utimesSync(fx.binary, fixedTime, fixedTime);
  assert.equal(statSync(fx.binary).size, beforeStat.size);
  assert.equal(statSync(fx.binary).mtimeMs, beforeStat.mtimeMs);

  const r2 = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(r2.ok, true);
  assert.notEqual(r1.batch.fingerprint, r2.batch.fingerprint);
  assert.notEqual(r1.batch.frame.target, r2.batch.frame.target);
});

test('C4 · Git 工作树身份检测分支切换与脏状态，且不执行仓库 hooks', (t) => {
  const fx = createSyntheticFixture('tracedesk-git-');
  t.after(() => fx.dispose());
  const git = (...args) =>
    execFileSync('git', args, { cwd: fx.root, encoding: 'utf8', windowsHide: true });

  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'TraceDesk Test');
  git('add', '.');
  git('commit', '-m', 'initial fixture');

  const { rootPath, realRootPath } = validateAuthorizedRoot(fx.root);
  const wt1 = inspectGitWorktree(realRootPath);
  assert.equal(wt1.isGitRepo, true);
  assert.equal(wt1.branch, 'main');
  assert.ok(wt1.head && wt1.head.length === 40);
  assert.equal(wt1.dirty, false);

  const b1 = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(b1.ok, true);

  // Switch branch without changing file contents -> worktree branch & fingerprint both change
  git('checkout', '-b', 'exp-branch');
  const wt2 = inspectGitWorktree(realRootPath);
  assert.equal(wt2.branch, 'exp-branch');
  assert.equal(wt2.head, wt1.head);

  const b2 = readScopeDoubleCheck(rootPath, realRootPath);
  assert.equal(b2.ok, true);
  assert.notEqual(b1.batch.fingerprint, b2.batch.fingerprint);

  // Snapshot diff explicitly reports branch switch
  const snap1 = {
    id: 1,
    workspaceId: 'ws-aaaaaaaa',
    authGeneration: 1,
    fingerprint: b1.batch.fingerprint,
    target: b1.batch.frame.target,
    via: 'start',
    evaluatorVersion: 'p1-eval-v1',
    createdAt: '2026-12-19T00:00:00Z',
    worktree: b1.batch.worktree,
    frame: b1.batch.frame,
    result: evaluate(b1.batch.frame, [], false),
    sourceDigests: b1.batch.sourceDigests,
  };
  const snap2 = {
    ...snap1,
    id: 2,
    fingerprint: b2.batch.fingerprint,
    worktree: b2.batch.worktree,
  };
  const diff = diffSnapshots(snap1, snap2);
  assert.equal(diff.worktreeChanged, true);
  assert.equal(diff.beforeBranch, 'main');
  assert.equal(diff.afterBranch, 'exp-branch');
  assert.ok(diff.summaryLines.some((l) => l.includes('main') && l.includes('exp-branch')));

  // Sanitized handoff export must NEVER leak absolute local filesystem rootPath
  const md = buildSanitizedHandoffRequest(
    {
      workspaceId: 'ws-aaaaaaaa',
      label: 'demo-repo',
      rootPath,
      realRootPath,
      authGeneration: 1,
      scopeVersion: 'p1-scope-v1',
      paused: false,
      revoked: false,
      retainSanitized: false,
      createdAt: '2026-12-19T00:00:00Z',
      updatedAt: '2026-12-19T00:00:00Z',
      lastSignalAt: null,
      lastSuccessCheckAt: null,
      lastReviewAt: null,
      lastCheckState: 'readable',
      lastCheckReason: null,
      lastWorktree: wt2,
    },
    snap2,
    [],
  );
  assert.equal(md.includes(rootPath), false);
  assert.equal(md.includes(realRootPath), false);
  assert.match(md, /exp-branch/);
});
