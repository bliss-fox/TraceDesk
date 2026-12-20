import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSyntheticGenesisFiles,
  buildSyntheticReplayDeltaFiles,
  createTempDir,
  initGitFixture,
  writeFixtureFiles,
} from './p2-expectations.mjs';
import { sha256 } from '../dist/core/scope.js';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const packagedExe =
  process.env.TRACEDESK_P2_TEST_EXE ||
  join(clientDir, 'out', 'p2.1-a-test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionExe =
  process.env.TRACEDESK_P2_PROD_EXE ||
  join(clientDir, 'out', 'p2.1-a-release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionAsar =
  process.env.TRACEDESK_P2_PROD_ASAR ||
  join(clientDir, 'out', 'p2.1-a-release', 'TraceDesk-win32-x64', 'resources', 'app.asar');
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
  constructor(dataDir, extraArgs = []) {
    this.dataDir = dataDir;
    this.extraArgs = extraArgs;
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
      packagedExe,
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

  // 2. Verify archived P1 production package was NOT overwritten!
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
