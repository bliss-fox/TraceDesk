import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  createScenarioBFixture,
  gitRun,
  sha256Hex,
  writeFiles,
} from './p2b-expectations.mjs';
import { PROJECT_EVALUATOR_VERSION } from '../dist/core/types.js';
import { buildSyntheticReplayDeltaFiles } from './p2-expectations.mjs';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const packagedExe =
  process.env.TRACEDESK_P2B_TEST_EXE ||
  join(clientDir, 'out', 'p2.1-b-c1-test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionExe =
  process.env.TRACEDESK_P2B_PROD_EXE ||
  join(clientDir, 'out', 'p2.1-b-c1-release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionAsar =
  process.env.TRACEDESK_P2B_PROD_ASAR ||
  join(clientDir, 'out', 'p2.1-b-c1-release', 'TraceDesk-win32-x64', 'resources', 'app.asar');

async function waitUntil(pred, timeoutMs = 10_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitUntil_timeout');
}

class PackagedP2BHarness {
  constructor(dataDir, extraArgs = [], exePath = packagedExe) {
    this.dataDir = dataDir;
    this.extraArgs = extraArgs;
    this.exePath = exePath;
    this.pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\tracedesk-p2b-${randomUUID()}`
        : join(tmpdir(), `tracedesk-p2b-${randomUUID()}.sock`);
    this.pending = new Map();
    this.events = [];
    this.socket = null;
    this.server = null;
    this.proc = null;
  }

  async start() {
    this.server = createServer((socket) => {
      this.socket = socket;
      const rl = createInterface({ input: socket, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.event) {
          this.events.push(msg);
          return;
        }
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || 'rpc_error'));
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.pipePath, resolve);
    });

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    this.proc = spawn(
      this.exePath,
      [
        '--data-dir',
        this.dataDir,
        '--test-pipe',
        this.pipePath,
        '--start-hidden',
        '--debounce-ms',
        '100',
        ...this.extraArgs,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    await waitUntil(() => this.events.some((e) => e.event === 'ready'), 15_000);
    return this.events.find((e) => e.event === 'ready').payload;
  }

  call(cmd, params = {}) {
    if (!this.socket) throw new Error('test_pipe_not_connected');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ id, cmd, params }) + '\n');
    });
  }

  async quitAndWait() {
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.call('quit');
      } catch {
        // ignore
      }
    }
    if (this.proc && this.proc.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 8000);
        this.proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}

test('P2BPKG-04 · 建议不代签，清单退回立即更新，跨任务不能沿用旧包', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'td-p2bpkg-04-'));
  const rootPath = join(tmp, 'sample');
  const dataDir = join(tmp, 'data');
  let app = new PackagedP2BHarness(dataDir);
  t.after(async () => {
    await app.quitAndWait();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });
  writeFiles(rootPath, { ...buildSyntheticReplayDeltaFiles(), 'pkg.bin': 'sample' });
  await app.start();
  const preview = await app.call('previewProjectScope', { rootPath });
  const auth = await app.call('authorizeProjectWorkspace', {
    rootPath, label: 'Decision', sourceClass: 'synthetic_sample', profile: 'replaydelta',
    allowedPaths: preview.proposedAllowedPaths, permissions: { allowGit: false, allowRetainHistory: true },
  });
  const workspaceId = auth.workspace.workspaceId;
  const check = () => app.call('reconcileWorktrees', { workspaceId });
  const expectDecision = async (status) => {
    const snap = await check();
    assert.equal(snap.overview.statusAxes.ownerDecision.status, status);
    await waitUntil(async () => (await app.call('inspectRenderer')).bodyTextSample.includes(`负责人：${status}`));
    return snap;
  };
  await expectDecision('undecided');
  const setDecision = (status) => writeFiles(rootPath, { 'manifest.json': JSON.stringify({
    kind: 'tracedesk-delivery-manifest', schemaVersion: 1, taskId: 'B', round: 'R1',
    candidate: 'C-B', revision: 'rev1', ownerDecision: { status, owner: 'sample' },
    artifacts: [{ packageType: 'test_build', relativePath: 'pkg.bin', expectedSha256: sha256Hex('sample') }],
  }) });
  setDecision('accepted');
  await app.call('saveWorktreeConfig', {
    workspaceId, allowDeliveryFiles: true, deliveryManifestPaths: ['manifest.json'],
  });
  const accepted = await expectDecision('accepted');
  setDecision('rejected');
  const rejected = await expectDecision('rejected');
  assert.notEqual(rejected.id, accepted.id);
  await app.quitAndWait();
  app = new PackagedP2BHarness(dataDir);
  await app.start();
  assert.equal((await expectDecision('rejected')).id, rejected.id);
  const snaps = await app.call('listWorktreeSnapshots', { workspaceId });
  assert.equal(snaps.find((s) => s.id === accepted.id).overview.statusAxes.ownerDecision.status, 'accepted');

  await app.call('createTask', {
    workspaceId, projectTaskKey: 'A', title: 'A', deliveryGoal: 'A only',
    roundLabel: 'R2', formalWriterWorktreeKey: 'primary',
  });
  const { overview } = await expectDecision('undecided');
  assert.equal(overview.handoffLocator.taskKey, 'A');
  assert.equal(overview.handoffLocator.candidateLabel, null);
  assert.equal(overview.handoffLocator.packageType, 'none');
  assert.deepEqual(overview.handoffLocator.verifiedDigests, []);
});

test('P2BPKG-05 · 固定交付目标，切换查看树与正式依据，反查和窗口结论一致', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'td-p2bpkg-05-'));
  const primary = join(tmp, 'primary');
  const impl = join(tmp, 'impl');
  let app = new PackagedP2BHarness(join(tmp, 'data'));
  t.after(async () => {
    await app.quitAndWait();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });
  writeFiles(primary, { 'STATUS.md': '# sample' });
  gitRun(primary, 'init', '-b', 'main');
  gitRun(primary, 'add', 'STATUS.md');
  gitRun(primary, 'commit', '-qm', 'base');
  gitRun(primary, 'worktree', 'add', '-b', 'impl', impl, 'HEAD');
  writeFiles(impl, { 'pkg.bin': 'sample' });
  gitRun(impl, 'add', 'pkg.bin');
  gitRun(impl, 'commit', '-qm', 'candidate');
  const oid = gitRun(impl, 'rev-parse', 'HEAD');
  const digest = sha256Hex('sample');
  const path = 'manifest.json';
  writeFiles(impl, { [path]: JSON.stringify({
    kind: 'tracedesk-delivery-manifest', schemaVersion: 1, taskId: 'B', round: 'R1',
    candidate: 'C-B', revision: 'rev1', frozenCodeCommit: oid,
    ownerDecision: { status: 'accepted_limited', expiresAt: '2020-01-01T12:00:00Z' },
    artifacts: [{ packageType: 'test_build', relativePath: 'pkg.bin', expectedSha256: digest }],
    runs: [{ runId: 'r1', batchId: 'b1', loadedArtifacts: [digest], verdict: 'blocked' }],
  }) });
  await app.start();
  const auth = await app.call('authorizeProjectWorkspace', {
    rootPath: primary, label: 'Sample', sourceClass: 'synthetic_sample', profile: 'generic',
    allowedPaths: ['STATUS.md'], permissions: { allowGit: true, allowRetainHistory: true },
  });
  const workspaceId = auth.workspace.workspaceId;
  await app.call('saveWorktreeConfig', { workspaceId, allowWorktreeRegistry: true,
    allowDeliveryFiles: true, deliveryManifestPaths: [path] });
  const { added } = await app.call('addAuthorizedWorktree', { workspaceId, rootPath: impl, alias: 'Impl',
    roleHint: 'other', allowContentRead: true, allowDeliveryFiles: true });
  const key = added.worktreeKey;
  const lookup = () => app.call('reverseLookupDeliveryFile', { workspaceId, worktreeKey: key, relativePath: 'pkg.bin' });
  assert.equal((await lookup()).matches.length, 0);
  for (const viewingWorktreeKey of ['primary', key]) {
    await app.call('saveWorktreeConfig', { workspaceId, formalBasisWorktreeKey: key, viewingWorktreeKey });
    const { overview } = await app.call('reconcileWorktrees', { workspaceId });
    assert.equal(overview.primarySummary.recommendedVerifyCodeOid, oid);
    assert.equal(overview.statusAxes.mainlineInclusion.status, 'not_in_main');
    assert.equal(overview.deliveries[0].loadedRecordStatus, 'matched');
    const hit = (await lookup()).matches[0];
    assert.match(hit.runsSummary, /r1:blocked/);
    assert.match(hit.decisionSummary, /已到期/);
    await waitUntil(async () => {
      const ui = await app.call('inspectRenderer');
      return ui.bodyTextSample.includes('负责人：expired') && ui.bodyTextSample.includes('主线：not_in_main');
    });
  }

  await app.quitAndWait();
  app = new PackagedP2BHarness(join(tmp, 'data'));
  await app.start();
  const restored = (await app.call('listWorktreeSnapshots', { workspaceId })).at(-1).overview;
  assert.equal(restored.statusAxes.ownerDecision.status, 'expired');
  assert.match((await lookup()).matches[0].runsSummary, /r1:blocked/);
  const { task } = await app.call('createTask', { workspaceId, projectTaskKey: 'B',
    title: 'Sample', deliveryGoal: 'Freeze code', roundLabel: 'R1', formalWriterWorktreeKey: key });
  await waitUntil(() => app.call('submitSampleCandidate', { oid }));
  await waitUntil(async () => {
    const snaps = await app.call('listWorktreeSnapshots', { workspaceId });
    return snaps.at(-1).overview.candidates.length > 0;
  });
  const last = (await app.call('listWorktreeSnapshots', { workspaceId })).at(-1).overview;
  assert.equal(last.candidates.length, 1);
  const [candidate] = last.candidates;
  assert.equal(candidate.taskId, task.taskId);
  assert.equal(candidate.roundLabel, 'R1');
  assert.equal(candidate.candidateLabel, 'Sample candidate');
  assert.equal(candidate.revisionLabel, 'rev 2');
  assert.equal(candidate.frozenCodeCommit, oid);
  assert.equal(last.statusAxes.ownerDecision.status, 'undecided');
  assert.equal(last.handoffLocator.packageType, 'code_only');
});

test('P2BPKG-01 · 离线打包端到端：主树找实施树测试包、正式/测试分列、SHA-256 反查、双写入冲突与换手、30秒界面与冷重启', async (t) => {
  assert.ok(existsSync(packagedExe), `missing P2.1-B test build at ${packagedExe}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2bpkg-01-'));
  const fx = createScenarioBFixture({ olderBehindCount: 18 });
  let app = new PackagedP2BHarness(dataDir);

  t.after(async () => {
    await app?.quitAndWait();
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true });
    fx.dispose();
  });

  const ready = await app.start();
  assert.equal(ready.runtime.schemaVersion, 3);
  assert.equal(ready.runtime.workerState, 'ready');

  // 1. Add ONLY mainRoot via P2.1-A project workflow
  const prev = await app.call('previewProjectScope', { rootPath: fx.mainRoot });
  const auth = await app.call('authorizeProjectWorkspace', {
    rootPath: fx.mainRoot,
    label: 'TraceDesk P2.1-B E2E',
    sourceClass: 'real_project',
    profile: 'tracedesk',
    allowedPaths: [...prev.proposedAllowedPaths, 'AGENTS.md'],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  const wsId = auth.workspace.workspaceId;

  // 2. Preview同仓登记 (6 worktrees, pure-Node commonDir read!) & enable registry + delivery files
  const reg = await app.call('previewWorktreeRegistry', { workspaceId: wsId });
  assert.equal(reg.entries.length, 6);
  assert.equal(reg.detectedWorkflowMode, 'short_task_branch');

  await app.call('saveWorktreeConfig', {
    workspaceId: wsId,
    allowWorktreeRegistry: true,
    allowWorktreeHistory: true,
    allowDeliveryFiles: true,
    mainlineRef: 'main',
    deliveryManifestPaths: [fx.manifestPath],
  });

  // 3. Explicitly authorize implRoot (same HEAD, clean Git, contains both test_build & release!)
  const addedImpl = await app.call('addAuthorizedWorktree', {
    workspaceId: wsId,
    rootPath: fx.implRoot,
    alias: '实施树 (t3/hi-1)',
    roleHint: 'formal_writer',
    allowDeliveryFiles: true,
  });
  const implKey = addedImpl.added.worktreeKey;

  const snap = await app.call('reconcileWorktrees', { workspaceId: wsId });
  assert.equal(snap.overview.primarySummary.recommendedVerifyPackage.packageType, 'test_build');
  assert.equal(snap.overview.primarySummary.recommendedVerifyPackage.worktreeKey, implKey);
  assert.equal(snap.overview.deliveryByPackageType.testBuild.length, 2);
  assert.equal(snap.overview.deliveryByPackageType.release.length, 2);
  for (const d of [...snap.overview.deliveryByPackageType.testBuild, ...snap.overview.deliveryByPackageType.release]) {
    assert.equal(d.reviewStatus, 'verified', `Expected ${d.artifact.relativePath} to be verified inside packaged Electron`);
    assert.deepEqual(d.matchedWorktreeKeys, [implKey]);
  }
  assert.equal(snap.overview.handoffLocator.previewText.includes(fx.tmp.base), false);

  // 4. Reverse lookup test app.asar on implRoot
  const rev = await app.call('reverseLookupDeliveryFile', {
    workspaceId: wsId,
    worktreeKey: implKey,
    relativePath: 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar',
  });
  assert.equal(rev.readable, true);
  assert.equal(rev.actualSha256, fx.hashes.testAsarSha);
  assert.equal(rev.matches.length, 1);
  assert.equal(rev.matches[0].packageType, 'test_build');
  assert.match(rev.matches[0].runsSummary, /run-c3r3-01:pass/);

  // 5. Open real sandboxed Chromium window and verify 30-second summary strip & P2.1-B APIs!
  const ui = await app.call('inspectRenderer');
  assert.equal(ui.hasRequire, false);
  assert.equal(ui.hasProcess, false);
  assert.equal(ui.ipcStateOk, true);
  assert.equal(ui.invalidIdRejected, true);
  assert.ok(ui.apiMethods.includes('previewWorktreeRegistry'));
  assert.ok(ui.apiMethods.includes('authorizeRegistryWorktree'));
  assert.ok(ui.apiMethods.includes('reverseLookupDeliveryFile'));
  assert.match(ui.title, /P2\.1-B/);
  assert.match(ui.bodyTextSample, /工作树与交付/);
  assert.match(ui.bodyTextSample, /实施树 \(t3\/hi-1\)/);
  assert.match(ui.bodyTextSample, /测试包/);

  // 6. Task creation, handoff, freeze candidate, destroy window, tamper app.asar -> detect mismatch -> cold restart!
  const taskRes = await app.call('createTask', {
    workspaceId: wsId,
    projectTaskKey: 'P2.1-B',
    title: '工作树与交付',
    deliveryGoal: '主树定位实施树已验收测试包',
    roundLabel: 'round-1',
    formalWriterWorktreeKey: implKey,
    formalWriterTool: 'Codex',
  });
  await app.call('freezeCandidate', {
    workspaceId: wsId,
    taskId: taskRes.task.taskId,
    roundLabel: 'round-1',
    candidateLabel: '候选 #1',
    revisionLabel: 'rev 1',
    frozenCodeCommit: fx.latestCommit,
    handoffCommit: fx.latestCommit,
  });

  await app.call('destroyWindow');
  assert.equal((await app.call('getWindowInfo')).open, false);

  // Swap test app.asar & make a commit on implRoot while window is destroyed!
  writeFileSync(
    join(fx.implRoot, 'client/out/p2.1-a-c3r3-test-build/TraceDesk-win32-x64/resources/app.asar'),
    Buffer.from('SWAPPED_IN_BACKGROUND'),
  );
  writeFiles(fx.implRoot, { 'client/src/bg-change.txt': 'bg\n' });
  gitRun(fx.implRoot, 'add', '-A');
  gitRun(fx.implRoot, 'commit', '-m', 'advance impl while window closed');

  await waitUntil(async () => {
    const snaps = await app.call('listWorktreeSnapshots', { workspaceId: wsId });
    const last = snaps.at(-1);
    return last && last.overview.deliveredVsNow?.branchAdvancedBy === 1;
  }, 8000);

  const snapsBeforeQuit = await app.call('listWorktreeSnapshots', { workspaceId: wsId });
  const latestBeforeQuit = snapsBeforeQuit.at(-1);
  const testAsarStatus = latestBeforeQuit.overview.deliveryByPackageType.testBuild.find(
    (d) => d.artifact.role === 'test_asar',
  );
  assert.equal(testAsarStatus.reviewStatus, 'mismatch');

  // Cold restart preserves worktree snapshots, tasks, candidates & mismatch without duplicating!
  await app.quitAndWait();
  app = new PackagedP2BHarness(dataDir);
  await app.start();
  const snapsAfterRestart = await app.call('listWorktreeSnapshots', { workspaceId: wsId });
  assert.equal(snapsAfterRestart.length, snapsBeforeQuit.length);
  assert.equal(snapsAfterRestart.at(-1).overview.tasks.length, 1);
  assert.equal(snapsAfterRestart.at(-1).overview.deliveredVsNow.branchAdvancedBy, 1);
});

test('P2BPKG-02 · P2.1-B 正式发布包剥离 test-control.js、忽略 --test-pipe 且安全熔丝生效', async (t) => {
  assert.ok(existsSync(productionExe), `missing P2.1-B prod exe at ${productionExe}`);
  assert.ok(existsSync(productionAsar), `missing P2.1-B prod asar at ${productionAsar}`);

  // 1. Verify production app.asar has NO test-control.js
  const asarBuf = readFileSync(productionAsar);
  const headerSize = asarBuf.readUInt32LE(12);
  const headerJson = asarBuf.subarray(16, 16 + headerSize).toString('utf8');
  assert.equal(headerJson.includes('test-control.js'), false, 'P2.1-B production app.asar must strip test-control.js');

  // 2. Verify Electron fuse blocks ELECTRON_RUN_AS_NODE=1
  const fuseProc = spawn(productionExe, ['-e', 'console.log("P2B_FUSE_BROKEN")'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let fuseOut = '';
  fuseProc.stdout.on('data', (c) => {
    fuseOut += c.toString('utf8');
  });
  await new Promise((r) => setTimeout(r, 800));
  if (fuseProc.exitCode === null) fuseProc.kill('SIGKILL');
  assert.equal(fuseOut.includes('P2B_FUSE_BROKEN'), false);

  // 3. Verify production exe completely ignores --test-pipe
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2b-prod-'));
  const pipePath = `\\\\.\\pipe\\tracedesk-p2b-prodcheck-${randomUUID()}`;
  let pipeConnected = false;
  const srv = createServer((sock) => {
    pipeConnected = true;
    sock.destroy();
  });
  await new Promise((res) => srv.listen(pipePath, res));

  const proc = spawn(productionExe, ['--data-dir', dataDir, '--test-pipe', pipePath, '--start-hidden'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(async () => {
    srv.close();
    if (proc.exitCode === null) {
      proc.kill();
      await new Promise((r) => proc.once('exit', r));
    }
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true });
  });

  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(pipeConnected, false, 'Production P2.1-B exe must completely ignore --test-pipe');
});

test('P2BPKG-03 · 打包升级与权限保护：v2 数据库平滑迁移至 v3（不放宽旧许可）、备份恢复断权及单树/整项撤权零残留', async (t) => {
  assert.ok(existsSync(packagedExe), `missing P2.1-B test build at ${packagedExe}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2bpkg-03-'));
  const fx = createScenarioBFixture({ olderBehindCount: 3 });
  let app = new PackagedP2BHarness(dataDir);

  t.after(async () => {
    await app?.quitAndWait();
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true });
    fx.dispose();
  });

  // 1. Initialize workspace, quit, downgrade DB to exact schema v2 (p2.1a-eval-v3) + create v2 backup
  await app.start();
  const prev = await app.call('previewProjectScope', { rootPath: fx.mainRoot });
  const auth = await app.call('authorizeProjectWorkspace', {
    rootPath: fx.mainRoot,
    label: 'Upgrade V2 Test',
    sourceClass: 'real_project',
    profile: 'tracedesk',
    allowedPaths: prev.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  const wsId = auth.workspace.workspaceId;
  await app.quitAndWait();

  const dbPath = join(dataDir, 'tracedesk.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    DROP TABLE IF EXISTS project_worktree_configs;
    DROP TABLE IF EXISTS project_worktree_snapshots;
    DROP TABLE IF EXISTS project_tasks;
    DROP TABLE IF EXISTS project_task_bindings;
    DROP TABLE IF EXISTS project_candidates;
    DROP TABLE IF EXISTS project_delivery_runs;
    UPDATE meta SET value = '2' WHERE key = 'schema_version';
    UPDATE meta SET value = 'p2.1a-eval-v3' WHERE key = 'project_evaluator_version';
    UPDATE project_snapshots SET evaluator_version = 'p2.1a-eval-v3' WHERE workspace_id = '${wsId}';
  `);
  rawDb.close();

  // 2. Relaunch P2.1-B packaged client on the v2 DB -> migrates to v3 WITHOUT loosening permissions!
  app = new PackagedP2BHarness(dataDir);
  await app.start();

  const cfgAfterUpgrade = await app.call('getWorktreeConfig', { workspaceId: wsId });
  assert.equal(cfgAfterUpgrade.allowWorktreeRegistry, false);
  assert.equal(cfgAfterUpgrade.allowWorktreeHistory, false);
  assert.equal(cfgAfterUpgrade.allowDeliveryFiles, false);

  const snaps = await app.call('listProjectSnapshots', { workspaceId: wsId });
  assert.equal(snaps.length, 2, 'Evaluator upgrade p2.1a-eval-v3 -> p2.1b-eval-v1 must append new snapshot without mutating old');
  assert.equal(snaps[0].evaluatorVersion, 'p2.1a-eval-v3');
  assert.equal(snaps[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);

  // 3. Add sibling -> create v3 backup -> restore backup -> BOTH primary & sibling disarmed!
  const sibRes = await app.call('addAuthorizedWorktree', {
    workspaceId: wsId,
    rootPath: fx.implRoot,
    alias: 'Sibling-Restore-Check',
    allowDeliveryFiles: true,
  });
  const sibKey = sibRes.added.worktreeKey;
  const bk = await app.call('createBackup');
  const rest = await app.call('restoreBackup', {
    backupPath: bk.backupPath,
    manifestPath: bk.manifestPath,
  });
  assert.equal(rest.ok, true);

  const stAfterRest = await app.call('getState');
  assert.equal(stAfterRest.workspaces.find((w) => w.workspace.workspaceId === wsId).workspace.reauthRequired, true);
  const cfgRestored = await app.call('getWorktreeConfig', { workspaceId: wsId });
  assert.equal(cfgRestored.authorizedWorktrees[0].reauthRequired, true);

  // Reauthorize primary & sibling, then revoke sibling -> primary intact, sibling scrubbed!
  await app.call('reauthorizeWorkspace', { workspaceId: wsId, rootPath: fx.mainRoot });
  await app.call('reauthorizeSiblingWorktree', { workspaceId: wsId, worktreeKey: sibKey, rootPath: fx.implRoot });
  await app.call('revokeAuthorizedWorktree', { workspaceId: wsId, worktreeKey: sibKey });
  const cfgAfterSibRevoke = await app.call('getWorktreeConfig', { workspaceId: wsId });
  assert.equal(cfgAfterSibRevoke.authorizedWorktrees.length, 0);

  // Full revoke -> stays revoked even after restoring pre-revocation backup!
  await app.call('revokeWorkspace', { workspaceId: wsId, retainSanitized: false });
  const restAfterRevoke = await app.call('restoreBackup', {
    backupPath: bk.backupPath,
    manifestPath: bk.manifestPath,
  });
  assert.equal(restAfterRevoke.ok, true);
  const finalState = await app.call('getState');
  assert.equal(finalState.workspaces.find((w) => w.workspace.workspaceId === wsId).workspace.revoked, true);
});

test('P2BPKG-06 · 打包回归：Worker 写操作报错后后台监听与轮询持续存活（不静默瘫痪）', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2bpkg-watch-survive-'));
  const fxDir = mkdtempSync(join(tmpdir(), 'td-p2bpkg-watch-fx-'));
  let app = null;
  t.after(async () => {
    await app?.quitAndWait();
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(fxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFiles(fxDir, { 'docs/STATUS.md': '# Watch Survive\n\n## 状态\nV1\n' });
  app = new PackagedP2BHarness(dataDir, ['--debounce-ms', '80', '--poll-ms', '60000']);
  await app.start();

  const auth = await app.call('authorizeProjectWorkspace', {
    rootPath: fxDir,
    label: 'Watch-Survive-Check',
    sourceClass: 'synthetic_sample',
    profile: 'generic',
    allowedPaths: ['docs/STATUS.md'],
    permissions: { allowRetainHistory: true, allowGit: false },
  });
  const wsId = auth.workspace.workspaceId;
  assert.equal((await app.call('listProjectSnapshots', { workspaceId: wsId })).length, 1);

  // Trigger a normal validation error in addAuthorizedWorktree (selecting primary root itself!)
  await assert.rejects(
    () => app.call('addAuthorizedWorktree', { workspaceId: wsId, rootPath: fxDir, alias: 'dup-primary' }),
    /worktree_is_already_primary/,
  );

  // Modify watched file AFTER the error -> live fs.watch MUST still detect it and emit Snapshot #2 automatically!
  writeFiles(fxDir, { 'docs/STATUS.md': '# Watch Survive\n\n## 状态\nV2 after error\n' });
  await waitUntil(async () => {
    const snaps = await app.call('listProjectSnapshots', { workspaceId: wsId });
    return snaps.length >= 2;
  }, 8000);

  const snaps = await app.call('listProjectSnapshots', { workspaceId: wsId });
  assert.ok(snaps.length >= 2, 'Watchers MUST survive validation errors in worker mutation handlers');
});
