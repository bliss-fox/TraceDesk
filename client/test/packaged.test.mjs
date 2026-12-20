import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';
import { sha256 } from '../dist/core/scope.js';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const packagedExe =
  process.env.TRACEDESK_TEST_EXE ||
  join(clientDir, 'out', 'test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionExe =
  process.env.TRACEDESK_PROD_EXE ||
  join(clientDir, 'out', 'release', 'TraceDesk-win32-x64', 'TraceDesk.exe');
const productionAsar =
  process.env.TRACEDESK_PROD_ASAR ||
  join(clientDir, 'out', 'release', 'TraceDesk-win32-x64', 'resources', 'app.asar');

const r4 = sampleRun('r4', 17);
const r5 = sampleRun('r5', 16);

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred, timeoutMs = 10_000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitUntil_timeout');
}

class PackagedAppHarness {
  constructor(dataDir, extraArgs = []) {
    this.dataDir = dataDir;
    this.extraArgs = extraArgs;
    this.pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\tracedesk-p1-${randomUUID()}`
        : join(tmpdir(), `tracedesk-p1-${randomUUID()}.sock`);
    this.server = null;
    this.socket = null;
    this.proc = null;
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
    this.seq = 0;
    this.stderr = '';
  }

  async launch() {
    assert.ok(existsSync(packagedExe), `Packaged executable missing: ${packagedExe}`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    const connected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('pipe_connect_timeout')), 15_000);
      this.server = createServer((socket) => {
        clearTimeout(timer);
        this.socket = socket;
        const rl = createInterface({ input: socket });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) return;
          let msg;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            return;
          }
          if (typeof msg.id === 'string') {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            this.pending.delete(msg.id);
            if (msg.ok) entry.resolve(msg.result);
            else entry.reject(new Error(msg.error || 'rpc_error'));
          } else if (typeof msg.event === 'string') {
            this.events.push(msg);
            for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
              const w = this.eventWaiters[i];
              if (w.predicate(msg)) {
                this.eventWaiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(msg);
              }
            }
          }
        });
        resolve(socket);
      });
      this.server.listen(this.pipePath);
    });

    this.proc = spawn(
      packagedExe,
      [
        '--test-pipe',
        this.pipePath,
        '--start-hidden',
        '--debounce-ms',
        '30',
        '--poll-ms',
        '60000',
        '--data-dir',
        this.dataDir,
        ...this.extraArgs,
      ],
      {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    this.proc.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });

    await connected;
    const ready = await this.waitForEvent((e) => e.event === 'ready', 15_000);
    return ready.payload;
  }

  waitForEvent(predicate, timeoutMs = 10_000) {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`waitForEvent_timeout (stderr=${this.stderr.slice(-400)})`));
      }, timeoutMs);
      this.eventWaiters.push({ predicate, resolve, timer });
    });
  }

  waitForNewEvent(predicate, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`waitForNewEvent_timeout (stderr=${this.stderr.slice(-400)})`));
      }, timeoutMs);
      this.eventWaiters.push({ predicate, resolve, timer });
    });
  }

  call(cmd, params = {}, timeoutMs = 15_000) {
    const id = String(++this.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc_timeout:${cmd}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.socket.write(JSON.stringify({ id, cmd, params }) + '\n');
    });
  }

  async quitAndWait() {
    if (!this.proc || this.proc.exitCode !== null) return;
    const exitPromise = new Promise((resolve) => this.proc.once('exit', resolve));
    try {
      await this.call('quit');
    } catch {
      // process may already be closing
    }
    await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('quit_timeout')), 10_000)),
    ]);
    this.closePipe();
  }

  closePipe() {
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    try {
      this.server?.close();
    } catch {
      // ignore
    }
    this.socket = null;
    this.server = null;
  }

  forceCleanup() {
    this.closePipe();
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

test('P1-01 · 离线打包产物验证运行时版本、独立工作进程与沙箱渲染器安全边界', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-01-'));
  const app = new PackagedAppHarness(dataDir);
  t.after(async () => {
    app.forceCleanup();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  const ready = await app.launch();
  assert.equal(ready.runtime.electronVersion, '45.8.2');
  assert.equal(ready.runtime.workerState, 'ready');
  assert.ok(ready.runtime.sqliteVersion, 'SQLite version must be reported by utilityProcess');
  assert.equal(ready.runtime.journalMode.toLowerCase(), 'delete');
  assert.ok(ready.runtime.workerPid && ready.runtime.workerPid !== ready.runtime.mainPid);

  const rendererInfo = await app.call('inspectRenderer');
  assert.equal(rendererInfo.hasRequire, false);
  assert.equal(rendererInfo.hasProcess, false);
  assert.equal(rendererInfo.hasBuffer, false);
  assert.equal(rendererInfo.hasTracedeskApi, true);
  assert.equal(rendererInfo.ipcStateOk, true);
  assert.equal(rendererInfo.invalidIdRejected, true);
  assert.ok(rendererInfo.apiMethods.includes('commitDecision'));
  assert.match(rendererInfo.cspMeta, /connect-src 'none'/);
  assert.match(rendererInfo.title, /TraceDesk/);

  const mainPid = ready.runtime.mainPid;
  const workerPid = ready.runtime.workerPid;
  await app.quitAndWait();

  // Explicit quit must terminate BOTH main and utilityProcess worker cleanly.
  await waitUntil(() => !isPidAlive(mainPid) && !isPidAlive(workerPid), 5000);
});

test('P1-02 · 打包客户端完整 P0 九步、销毁窗口后台感知反证、冷重启恢复与单实例锁', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-02-'));
  const fx = createSyntheticFixture('td-p1-02-fx-');
  let app = new PackagedAppHarness(dataDir);
  t.after(() => {
    app.forceCleanup();
    fx.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  const ready = await app.launch();
  const mainPid = ready.runtime.mainPid;

  // Duplicate instance check against the same --data-dir!
  const dupEnv = { ...process.env };
  delete dupEnv.ELECTRON_RUN_AS_NODE;
  const dupEvent = app.waitForNewEvent((e) => e.event === 'second_instance_blocked', 8000);
  const dupOut = execFileSync(
    packagedExe,
    ['--test-duplicate-check', '--start-hidden', '--data-dir', dataDir],
    { env: dupEnv, encoding: 'utf8', timeout: 10_000, windowsHide: true },
  );
  assert.match(dupOut, /duplicate_instance_blocked/);
  await dupEvent;

  // Step 1: Authorize synthetic workspace
  const auth = await app.call('authorizeWorkspace', {
    rootPath: fx.root,
    label: 'P0-Packaged',
    pollIntervalMs: 60_000,
    notificationsEnabled: true,
  });
  const wsId = auth.workspace.workspaceId;
  assert.equal(auth.initialCheck.lastReview.result.timing, 'supported');

  // Step 2: Watch notification detects matcher key change
  const watchUpdate = app.waitForNewEvent(
    (e) =>
      e.event === 'state_updated' &&
      e.payload.reason === 'reconcile:watch' &&
      e.payload.state.workspaces.some(
        (w) => w.workspace.workspaceId === wsId && w.latestReview?.result.comparison === 'recompute',
      ),
    8000,
  );
  fx.publishKey('command+step');
  await watchUpdate;

  // Step 3: Disable notifications -> timer discovers fix
  await app.call('reconfigureWorkspace', {
    workspaceId: wsId,
    notificationsEnabled: false,
    pollIntervalMs: 120,
  });
  const timerUpdate = app.waitForNewEvent(
    (e) =>
      e.event === 'state_updated' &&
      e.payload.reason === 'reconcile:timer' &&
      e.payload.state.workspaces.some(
        (w) => w.workspace.workspaceId === wsId && w.latestReview?.result.comparison === 'aligned',
      ),
    8000,
  );
  fx.publishKey('command');
  await timerUpdate;

  // Re-enable watch for Step 4
  await app.call('reconfigureWorkspace', {
    workspaceId: wsId,
    notificationsEnabled: true,
    pollIntervalMs: 60_000,
  });

  // Step 4: Open then DESTROY BrowserWindow -> inject r5 while window is destroyed -> reopen & locate!
  await app.call('openWindow');
  assert.equal((await app.call('getWindowInfo')).open, true);
  await app.call('destroyWindow');
  assert.equal((await app.call('getWindowInfo')).open, false);

  const conflictUpdate = app.waitForNewEvent(
    (e) =>
      e.event === 'state_updated' &&
      e.payload.state.workspaces.some(
        (w) => w.workspace.workspaceId === wsId && w.latestReview?.result.timing === 'conflict',
      ),
    8000,
  );
  fx.publishRuns(r4, r5);
  await conflictUpdate;

  // Reopen window -> UI renders conflict & evidence inspector traces back to runs.json!
  const uiAfterReopen = await app.call('inspectRenderer');
  assert.equal((await app.call('getWindowInfo')).open, true);
  assert.match(uiAfterReopen.bodyTextSample, /P0-Packaged|同条件冲突|保留反证/);

  const evFile = await app.call('getEvidenceFile', {
    workspaceId: wsId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(evFile.readable, true);
  assert.match(evFile.contentPreview, /"id": "r5"/);

  // Step 5: Half-written manifest -> state unknown, preserves last complete snapshot
  writeFileSync(fx.evidence, '{"schema":1,');
  const halfCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(halfCheck.state, 'unknown');
  assert.equal(halfCheck.lastReview.result.timing, 'conflict');

  // Step 6: Manifest revert (r4 only) -> missing r5 & historicalConflict true
  fx.publishRuns(r4);
  const revertCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(revertCheck.state, 'readable');
  assert.deepEqual(revertCheck.lastReview.result.missing, ['r5']);
  assert.equal(revertCheck.lastReview.result.historicalConflict, true);

  // Step 7-9: Restore r5 -> replace binary with same size & mtime -> add scheduled r6
  fx.publishRuns(r4, r5);
  await app.call('reconcileNow', { workspaceId: wsId });

  const ts = new Date('2026-01-01T00:00:00Z');
  utimesSync(fx.binary, ts, ts);
  const stBefore = statSync(fx.binary);
  fx.writeBinary('demo-C3');
  utimesSync(fx.binary, ts, ts);
  assert.equal(statSync(fx.binary).size, stBefore.size);
  assert.equal(statSync(fx.binary).mtimeMs, stBefore.mtimeMs);

  const replaced = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(replaced.lastReview.result.timing, 'unverified');

  fx.publishRuns(r4, r5, sampleRun('r6', 17, { loaded: sha256('demo-C3'), kind: 'scheduled' }));
  const scheduled = await app.call('reconcileNow', { workspaceId: wsId });
  assert.deepEqual(scheduled.lastReview.result.gaps, ['r6/event-kind']);
  assert.equal(scheduled.lastReview.result.timing, 'unverified');

  const reviewsBeforeQuit = await app.call('listReviews', { workspaceId: wsId });
  assert.ok(reviewsBeforeQuit.length >= 7);

  // Explicit quit, inject real r7 for demo-C3 while completely stopped, then cold-restart!
  await app.quitAndWait();
  await waitUntil(() => !isPidAlive(mainPid), 5000);

  fx.publishRuns(r4, r5, sampleRun('r7', 17, { loaded: sha256('demo-C3') }));

  app = new PackagedAppHarness(dataDir);
  const restarted = await app.launch();
  const wsSummary = restarted.workspaces.find((w) => w.workspace.workspaceId === wsId);
  assert.ok(wsSummary);
  assert.deepEqual(wsSummary.latestReview.result.holds, ['r7']);
  assert.equal(wsSummary.latestReview.result.timing, 'supported');
  const reviewsAfterRestart = await app.call('listReviews', { workspaceId: wsId });
  assert.equal(reviewsAfterRestart.length, reviewsBeforeQuit.length + 1);

  await app.quitAndWait();
});

test('P1-03 · 强杀工作进程恢复、目录离线/恢复、目录联接拒绝与撤权隔离', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-03-'));
  const fx = createSyntheticFixture('td-p1-03-fx-');
  const outside = mkdtempSync(join(tmpdir(), 'td-p1-03-out-'));
  const app = new PackagedAppHarness(dataDir);
  t.after(() => {
    app.forceCleanup();
    fx.dispose();
    rmSync(outside, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  const ready = await app.launch();
  const originalWorkerPid = ready.runtime.workerPid;

  const auth = await app.call('authorizeWorkspace', {
    rootPath: fx.root,
    label: 'Crash-And-Revoke',
    notificationsEnabled: false,
    pollIntervalMs: 60_000,
  });
  const wsId = auth.workspace.workspaceId;

  // Force-kill utilityProcess worker externally -> Main detects crash & auto-recovers new worker!
  const recoveredEvent = app.waitForNewEvent(
    (e) => e.event === 'state_updated' && e.payload.reason === 'worker_recovered',
    12_000,
  );
  const crashedEvent = app.waitForNewEvent(
    (e) => e.event === 'state_updated' && e.payload.reason === 'worker_crashed',
    8_000,
  );
  process.kill(originalWorkerPid, 'SIGKILL');

  const crashState = await crashedEvent;
  assert.equal(crashState.payload.state.runtime.workerState, 'restarting');

  const recState = await recoveredEvent;
  assert.equal(recState.payload.state.runtime.workerState, 'ready');
  assert.notEqual(recState.payload.state.runtime.workerPid, originalWorkerPid);
  assert.ok(recState.payload.state.runtime.workerRestartCount >= 1);

  // Verify recovered worker still reconciles new evidence cleanly with zero data loss
  fx.publishRuns(r4, r5);
  const afterCrashScan = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(afterCrashScan.lastReview.result.timing, 'conflict');

  // Directory offline -> state unknown, preserves last complete snapshot; online -> recovers cleanly
  const offlinePath = fx.root + '.offline';
  renameSync(fx.root, offlinePath);
  const offCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(offCheck.state, 'unknown');
  assert.equal(offCheck.lastReview.result.timing, 'conflict');
  renameSync(offlinePath, fx.root);

  const backCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(backCheck.state, 'readable');
  assert.equal(backCheck.added, false);

  // Replace ReplayDelta dir with NTFS junction -> rejected!
  writeFileSync(join(outside, 'matcher.json'), JSON.stringify({ schema: 1, key: 'command' }));
  rmSync(join(fx.root, 'ReplayDelta'), { recursive: true, force: true });
  symlinkSync(outside, join(fx.root, 'ReplayDelta'), 'junction');
  const juncCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(juncCheck.state, 'unknown');
  assert.match(juncCheck.reason, /symlink_or_junction_rejected/);

  // Revoke workspace (retainSanitized = false) -> stops access & purges local evidence
  const revoked = await app.call('revokeWorkspace', {
    workspaceId: wsId,
    retainSanitized: false,
  });
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.authGeneration, 2);

  const postRevokeEv = await app.call('getEvidenceFile', {
    workspaceId: wsId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(postRevokeEv.readable, false);
  assert.equal(postRevokeEv.reason, 'workspace_revoked');

  const postRevokeScan = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(postRevokeScan.discardedStaleGeneration, true);
  assert.equal((await app.call('listReviews', { workspaceId: wsId })).length, 0);

  await app.quitAndWait();
});

test('P1-04 · 打包产物中验证 Git 换分支、备份门禁、决定前遇新反证拦截与备份恢复', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-04-'));
  const fx = createSyntheticFixture('td-p1-04-git-');
  const app = new PackagedAppHarness(dataDir);
  t.after(() => {
    app.forceCleanup();
    fx.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  const git = (...args) =>
    execFileSync('git', args, { cwd: fx.root, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'TraceDesk P1');
  git('add', '.');
  git('commit', '-m', 'initial');

  await app.launch();
  const auth = await app.call('authorizeWorkspace', {
    rootPath: fx.root,
    label: 'Git-Decision-Repo',
    notificationsEnabled: false,
    pollIntervalMs: 60_000,
  });
  const wsId = auth.workspace.workspaceId;
  const rev1 = auth.initialCheck.lastReview;
  assert.equal(rev1.worktree.isGitRepo, true);
  assert.equal(rev1.worktree.branch, 'main');

  const draftBase = (rev, decVer = 0) => ({
    workspaceId: wsId,
    reviewId: rev.id,
    fingerprint: rev.fingerprint,
    authGeneration: rev.authGeneration,
    worktreeHead: rev.worktree.head,
    worktreeBranch: rev.worktree.branch,
    worktreeStatusDigest: rev.worktree.statusDigest,
    decisionVersion: decVer,
    kind: 'accept',
    owner: '负责人',
    scopeNote: '仅限当前产物与分支',
    rationale: '通过初检',
    expiresAt: '2027-01-31',
  });

  // Formal decision blocked until consistent backup is created & verified
  const blockedNoBackup = await app.call('commitDecision', draftBase(rev1));
  assert.equal(blockedNoBackup.ok, false);
  assert.equal(blockedNoBackup.code, 'backup_required');

  const bk = await app.call('createBackup');
  assert.equal(bk.status.verified, true);
  assert.equal(bk.manifest.integrityCheck, 'ok');

  // Switch Git branch while draft is pending -> commit MUST be rejected with branch diff!
  git('checkout', '-b', 'release-check');
  const blockedBranch = await app.call('commitDecision', draftBase(rev1));
  assert.equal(blockedBranch.ok, false);
  assert.equal(blockedBranch.code, 'worktree_changed');
  assert.equal(blockedBranch.diff.afterBranch, 'release-check');
  assert.ok(blockedBranch.preservedDraft);

  // Rebind to release-check, then inject late counterexample r5 -> commit MUST be rejected!
  const rev2 = blockedBranch.latestReview;
  fx.publishRuns(r4, r5);
  const blockedCounterexample = await app.call('commitDecision', draftBase(rev2));
  assert.equal(blockedCounterexample.ok, false);
  assert.equal(blockedCounterexample.code, 'new_review_detected');
  assert.ok(blockedCounterexample.diff.newFailures.includes('r5'));

  // Commit decision acknowledging r5 conflict -> succeeds & persists opposedRefs!
  const rev3 = blockedCounterexample.latestReview;
  const committed = await app.call('commitDecision', {
    ...draftBase(rev3),
    kind: 'reverify',
    rationale: '发现 r5 提前一步，要求排查记录器并补验',
  });
  assert.equal(committed.ok, true);
  assert.ok(committed.decision.opposedRefs.includes('fail:r5'));

  // Export sanitized handoff request -> zero absolute root paths
  const exported = await app.call('exportHandoffRequest', {
    workspaceId: wsId,
    reviewId: rev3.id,
  });
  assert.equal(exported.markdown.includes(fx.root), false);
  assert.match(exported.markdown, /release-check/);

  // Create verified backup with conflict + decision, simulate DB corruption, cold restore!
  // Restored non-revoked workspace MUST preserve historical conflict & decision WITHOUT auto-granting directory access.
  const bkFull = await app.call('createBackup');
  await app.quitAndWait();
  writeFileSync(join(dataDir, 'tracedesk.sqlite'), 'CORRUPTED_PRIMARY_DB_FOR_P1_04');

  const app2 = new PackagedAppHarness(dataDir);
  t.after(() => app2.forceCleanup());
  const degraded = await app2.launch();
  assert.equal(degraded.runtime.workerState, 'degraded');

  const restored = await app2.call('restoreBackup', {
    backupPath: bkFull.backupPath,
    manifestPath: bkFull.manifestPath,
  });
  assert.equal(restored.ok, true);
  assert.equal((await app2.call('listDecisions', { workspaceId: wsId })).length, 1);
  assert.equal((await app2.call('listReviews', { workspaceId: wsId })).at(-1).result.timing, 'conflict');

  // Verify directory access is DISARMED (reauthRequired = true, live file reads & unpause refused)
  const stRestored = await app2.call('getState');
  const wsRestored = stRestored.workspaces.find((w) => w.workspace.workspaceId === wsId);
  assert.equal(wsRestored.workspace.reauthRequired, true);
  assert.equal(wsRestored.workspace.paused, true);
  const blockedEv = await app2.call('getEvidenceFile', {
    workspaceId: wsId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(blockedEv.readable, false);
  assert.equal(blockedEv.reason, 'reauth_required');
  await assert.rejects(() => app2.call('setPaused', { workspaceId: wsId, paused: false }), /reauth_required/);

  // Explicit user re-authorization re-enables live reads & reconciliation
  const reauthed = await app2.call('reauthorizeWorkspace', { workspaceId: wsId, rootPath: fx.root });
  assert.equal(reauthed.workspace.reauthRequired, false);
  assert.equal(reauthed.initialCheck.state, 'readable');
  const evAfterReauth = await app2.call('getEvidenceFile', {
    workspaceId: wsId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(evAfterReauth.readable, true);

  await app2.quitAndWait();
});

test('P1-05 · 安全与灾难恢复回归：Git filter 防执行、硬链接与未列清单拒绝、篡改备份拦截、损坏库冷恢复及安全熔丝', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-05-'));
  const fx = createSyntheticFixture('td-p1-05-git-');
  const outside = mkdtempSync(join(tmpdir(), 'td-p1-05-out-'));
  let app = new PackagedAppHarness(dataDir);
  t.after(() => {
    app.forceCleanup();
    fx.dispose();
    rmSync(outside, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  // 1. Verify Electron fuse disables ELECTRON_RUN_AS_NODE on packaged TraceDesk.exe
  const fuseCheck = spawn(packagedExe, ['-e', 'console.log("FUSE_OPEN")'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let fuseOut = '';
  fuseCheck.stdout.on('data', (c) => {
    fuseOut += c.toString('utf8');
  });
  await new Promise((r) => setTimeout(r, 800));
  if (fuseCheck.exitCode === null) fuseCheck.kill('SIGKILL');
  assert.equal(fuseOut.includes('FUSE_OPEN'), false);

  // 2. Plant malicious Git filter.clean & filter.process in a real repo
  const marker = join(outside, 'rce_marker.txt');
  const git = (...args) =>
    execFileSync('git', args, { cwd: fx.root, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'sec@example.invalid');
  git('config', 'user.name', 'Sec');
  writeFileSync(join(fx.root, '.gitattributes'), '*.txt filter=evil\n');
  writeFileSync(join(fx.root, 'note.txt'), 'aaaa\n');
  git('add', '.');
  git('commit', '-m', 'init');
  git('config', 'filter.evil.clean', `sh -c "echo pwn > '${marker.replace(/\\/g, '/')}'"`);
  git('config', 'filter.evil.process', `sh -c "echo pwn > '${marker.replace(/\\/g, '/')}'"`);
  writeFileSync(join(fx.root, 'note.txt'), 'bbbb\n'); // same size edit triggers clean filter if not neutralized

  // Add unlisted manifests/*.json and hardlink test target
  mkdirSync(join(fx.root, 'manifests'), { recursive: true });
  writeFileSync(join(fx.root, 'manifests', 'unlisted.json'), '{"secret":true}');
  writeFileSync(join(outside, 'ext_matcher.json'), JSON.stringify({ schema: 1, key: 'command' }));

  await app.launch();
  const auth = await app.call('authorizeWorkspace', {
    rootPath: fx.root,
    label: 'Sec-Regression',
    notificationsEnabled: false,
    pollIntervalMs: 60_000,
  });
  const wsId = auth.workspace.workspaceId;
  assert.equal(existsSync(marker), false, 'Git filter command must NEVER execute during scan');

  // 3. Unlisted manifests/*.json must be rejected
  const unlisted = await app.call('getEvidenceFile', {
    workspaceId: wsId,
    relativePath: 'manifests/unlisted.json',
  });
  assert.equal(unlisted.readable, false);
  assert.equal(unlisted.reason, 'file_not_in_authorized_manifest_scope');

  // 4. NTFS hardlink outside authorized root must be rejected
  rmSync(fx.matcher, { force: true });
  linkSync(join(outside, 'ext_matcher.json'), fx.matcher);
  const hlCheck = await app.call('reconcileNow', { workspaceId: wsId });
  assert.equal(hlCheck.state, 'unknown');
  assert.match(hlCheck.reason, /hardlink_rejected/);
  rmSync(fx.matcher, { force: true });
  fx.publishKey('command');
  assert.equal((await app.call('reconcileNow', { workspaceId: wsId })).state, 'readable');

  // 5. Create valid backup, verify tampered backup fails restore WITHOUT bricking reconciler
  //    AND in-place tampered latest backup re-engages backup_required
  const bkGood = await app.call('createBackup');
  const bkTampered = await app.call('createBackup');
  writeFileSync(bkTampered.backupPath, 'CORRUPTED_BYTES');

  const stAfterTamper = await app.call('getState');
  assert.equal(stAfterTamper.runtime.backup.verified, false);

  const badRestore = await app.call('restoreBackup', {
    backupPath: bkTampered.backupPath,
    manifestPath: bkTampered.manifestPath,
  });
  assert.equal(badRestore.ok, false);
  assert.equal(badRestore.reason, 'backup_sha256_mismatch');
  // Reconciler must still work after failed restore!
  assert.equal((await app.call('reconcileNow', { workspaceId: wsId })).state, 'readable');

  // 6. Quit, CORRUPT tracedesk.sqlite on disk, cold-start -> degraded recovery -> restore from bkGood!
  await app.quitAndWait();
  writeFileSync(join(dataDir, 'tracedesk.sqlite'), 'NOT_A_VALID_SQLITE_DATABASE_HEADER');

  app = new PackagedAppHarness(dataDir);
  const degradedReady = await app.launch();
  assert.equal(degradedReady.runtime.workerState, 'degraded');

  const coldRestored = await app.call('restoreBackup', {
    backupPath: bkGood.backupPath,
    manifestPath: bkGood.manifestPath,
  });
  assert.equal(coldRestored.ok, true);

  const recoveredState = await app.call('getState');
  assert.equal(recoveredState.runtime.workerState, 'ready');
  const recoveredWs = recoveredState.workspaces.find((w) => w.workspace.workspaceId === wsId);
  assert.ok(recoveredWs);
  assert.equal(recoveredWs.workspace.reauthRequired, true);

  await app.quitAndWait();
});

test('P1-06 · 打包产物撤权与旧备份恢复对照：恢复旧备份绝不复活已撤权工作区，且不自动重授目录监听', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-06-'));
  const fxRevFull = createSyntheticFixture('td-p1-06-revfull-');
  const fxRevSan = createSyntheticFixture('td-p1-06-revsan-');
  const fxActive = createSyntheticFixture('td-p1-06-active-');
  const app = new PackagedAppHarness(dataDir);
  t.after(() => {
    app.forceCleanup();
    fxRevFull.dispose();
    fxRevSan.dispose();
    fxActive.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  });

  await app.launch();
  const aFull = await app.call('authorizeWorkspace', {
    rootPath: fxRevFull.root,
    label: 'Revoked-Full',
    notificationsEnabled: true,
    pollIntervalMs: 60_000,
  });
  const aSan = await app.call('authorizeWorkspace', {
    rootPath: fxRevSan.root,
    label: 'Revoked-Sanitized',
    notificationsEnabled: true,
    pollIntervalMs: 60_000,
  });
  const aAct = await app.call('authorizeWorkspace', {
    rootPath: fxActive.root,
    label: 'Never-Revoked',
    notificationsEnabled: true,
    pollIntervalMs: 60_000,
  });

  // Seed conflict in sanitized workspace before backup
  fxRevSan.publishRuns(r4, r5);
  await app.call('reconcileNow', { workspaceId: aSan.workspace.workspaceId });

  // Create pre-revocation backup B1 while ALL 3 workspaces are active
  const bkPreRevoke = await app.call('createBackup');
  assert.equal(bkPreRevoke.status.verified, true);

  // Revoke ws1 (full) and ws2 (retainSanitized = true); keep ws3 active
  await app.call('revokeWorkspace', { workspaceId: aFull.workspace.workspaceId, retainSanitized: false });
  await app.call('revokeWorkspace', { workspaceId: aSan.workspace.workspaceId, retainSanitized: true });

  // Pre-revocation backup must be invalidated after revocation
  const stAfterRevoke = await app.call('getState');
  assert.equal(stAfterRevoke.runtime.backup.verified, false);

  // Restore pre-revocation backup B1!
  const restored = await app.call('restoreBackup', {
    backupPath: bkPreRevoke.backupPath,
    manifestPath: bkPreRevoke.manifestPath,
  });
  assert.equal(restored.ok, true);

  const stAfterRestore = await app.call('getState');
  const wFull = stAfterRestore.workspaces.find((w) => w.workspace.workspaceId === aFull.workspace.workspaceId);
  const wSan = stAfterRestore.workspaces.find((w) => w.workspace.workspaceId === aSan.workspace.workspaceId);
  const wAct = stAfterRestore.workspaces.find((w) => w.workspace.workspaceId === aAct.workspace.workspaceId);

  // 1. Revoked (full) stays permanently revoked & purged
  assert.equal(wFull.workspace.revoked, true);
  assert.equal(wFull.workspace.rootPath, '[revoked]');
  assert.ok(wFull.workspace.authGeneration >= 3);
  assert.equal((await app.call('listReviews', { workspaceId: aFull.workspace.workspaceId })).length, 0);
  const evFull = await app.call('getEvidenceFile', {
    workspaceId: aFull.workspace.workspaceId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(evFull.readable, false);
  assert.equal(evFull.reason, 'workspace_revoked');

  // 2. Revoked (sanitized) stays permanently revoked, runs stripped, evidence read blocked
  assert.equal(wSan.workspace.revoked, true);
  assert.equal(wSan.workspace.retainSanitized, true);
  assert.equal(wSan.workspace.rootPath, '[revoked]');
  const sanRevs = await app.call('listReviews', { workspaceId: aSan.workspace.workspaceId });
  assert.ok(sanRevs.length >= 1);
  assert.equal(sanRevs.every((r) => r.sanitizedOnly && r.frame.runs.length === 0), true);
  const evSan = await app.call('getEvidenceFile', {
    workspaceId: aSan.workspace.workspaceId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(evSan.readable, false);
  assert.equal(evSan.reason, 'workspace_revoked');

  // 3. Never-revoked workspace enters disarmed reauth_required (0 watchers, live read blocked)
  assert.equal(wAct.workspace.revoked, false);
  assert.equal(wAct.workspace.reauthRequired, true);
  assert.equal(wAct.workspace.paused, true);
  const evAct = await app.call('getEvidenceFile', {
    workspaceId: aAct.workspace.workspaceId,
    relativePath: 'Genesis/runs.json',
  });
  assert.equal(evAct.readable, false);
  assert.equal(evAct.reason, 'reauth_required');

  // Mutate ALL THREE directories and wait -> ZERO auto-watch events or new snapshots must occur!
  const checksFullBefore = (await app.call('listChecks', { workspaceId: aFull.workspace.workspaceId })).length;
  const checksActBefore = (await app.call('listChecks', { workspaceId: aAct.workspace.workspaceId })).length;
  fxRevFull.publishRuns(r4, r5);
  fxRevSan.publishRuns(r4);
  fxActive.publishRuns(r4, r5);
  await new Promise((r) => setTimeout(r, 450));

  assert.equal((await app.call('listChecks', { workspaceId: aFull.workspace.workspaceId })).length, checksFullBefore);
  assert.equal((await app.call('listChecks', { workspaceId: aAct.workspace.workspaceId })).length, checksActBefore);

  // Attempting to reauthorize revoked workspaces MUST fail; reauthorizing never-revoked workspace succeeds & detects mutation!
  await assert.rejects(
    () => app.call('reauthorizeWorkspace', { workspaceId: aFull.workspace.workspaceId, rootPath: fxRevFull.root }),
    /workspace_revoked/,
  );
  await assert.rejects(
    () => app.call('reauthorizeWorkspace', { workspaceId: aSan.workspace.workspaceId, rootPath: fxRevSan.root }),
    /workspace_revoked/,
  );

  const reauthed = await app.call('reauthorizeWorkspace', {
    workspaceId: aAct.workspace.workspaceId,
    rootPath: fxActive.root,
  });
  assert.equal(reauthed.workspace.reauthRequired, false);
  assert.equal(reauthed.initialCheck.state, 'readable');
  assert.equal(reauthed.initialCheck.lastReview.result.timing, 'conflict');

  await app.quitAndWait();
});

test('P1-07 · 正式发布产物剥离 test-control.js、启用安全熔丝且可正常冷启动落库', async (t) => {
  assert.ok(existsSync(productionExe), `Production exe missing: ${productionExe}`);
  assert.ok(existsSync(productionAsar), `Production asar missing: ${productionAsar}`);

  // 1. Parse ASAR header and prove dist/main/test-control.js is ABSENT from production release!
  const asarBuf = readFileSync(productionAsar);
  const headerSize = asarBuf.readUInt32LE(12);
  const headerJson = JSON.parse(asarBuf.subarray(16, 16 + headerSize).toString('utf8'));
  const mainFiles = Object.keys(headerJson?.files?.dist?.files?.main?.files ?? {});
  assert.equal(mainFiles.includes('test-control.js'), false, 'Production app.asar MUST NOT contain test-control.js');
  assert.equal(mainFiles.includes('index.js'), true);

  // 2. Verify Electron fuse blocks ELECTRON_RUN_AS_NODE on production TraceDesk.exe
  const fuseProc = spawn(productionExe, ['-e', 'console.log("PROD_FUSE_OPEN")'], {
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
  assert.equal(fuseOut.includes('PROD_FUSE_OPEN'), false);

  // 3. Verify --test-pipe is ignored by production TraceDesk.exe AND SQLite initializes cleanly
  const dataDir = mkdtempSync(join(tmpdir(), 'td-p1-07-prod-'));
  const pipePath = `\\\\.\\pipe\\tracedesk-prod-neg-${randomUUID()}`;
  let pipeConnected = false;
  const srv = createServer((sock) => {
    pipeConnected = true;
    sock.destroy();
  });
  await new Promise((resolve) => srv.listen(pipePath, resolve));

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const prodProc = spawn(
    productionExe,
    ['--start-hidden', '--data-dir', dataDir, '--test-pipe', pipePath],
    { env, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true },
  );
  t.after(async () => {
    try {
      srv.close();
    } catch {
      // ignore
    }
    if (prodProc.exitCode === null) {
      const exited = new Promise((resolve) => prodProc.once('exit', resolve));
      try {
        execFileSync('taskkill', ['/PID', String(prodProc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
    await new Promise((r) => setTimeout(r, 250));
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  });

  await waitUntil(() => existsSync(join(dataDir, 'tracedesk.sqlite')), 10_000, 100);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(pipeConnected, false, 'Production TraceDesk.exe MUST ignore --test-pipe');
});
