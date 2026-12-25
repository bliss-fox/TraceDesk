import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSyntheticGenesisFiles,
  buildSyntheticReplayDeltaFiles,
  createTempDir,
  initGitFixture,
  PINNED_REFS,
  writeFixtureFiles,
} from './p2-expectations.mjs';
import { sha256 } from '../dist/core/scope.js';
import { PROJECT_EVALUATOR_VERSION } from '../dist/core/types.js';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = resolve(clientDir, '..');
const packagedExe =
  process.env.TRACEDESK_P2_TEST_EXE ||
  join(clientDir, 'out', 'p2.1-a-c3r3-test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionExe =
  process.env.TRACEDESK_P2_PROD_EXE ||
  join(clientDir, 'out', 'p2.1-a-c3r3-release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionAsar =
  process.env.TRACEDESK_P2_PROD_ASAR ||
  join(clientDir, 'out', 'p2.1-a-c3r3-release', 'TraceDesk-win32-x64', 'resources', 'app.asar');
const prevC3r2TestExe =
  process.env.TRACEDESK_P2_PREV_C3R2_TEST_EXE ||
  join(clientDir, 'out', 'p2.1-a-c3-test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const prevC3r2TestAsar = join(clientDir, 'out', 'p2.1-a-c3-test-build', 'TraceDesk-win32-x64', 'resources', 'app.asar');
const prevC3r2ProdExe = join(clientDir, 'out', 'p2.1-a-c3-release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const prevC3r2ProdAsar = join(clientDir, 'out', 'p2.1-a-c3-release', 'TraceDesk-win32-x64', 'resources', 'app.asar');
const prevC2TestExe =
  process.env.TRACEDESK_P2_PREV_TEST_EXE ||
  join(clientDir, 'out', 'p2.1-a-test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const prevC2TestAsar = join(clientDir, 'out', 'p2.1-a-test-build', 'TraceDesk-win32-x64', 'resources', 'app.asar');
const prevC2ProdExe = join(clientDir, 'out', 'p2.1-a-release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const prevC2ProdAsar = join(clientDir, 'out', 'p2.1-a-release', 'TraceDesk-win32-x64', 'resources', 'app.asar');
const archivedP1Exe = join(clientDir, 'out', 'release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const archivedP1Asar = join(clientDir, 'out', 'release', 'TraceDesk-win32-x64', 'resources', 'app.asar');

async function waitUntil(pred, timeoutMs = 10_000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitUntil_timeout');
}

class PackagedP2Harness {
  constructor(dataDir, extraArgs = [], exePath = packagedExe) {
    this.dataDir = dataDir;
    this.extraArgs = extraArgs;
    this.exePath = exePath;
    this.pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\tracedesk-p2-${randomUUID()}`
        : join(tmpdir(), `tracedesk-p2-${randomUUID()}.sock`);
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
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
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

test('P2PKG-01 · 完整打包路径：预览范围 → 授权只读项目 → 概况与版本依据 → 关窗后变更 → 个人确认失效 → 撤权与恢复', async (t) => {
  assert.ok(existsSync(packagedExe), `missing P2.1-A test build at ${packagedExe}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2pkg-data-'));
  const fxGen = createTempDir('td-p2pkg-gen-');
  const fxRd = createTempDir('td-p2pkg-rd-');
  const app = new PackagedP2Harness(dataDir);

  t.after(async () => {
    await app.quitAndWait();
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true });
    fxGen.dispose();
    fxRd.dispose();
  });

  writeFixtureFiles(fxGen.root, buildSyntheticGenesisFiles('m26_pending'));
  initGitFixture(fxGen.root, 'init genesis m26 pending');
  writeFixtureFiles(fxRd.root, buildSyntheticReplayDeltaFiles());
  writeFixtureFiles(fxRd.root, { 'docs/notes.md': '# UNSELECTED_PREVIEW_MARKER\n' });

  await app.start();

  // 1. Preview & authorize Genesis + ReplayDelta read-only projects
  const prevGen = await app.call('previewProjectScope', { rootPath: fxGen.root });
  assert.equal(prevGen.detectedProfile, 'genesis');
  const authGen = await app.call('authorizeProjectWorkspace', {
    rootPath: fxGen.root,
    label: 'Genesis E2E',
    sourceClass: 'real_project',
    profile: 'genesis',
    allowedPaths: [...new Set([...prevGen.proposedAllowedPaths, 'docs/reviews/M2.6.md'])],
    permissions: { allowRetainHistory: true, allowGit: true },
  });
  const wsGenId = authGen.workspace.workspaceId;
  assert.equal(authGen.initialCheck.lastProjectSnapshot.overview.stage.stageId, 'M2.6');
  assert.equal(authGen.initialCheck.lastProjectSnapshot.overview.stage.status, 'awaiting_verification');

  const prevRd = await app.call('previewProjectScope', { rootPath: fxRd.root });
  assert.equal(prevRd.detectedProfile, 'replaydelta');
  assert.ok(!prevRd.proposedAllowedPaths.includes('docs/notes.md'));
  assert.doesNotMatch(JSON.stringify(prevRd), /UNSELECTED_PREVIEW_MARKER/);
  const authRd = await app.call('authorizeProjectWorkspace', {
    rootPath: fxRd.root,
    label: 'ReplayDelta E2E',
    sourceClass: 'synthetic_sample',
    profile: 'replaydelta',
    allowedPaths: prevRd.proposedAllowedPaths,
    permissions: { allowRetainHistory: true, allowGit: false },
  });
  const wsRdId = authRd.workspace.workspaceId;

  // 2. Open renderer window and verify sandbox, CSP, separate real/synthetic counts & P2.1-A UI content!
  const ui = await app.call('inspectRenderer');
  assert.equal(ui.hasRequire, false);
  assert.equal(ui.hasProcess, false);
  assert.equal(ui.hasTracedeskApi, true);
  assert.equal(ui.ipcStateOk, true);
  assert.equal(ui.invalidIdRejected, true);
  assert.ok(ui.apiMethods.includes('pickProjectDirectory'));
  assert.ok(ui.apiMethods.includes('getProjectEvidence'));
  assert.ok(ui.apiMethods.includes('saveProjectConfirmation'));
  assert.match(ui.bodyTextSample, /只读项目 1 · 合成示例\/对照 1/);
  assert.match(ui.bodyTextSample, /M2\.6/);

  // 3. Save local user confirmation on ReplayDelta suggestion
  const snapRd1 = authRd.initialCheck.lastProjectSnapshot;
  const conf = await app.call('saveProjectConfirmation', {
    workspaceId: wsRdId,
    fieldKey: 'suggestion:replaydelta-four-order-report',
    targetLabel: '四笔订单差异报告建议',
    choice: 'adopt',
    note: 'E2E 个人安排',
    boundPaths: ['docs/CURRENT_HANDOFF.md'],
    boundSnapshotId: snapRd1.id,
  });
  assert.equal(conf.validity, 'valid');

  // 4. Destroy window (tray stays alive!), update Genesis to M3 open while window is closed!
  await app.call('destroyWindow');
  assert.equal((await app.call('getWindowInfo')).open, false);

  writeFixtureFiles(fxGen.root, buildSyntheticGenesisFiles('m3_open'));
  await waitUntil(async () => {
    const snaps = await app.call('listProjectSnapshots', { workspaceId: wsGenId });
    return snaps.length >= 2 && snaps.at(-1).overview.stage.stageId === 'M3';
  }, 8000);

  // 5. Reopen window and check versioned evidence for Snapshot #1 (must NOT impersonate live file!)
  const snapsGen = await app.call('listProjectSnapshots', { workspaceId: wsGenId });
  const evOld = await app.call('getProjectEvidence', {
    workspaceId: wsGenId,
    snapshotId: snapsGen[0].id,
    relativePath: 'docs/CURRENT_HANDOFF.md',
  });
  assert.equal(evOld.readable, true);
  assert.equal(evOld.liveMatchesSnapshot, false);
  assert.ok(evOld.liveChangedWarning?.includes('不以现文件冒充历史原件'));
  assert.match(evOld.contentPreview, /待独立复验/);

  // 6. Backup before revocation -> revoke Genesis -> restore backup -> Genesis stays revoked & ReplayDelta disarmed!
  const bk = await app.call('createBackup');
  await app.call('revokeWorkspace', { workspaceId: wsGenId, retainSanitized: false });
  const rest = await app.call('restoreBackup', {
    backupPath: bk.backupPath,
    manifestPath: bk.manifestPath,
  });
  assert.equal(rest.ok, true);

  const stAfter = await app.call('getState');
  const genAfter = stAfter.workspaces.find((w) => w.workspace.workspaceId === wsGenId);
  const rdAfter = stAfter.workspaces.find((w) => w.workspace.workspaceId === wsRdId);
  assert.equal(genAfter.workspace.revoked, true);
  assert.equal(rdAfter.workspace.revoked, false);
  assert.equal(rdAfter.workspace.reauthRequired, true);
  assert.equal(rdAfter.workspace.paused, true);
});

test('P2PKG-02 · P2.1-A 正式发布包剥离 test-control.js、忽略 --test-pipe 且已归档 P1 包零覆盖', async (t) => {
  assert.ok(existsSync(productionExe), `missing P2.1-A prod exe at ${productionExe}`);
  assert.ok(existsSync(productionAsar), `missing P2.1-A prod asar at ${productionAsar}`);

  // 1. Verify production app.asar has NO test-control.js
  const asarBuf = readFileSync(productionAsar);
  const headerSize = asarBuf.readUInt32LE(12);
  const headerJson = asarBuf.subarray(16, 16 + headerSize).toString('utf8');
  assert.equal(headerJson.includes('test-control.js'), false, 'P2.1-A production app.asar must strip test-control.js');

  // 2. Verify archived P1 AND frozen Candidate #2 packages were NOT overwritten!
  if (existsSync(archivedP1Exe) && existsSync(archivedP1Asar)) {
    assert.equal(
      sha256(readFileSync(archivedP1Exe)).toUpperCase(),
      '044FF662E15531A6A854AD02310753C0EF6051CC79132A081B31955ACF81BCA3',
      'Archived P1 TraceDesk.exe must remain untouched!',
    );
    assert.equal(
      sha256(readFileSync(archivedP1Asar)).toUpperCase(),
      'F6A09DCE5E1AA2043B2A0BFB1BE485B584EEC990E51F844007F1AEAA7625A94F',
      'Archived P1 app.asar must remain untouched!',
    );
  }
  if (existsSync(prevC2ProdExe) && existsSync(prevC2ProdAsar)) {
    assert.equal(
      sha256(readFileSync(prevC2ProdExe)).toUpperCase(),
      '7CDA0F27134998CEAE9CFBDE06EE205391A764D70F82FC1E922192793B7A429A',
      'Frozen P2.1-A Candidate #2 release TraceDesk.exe must remain untouched!',
    );
    assert.equal(
      sha256(readFileSync(prevC2ProdAsar)).toUpperCase(),
      'BD1F426081AF20C02BD0C92600D4ACE7367751C8AF1383DAF1ABB65180795C18',
      'Frozen P2.1-A Candidate #2 release app.asar must remain untouched!',
    );
  }
  if (existsSync(prevC2TestExe) && existsSync(prevC2TestAsar)) {
    assert.equal(
      sha256(readFileSync(prevC2TestExe)).toUpperCase(),
      '05EBB36F691F060395101B1B44347AE995D8128087C697A3459D399852F8D01D',
      'Frozen P2.1-A Candidate #2 test-build TraceDesk.exe must remain untouched!',
    );
    assert.equal(
      sha256(readFileSync(prevC2TestAsar)).toUpperCase(),
      '0B56BFCB0559389CABDF9408CC7DB2D4B56AD71C43ABDB87C182E8CEEC4080E3',
      'Frozen P2.1-A Candidate #2 test-build app.asar must remain untouched!',
    );
  }
  if (existsSync(prevC3r2ProdExe) && existsSync(prevC3r2ProdAsar)) {
    assert.equal(
      sha256(readFileSync(prevC3r2ProdExe)).toUpperCase(),
      'D0EE3D9E820C880D987150A04ED11236FC5C47FA2921A39AC2663124A064CFE1',
      'Frozen P2.1-A Candidate #3 rev 2 release TraceDesk.exe must remain untouched!',
    );
    assert.equal(
      sha256(readFileSync(prevC3r2ProdAsar)).toUpperCase(),
      '8EE7D2F02974C90ADBD9067EB4425DABAED96A17607324AD5E23C4C496B69F06',
      'Frozen P2.1-A Candidate #3 rev 2 release app.asar must remain untouched!',
    );
  }
  if (existsSync(prevC3r2TestExe) && existsSync(prevC3r2TestAsar)) {
    assert.equal(
      sha256(readFileSync(prevC3r2TestExe)).toUpperCase(),
      '54269EAE178425E4B177B37E3BAFBC5E79BC1073B901A64BE8F004D2E57DF654',
      'Frozen P2.1-A Candidate #3 rev 2 test-build TraceDesk.exe must remain untouched!',
    );
    assert.equal(
      sha256(readFileSync(prevC3r2TestAsar)).toUpperCase(),
      '43B24788FBB3ED6F067B8F3AE322CC2A40A09A60BD2EC42F448ABC3EE56B1538',
      'Frozen P2.1-A Candidate #3 rev 2 test-build app.asar must remain untouched!',
    );
  }

  // 3. Launch P2.1-A production exe with --test-pipe and confirm it NEVER connects to the pipe!
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p2prod-'));
  const pipePath = `\\\\.\\pipe\\tracedesk-p2-prodcheck-${randomUUID()}`;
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
  assert.equal(pipeConnected, false, 'Production P2.1-A exe must completely ignore --test-pipe');
});

test('P2PKG-03 · TraceDesk 四版交接打包实测（独立/顺序/修订冲突/重启）与原 C2 及原 C3 rev 2 SQLite 库平滑升级至 C3 rev 3', async (t) => {
  assert.ok(existsSync(packagedExe), `missing P2.1-A C3 rev 3 test build at ${packagedExe}`);
  const extractTraceDeskRev = (commit) => ({
    'docs/CURRENT_HANDOFF.md': execFileSync('git', ['show', `${commit}:docs/CURRENT_HANDOFF.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
    'docs/PROJECT_MEMORY.md': execFileSync('git', ['show', `${commit}:docs/PROJECT_MEMORY.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
    'README.md': execFileSync('git', ['show', `${commit}:README.md`], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
  });

  const rev1 = extractTraceDeskRev(PINNED_REFS.tracedesk.awaitingOwner);
  const rev2 = extractTraceDeskRev(PINNED_REFS.tracedesk.p1Archived);
  const rev3 = extractTraceDeskRev(PINNED_REFS.tracedesk.p21aC2Handoff);
  const rev4 = extractTraceDeskRev(PINNED_REFS.tracedesk.p21aC3r2Handoff);

  // Part A: Sequential V1 -> V2 -> V3 -> V4 (e07dd03) + cold restart + revision-conflict probe in C3 rev 3 packaged client
  {
    const dataDir = mkdtempSync(join(tmpdir(), 'td-p2pkg3-seq-'));
    const fxSeq = createTempDir('td-p2pkg3-fxseq-');
    const fxRevConflict = createTempDir('td-p2pkg3-fxrev-');
    let app = new PackagedP2Harness(dataDir);
    t.after(async () => {
      await app?.quitAndWait();
      await new Promise((r) => setTimeout(r, 250));
      rmSync(dataDir, { recursive: true, force: true });
      fxSeq.dispose();
      fxRevConflict.dispose();
    });

    writeFixtureFiles(fxSeq.root, rev1);
    await app.start();
    const prev = await app.call('previewProjectScope', { rootPath: fxSeq.root });
    assert.equal(prev.detectedProfile, 'tracedesk');
    const auth = await app.call('authorizeProjectWorkspace', {
      rootPath: fxSeq.root,
      label: 'TraceDesk 4-Ver Packaged',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prev.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const wsId = auth.workspace.workspaceId;
    assert.equal(auth.initialCheck.lastProjectSnapshot.overview.stage.status, 'awaiting_owner');
    assert.match(auth.initialCheck.lastProjectSnapshot.overview.stage.title, /P1.*候选\s*#3/);

    writeFixtureFiles(fxSeq.root, rev2);
    await app.call('reconcileNow', { workspaceId: wsId });
    const st2 = (await app.call('getState')).workspaces.find((w) => w.workspace.workspaceId === wsId);
    assert.equal(st2.latestProjectSnapshot.overview.stage.status, 'limited_scope');
    assert.equal(st2.needsReview, false);
    assert.equal(st2.pendingReason, null);

    writeFixtureFiles(fxSeq.root, rev3);
    await app.call('reconcileNow', { workspaceId: wsId });
    const st3 = (await app.call('getState')).workspaces.find((w) => w.workspace.workspaceId === wsId);
    assert.equal(st3.latestProjectSnapshot.overview.stage.status, 'awaiting_owner');
    assert.match(st3.latestProjectSnapshot.overview.stage.title, /P2\.1-A.*候选\s*#2/);
    assert.ok(
      st3.latestProjectSnapshot.overview.versionContext.identities.some(
        (i) => i.role === 'tested_commit' && i.value.startsWith('f746bc5'),
      ),
    );

    writeFixtureFiles(fxSeq.root, rev4);
    await app.call('reconcileNow', { workspaceId: wsId });
    const st4 = (await app.call('getState')).workspaces.find((w) => w.workspace.workspaceId === wsId);
    assert.equal(st4.latestProjectSnapshot.overview.stage.status, 'awaiting_owner');
    assert.match(st4.latestProjectSnapshot.overview.stage.title, /P2\.1-A.*候选\s*#3\s*rev\s*2/);
    assert.ok(st4.latestProjectSnapshot.overview.stage.summary.includes('P2.1-A 候选 #2 (f746bc5)'));
    assert.ok(st4.latestProjectSnapshot.overview.stage.summary.includes('P2.1-A 候选 #3 rev 1 (5f00b5f)'));
    assert.equal(st4.latestProjectSnapshot.overview.stage.summary.includes('P1 候选 #2 (f746bc5)'), false);
    assert.ok(
      st4.latestProjectSnapshot.overview.versionContext.identities.some(
        (i) => i.role === 'tested_commit' && i.value.startsWith('38c0a4e'),
      ),
    );

    // Also test packaged H1 rev 2 -> rev 1 conflict detection!
    const conflictFiles = { ...rev4 };
    const conflictLines = conflictFiles['docs/CURRENT_HANDOFF.md'].split(/\r?\n/);
    conflictLines[0] = conflictLines[0].replace('rev 2', 'rev 1');
    conflictFiles['docs/CURRENT_HANDOFF.md'] = conflictLines.join('\n');
    writeFixtureFiles(fxRevConflict.root, conflictFiles);
    const prevConf = await app.call('previewProjectScope', { rootPath: fxRevConflict.root });
    const authConf = await app.call('authorizeProjectWorkspace', {
      rootPath: fxRevConflict.root,
      label: 'TraceDesk Rev Conflict',
      sourceClass: 'synthetic_sample',
      profile: 'tracedesk',
      allowedPaths: prevConf.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const ovConf = authConf.initialCheck.lastProjectSnapshot.overview;
    assert.equal(ovConf.hasBlockingConflict, true);
    assert.equal(ovConf.stage.status, 'ambiguous');
    assert.equal(ovConf.nextSteps[0]?.kind, 'blocked_prerequisite');

    // Cold restart preserves all 4 snapshots without creating a 5th duplicate!
    await app.quitAndWait();
    app = new PackagedP2Harness(dataDir);
    await app.start();
    const snapsRestart = await app.call('listProjectSnapshots', { workspaceId: wsId });
    assert.equal(snapsRestart.length, 4);
    assert.match(snapsRestart[3].overview.stage.title, /P2\.1-A.*候选\s*#3\s*rev\s*2/);
    const ui = await app.call('inspectRenderer');
    assert.match(ui.bodyTextSample, /P2\.1-A 候选 #3 rev 2/);
    await app.quitAndWait();
    app = null;
  }

  // Part B: REAL packaged upgrade from frozen Candidate #2 binary (p2.1a-eval-v1) -> current evaluator on 3630eff!
  await t.test('P2PKG-03B · 历史冻结包 C2 (p2.1a-eval-v1) 实机升级对照', async (sub) => {
    if (!existsSync(prevC2TestExe)) {
      sub.skip(`legacy packaged binary missing: ${prevC2TestExe}`);
      return;
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'td-p2pkg3-upg-c2-'));
    const fxAct = createTempDir('td-p2pkg3-upg-act-');
    const fxRev = createTempDir('td-p2pkg3-upg-rev-');
    let appC2 = null;
    let appC3 = null;
    sub.after(async () => {
      await appC2?.quitAndWait();
      await appC3?.quitAndWait();
      await new Promise((r) => setTimeout(r, 250));
      rmSync(dataDir, { recursive: true, force: true });
      fxAct.dispose();
      fxRev.dispose();
    });

    writeFixtureFiles(fxAct.root, rev3);
    const headAct = initGitFixture(fxAct.root, '3630eff isolated');
    writeFixtureFiles(fxRev.root, rev3);

    appC2 = new PackagedP2Harness(dataDir, [], prevC2TestExe);
    await appC2.start();
    const prevAct = await appC2.call('previewProjectScope', { rootPath: fxAct.root });
    const authAct = await appC2.call('authorizeProjectWorkspace', {
      rootPath: fxAct.root,
      label: 'C2-to-C3r3 Active',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const wsActId = authAct.workspace.workspaceId;
    const c2Snap1 = authAct.initialCheck.lastProjectSnapshot;
    assert.equal(c2Snap1.evaluatorVersion, 'p2.1a-eval-v1');
    assert.equal(c2Snap1.overview.stage.stageId, 'P1-candidate-3-awaiting-owner');

    const prevRev = await appC2.call('previewProjectScope', { rootPath: fxRev.root });
    const authRev = await appC2.call('authorizeProjectWorkspace', {
      rootPath: fxRev.root,
      label: 'C2-to-C3r3 Revoked',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevRev.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: false },
    });
    const wsRevId = authRev.workspace.workspaceId;
    await appC2.call('revokeWorkspace', { workspaceId: wsRevId, retainSanitized: true });
    await appC2.quitAndWait();
    appC2 = null;

    appC3 = new PackagedP2Harness(dataDir, [], packagedExe);
    await appC3.start();

    const snapsUpg = await appC3.call('listProjectSnapshots', { workspaceId: wsActId });
    assert.equal(snapsUpg.length, 2, 'Upgrading C2->C3r3 must keep Snapshot #1 and emit corrected Snapshot #2');
    assert.equal(snapsUpg[0].evaluatorVersion, 'p2.1a-eval-v1');
    assert.equal(snapsUpg[0].overview.stage.stageId, 'P1-candidate-3-awaiting-owner');
    assert.equal(snapsUpg[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);
    assert.equal(snapsUpg[1].fingerprint, snapsUpg[0].fingerprint);
    assert.equal(snapsUpg[1].overview.versionContext.localHead, headAct);
    assert.match(snapsUpg[1].overview.stage.title, /P2\.1-A.*候选\s*#2/);

    await appC3.call('reconcileNow', { workspaceId: wsActId });
    await appC3.call('reconcileNow', { workspaceId: wsActId });
    assert.equal((await appC3.call('listProjectSnapshots', { workspaceId: wsActId })).length, 2);

    const stAfter = await appC3.call('getState');
    assert.equal(stAfter.workspaces.find((w) => w.workspace.workspaceId === wsRevId).workspace.revoked, true);

    await appC3.quitAndWait();
    appC3 = null;
  });

  // Part C: REAL packaged upgrade from frozen Candidate #3 rev 2 (p2.1a-eval-v2) -> current evaluator on e07dd03!
  await t.test('P2PKG-03C · 历史冻结包 C3 rev 2 (p2.1a-eval-v2) 实机升级对照', async (sub) => {
    if (!existsSync(prevC3r2TestExe)) {
      sub.skip(`legacy packaged binary missing: ${prevC3r2TestExe}`);
      return;
    }
    const dataDir = mkdtempSync(join(tmpdir(), 'td-p2pkg3-upg-r2-'));
    const fxAct = createTempDir('td-p2pkg3-r2-act-');
    const fxRev = createTempDir('td-p2pkg3-r2-rev-');
    const fxReauth = createTempDir('td-p2pkg3-r2-reauth-');
    let appR2 = null;
    let appR3 = null;
    sub.after(async () => {
      await appR2?.quitAndWait();
      await appR3?.quitAndWait();
      await new Promise((r) => setTimeout(r, 250));
      rmSync(dataDir, { recursive: true, force: true });
      fxAct.dispose();
      fxRev.dispose();
      fxReauth.dispose();
    });

    writeFixtureFiles(fxAct.root, rev4);
    const headAct = initGitFixture(fxAct.root, 'e07dd03 isolated');
    writeFixtureFiles(fxRev.root, rev4);
    writeFixtureFiles(fxReauth.root, rev4);

    // 1. Seed DB with REAL frozen Candidate #3 rev 2 binary (produces p2.1a-eval-v2 snapshot with mislabeled P1 #2/#3!)
    appR2 = new PackagedP2Harness(dataDir, [], prevC3r2TestExe);
    await appR2.start();
    const prevAct = await appR2.call('previewProjectScope', { rootPath: fxAct.root });
    const authAct = await appR2.call('authorizeProjectWorkspace', {
      rootPath: fxAct.root,
      label: 'R2-to-R3 Active',
      sourceClass: 'real_project',
      profile: 'tracedesk',
      allowedPaths: prevAct.proposedAllowedPaths,
      permissions: { allowRetainHistory: true, allowGit: true },
    });
    const wsActId = authAct.workspace.workspaceId;
    const r2Snap1 = authAct.initialCheck.lastProjectSnapshot;
    assert.equal(r2Snap1.evaluatorVersion, 'p2.1a-eval-v2');
    assert.ok(r2Snap1.overview.stage.summary.includes('P1 候选 #2 (f746bc5)'));

    const prevRev = await appR2.call('previewProjectScope', { rootPath: fxRev.root });
    const wsRevId = (
      await appR2.call('authorizeProjectWorkspace', {
        rootPath: fxRev.root,
        label: 'R2-to-R3 Revoked',
        sourceClass: 'real_project',
        profile: 'tracedesk',
        allowedPaths: prevRev.proposedAllowedPaths,
        permissions: { allowRetainHistory: true, allowGit: false },
      })
    ).workspace.workspaceId;

    const prevReauth = await appR2.call('previewProjectScope', { rootPath: fxReauth.root });
    const wsReauthId = (
      await appR2.call('authorizeProjectWorkspace', {
        rootPath: fxReauth.root,
        label: 'R2-to-R3 Reauth',
        sourceClass: 'real_project',
        profile: 'tracedesk',
        allowedPaths: prevReauth.proposedAllowedPaths,
        permissions: { allowRetainHistory: true, allowGit: false },
      })
    ).workspace.workspaceId;

    // Backup -> revoke wsRevId -> restore -> reauthorize ONLY wsActId so wsReauthId stays reauthRequired=true, paused=true!
    const bk = await appR2.call('createBackup');
    await appR2.call('revokeWorkspace', { workspaceId: wsRevId, retainSanitized: true });
    assert.equal((await appR2.call('restoreBackup', { backupPath: bk.backupPath, manifestPath: bk.manifestPath })).ok, true);
    await appR2.call('reauthorizeWorkspace', { workspaceId: wsActId, rootPath: fxAct.root });
    await appR2.quitAndWait();
    appR2 = null;

    // 2. Launch Candidate #3 rev 3 on EXACT SAME dataDir, files, HEAD & authorization!
    appR3 = new PackagedP2Harness(dataDir, [], packagedExe);
    await appR3.start();

    const snaps = await appR3.call('listProjectSnapshots', { workspaceId: wsActId });
    assert.equal(snaps.length, 2, 'Upgrading rev 2 -> rev 3 must preserve Snap #1 and append corrected Snap #2');
    assert.equal(snaps[0].evaluatorVersion, 'p2.1a-eval-v2');
    assert.ok(snaps[0].overview.stage.summary.includes('P1 候选 #2 (f746bc5)'));
    assert.equal(snaps[1].evaluatorVersion, PROJECT_EVALUATOR_VERSION);
    assert.equal(snaps[1].fingerprint, snaps[0].fingerprint);
    assert.equal(snaps[1].overview.versionContext.localHead, headAct);
    assert.ok(snaps[1].overview.stage.summary.includes('P2.1-A 候选 #2 (f746bc5)'));
    assert.ok(snaps[1].overview.stage.summary.includes('P2.1-A 候选 #3 rev 1 (5f00b5f)'));
    assert.equal(snaps[1].overview.stage.summary.includes('P1 候选 #2 (f746bc5)'), false);

    // Repeated refreshes & cold restart must NOT duplicate snapshots!
    await appR3.call('reconcileNow', { workspaceId: wsActId });
    await appR3.call('reconcileNow', { workspaceId: wsActId });
    assert.equal((await appR3.call('listProjectSnapshots', { workspaceId: wsActId })).length, 2);

    await appR3.quitAndWait();
    appR3 = new PackagedP2Harness(dataDir, [], packagedExe);
    await appR3.start();
    assert.equal((await appR3.call('listProjectSnapshots', { workspaceId: wsActId })).length, 2);

    // Revoked & reauthRequired workspaces MUST NOT be re-evaluated or re-enabled!
    const stAfter = await appR3.call('getState');
    assert.equal(stAfter.workspaces.find((w) => w.workspace.workspaceId === wsRevId).workspace.revoked, true);
    const reauthAfter = stAfter.workspaces.find((w) => w.workspace.workspaceId === wsReauthId);
    assert.equal(reauthAfter.workspace.reauthRequired, true);
    assert.equal(reauthAfter.workspace.paused, true);
    assert.equal(reauthAfter.latestProjectSnapshot.evaluatorVersion, 'p2.1a-eval-v2');

    await appR3.quitAndWait();
    appR3 = null;
  });
});
