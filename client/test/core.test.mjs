import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  canonicalJson,
  decode,
  diffSnapshots,
  evaluate,
  merge,
} from '../dist/core/domain.js';
import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';
import { validateProjectAllowedPaths } from '../dist/core/project-scope.js';
import {
  buildSafeGitEnv,
  inspectGitWorktree,
  inspectRepoGitConfigSafety,
  readAuthorizedEvidencePreview,
  readBoundedFileInScope,
  readScopeDoubleCheck,
  resolveGitAdminDirsPureNode,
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

test('C5 · 安全回归：Git 配置 4 类 RCE 绕过拦截、宿主 GIT_* 剥离、点分 diff 与规范化 JSON', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'tracedesk-git-sec-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const makeGitRepo = (name, configSnippet, attrFilter) => {
    const dir = join(base, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'sec@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Sec Test'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');
    if (attrFilter) {
      writeFileSync(join(dir, '.gitattributes'), `*.txt filter=${attrFilter}\n`, 'utf8');
    }
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    // Touch mtime so `git status` MUST run clean filter if not neutralized!
    const now = new Date(Date.now() + 5000);
    utimesSync(join(dir, 'a.txt'), now, now);
    const cfgPath = join(dir, '.git', 'config');
    writeFileSync(cfgPath, readFileSync(cfgPath, 'utf8') + '\n' + configSnippet + '\n', 'utf8');
    return dir;
  };

  const markerFor = (tag) => join(base, `rce-${tag}.marker`).replace(/\\/g, '/');
  const touchCmd = (marker) => `node -e "require('fs').writeFileSync('${marker}','PWN')"`;

  // 1. `=` inside filter subsection name (`[filter "x=y"]`) -> fail-closed rejected, ZERO RCE!
  const m1 = markerFor('eq');
  const d1 = makeGitRepo('eq', `[filter "x=y"]\n\tclean = ${touchCmd(m1)}\n`, 'x=y');
  const s1 = inspectRepoGitConfigSafety(join(d1, '.git'), join(d1, '.git'));
  assert.equal(s1.safe, false);
  assert.equal(s1.reason, 'git_config_unsafe_filter_subsection');
  const wt1 = inspectGitWorktree(d1);
  assert.equal(wt1.error, 'git_config_unsafe_filter_subsection');
  assert.equal(existsSync(m1), false, 'RCE MUST NOT execute for [filter "x=y"]');

  // 2. Same-line second section header (`[core] [filter "same"]`) -> neutralized, ZERO RCE!
  const m2 = markerFor('sameline');
  const d2 = makeGitRepo('sameline', `[core] [filter "same"]\n\tclean = ${touchCmd(m2)}\n`, 'same');
  const s2 = inspectRepoGitConfigSafety(join(d2, '.git'), join(d2, '.git'));
  assert.equal(s2.safe, true);
  assert.ok(s2.overrideConfigPairs.some(([k, v]) => k === 'filter.same.clean' && v === ''));
  const wt2 = inspectGitWorktree(d2);
  assert.equal(wt2.error, null);
  assert.equal(existsSync(m2), false, 'RCE MUST NOT execute for same-line [filter "same"]');

  // 3. Two filters on one line -> BOTH neutralized, ZERO RCE!
  const m3 = markerFor('twofilters');
  const d3 = makeGitRepo(
    'twofilters',
    `[filter "f1"] [filter "f2"]\n\tclean = ${touchCmd(m3)}\n`,
    'f2',
  );
  const wt3 = inspectGitWorktree(d3);
  assert.equal(wt3.error, null);
  assert.equal(existsSync(m3), false, 'RCE MUST NOT execute for two filters on one line');

  // 4. Same-line `[core] [include]` -> fail-closed rejected, ZERO RCE!
  const m4 = markerFor('include');
  const d4 = makeGitRepo('include', `[core] [include]\n\tpath = extra.cfg\n`, 'incf');
  writeFileSync(join(d4, '.git', 'extra.cfg'), `[filter "incf"]\n\tclean = ${touchCmd(m4)}\n`, 'utf8');
  const s4 = inspectRepoGitConfigSafety(join(d4, '.git'), join(d4, '.git'));
  assert.equal(s4.safe, false);
  assert.equal(s4.reason, 'git_config_include_rejected');
  const wt4 = inspectGitWorktree(d4);
  assert.equal(wt4.error, 'git_config_include_rejected');
  assert.equal(existsSync(m4), false, 'RCE MUST NOT execute for same-line [include]');

  // 5. Legacy dot subsection `[diff.evil]` -> neutralized!
  const d5 = makeGitRepo('dotdiff', `[diff.evil]\n\ttextconv = echo HI\n\tcommand = echo HI\n`, null);
  const s5 = inspectRepoGitConfigSafety(join(d5, '.git'), join(d5, '.git'));
  assert.equal(s5.safe, true);
  assert.ok(s5.overrideConfigPairs.some(([k, v]) => k === 'diff.evil.textconv' && v === ''));
  assert.ok(s5.overrideConfigPairs.some(([k, v]) => k === 'diff.evil.command' && v === ''));

  // 6. Legitimate `[filter "lfs"]` -> allowed safely and neutralized via GIT_CONFIG_COUNT!
  const m6 = markerFor('lfs');
  const d6 = makeGitRepo('lfs', `[filter "lfs"]\n\tclean = ${touchCmd(m6)}\n\trequired = true\n`, 'lfs');
  const wt6 = inspectGitWorktree(d6);
  assert.equal(wt6.isGitRepo, true);
  assert.equal(wt6.error, null);
  assert.equal(existsSync(m6), false, 'LFS clean command must stay neutralized');

  // 7. buildSafeGitEnv strips polluted host GIT_* variables!
  const prevGitDir = process.env.GIT_DIR;
  const prevGitCount = process.env.GIT_CONFIG_COUNT;
  const prevGitSsh = process.env.GIT_SSH_COMMAND;
  try {
    process.env.GIT_DIR = 'C:\\evil\\gitdir';
    process.env.GIT_CONFIG_COUNT = '99';
    process.env.GIT_SSH_COMMAND = 'evil-ssh';
    const safeEnv = buildSafeGitEnv([['filter.lfs.clean', '']]);
    assert.equal(safeEnv.GIT_DIR, undefined);
    assert.equal(safeEnv.GIT_SSH_COMMAND, undefined);
    assert.equal(safeEnv.GIT_CONFIG_COUNT, '1');
    assert.equal(safeEnv.GIT_CONFIG_KEY_0, 'filter.lfs.clean');
    assert.equal(safeEnv.GIT_CONFIG_VALUE_0, '');
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
    if (prevGitCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevGitCount;
    if (prevGitSsh === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = prevGitSsh;
  }

  // 8. Canonical JSON collapses key-order-only differences in `merge`!
  const rA = sampleRun('r-keyorder', 17);
  const rB = {
    complete: rA.complete,
    step: rA.step,
    kind: rA.kind,
    issued: rA.issued,
    command: rA.command,
    clock: rA.clock,
    input: rA.input,
    rule: rA.rule,
    loaded: rA.loaded,
    id: rA.id,
  };
  assert.equal(canonicalJson(rA), canonicalJson(rB));
  assert.equal(merge([rA], [rB]).length, 1);

  // 9. Windows case-insensitive dedup in validateProjectAllowedPaths
  if (process.platform === 'win32') {
    assert.deepEqual(validateProjectAllowedPaths(['docs/A.md', 'docs/a.md']), ['docs/A.md']);
  }

  // 10. Pure-Node .git resolution rejects intermediate NTFS junctions, directory commondir, and fake .git/HEAD!
  const pureBase = mkdtempSync(join(tmpdir(), 'td-pure-gitdir-'));
  t.after(() => rmSync(pureBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const realRepo = join(pureBase, 'real-repo');
  mkdirSync(realRepo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo, windowsHide: true });

  // 10a. Fake directory containing only .git/HEAD without objects/ is NOT a Git repo
  const fakeDir = join(pureBase, 'fake-git');
  mkdirSync(join(fakeDir, '.git'), { recursive: true });
  writeFileSync(join(fakeDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const fakeRes = resolveGitAdminDirsPureNode(fakeDir);
  assert.equal(fakeRes.ok, false);
  assert.equal(fakeRes.isGitRepo, false);

  // 10b. Directory `commondir` inside .git returns git_admin_dir_unreadable (never silently downgraded)
  const badCommonDir = join(pureBase, 'bad-commondir');
  mkdirSync(join(badCommonDir, '.git', 'objects'), { recursive: true });
  writeFileSync(join(badCommonDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(badCommonDir, '.git', 'commondir'), { recursive: true });
  const badCmRes = resolveGitAdminDirsPureNode(badCommonDir);
  assert.equal(badCmRes.ok, false);
  assert.equal(badCmRes.error, 'git_admin_dir_unreadable');

  // 10c. Intermediate symlink/junction in `.git` gitdir path MUST be rejected!
  const juncHolder = join(pureBase, 'junc-holder');
  mkdirSync(juncHolder, { recursive: true });
  const juncTarget = join(juncHolder, 'juncMain');
  symlinkSync(realRepo, juncTarget, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(juncHolder, '.git'), 'gitdir: ./juncMain/.git\n');
  const juncRes = resolveGitAdminDirsPureNode(juncHolder);
  assert.equal(juncRes.ok, false);
  assert.equal(juncRes.error, 'git_admin_dir_symlink_rejected');
});
