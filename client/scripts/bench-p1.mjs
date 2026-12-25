import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createSyntheticFixture, sampleRun } from '../dist/core/fixture.js';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const packagedExe = join(clientDir, 'out', 'test-build', 'TraceDesk-win32-x64', 'TraceDesk.exe');

function getNumArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    const n = Number(process.argv[idx + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

const idleSeconds = getNumArg('--idle-seconds', 15);
const sampleIntervalSeconds = getNumArg('--sample-interval', 60);
const totalFiles = getNumArg('--files', 10_000);
const totalManifests = getNumArg('--manifests', 100);
const notifyTrials = getNumArg('--trials', 10);

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function populateBenchmarkWorktree(label, fileCount, manifestCount) {
  const fx = createSyntheticFixture(`td-bench-${label}-`);
  const srcRoot = join(fx.root, 'src');
  const buckets = 20;
  for (let b = 0; b < buckets; b++) {
    mkdirSync(join(srcRoot, `mod_${b}`), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    const dir = join(srcRoot, `mod_${i % buckets}`);
    writeFileSync(join(dir, `file_${i}.txt`), `synthetic file ${i} in ${label}\n`);
  }

  const manifestsDir = join(fx.root, 'manifests');
  mkdirSync(manifestsDir, { recursive: true });
  const listed = [];
  for (let m = 0; m < manifestCount; m++) {
    const rel = `manifests/m_${String(m).padStart(3, '0')}.json`;
    writeFileSync(
      join(fx.root, rel),
      JSON.stringify({ schema: 1, id: `m-${m}`, claim: 'delay-v1', ok: true }),
    );
    listed.push(rel);
  }
  writeFileSync(
    join(manifestsDir, 'index.json'),
    JSON.stringify({ schema: 1, files: listed }),
  );

  const git = (...args) =>
    execFileSync('git', args, { cwd: fx.root, encoding: 'utf8', windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.email', 'bench@example.invalid');
  git('config', 'user.name', 'TraceDesk Bench');
  git('add', '.');
  git('commit', '-q', '-m', `bench fixture ${label}`);
  return fx;
}

function sampleWindowsProcessTree(rootPid) {
  if (process.platform !== 'win32') return null;
  const script = `
    $root = ${rootPid};
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name;
    $pids = New-Object System.Collections.Generic.HashSet[int];
    [void]$pids.Add($root);
    $changed = $true;
    while ($changed) {
      $changed = $false;
      foreach ($p in $all) {
        if ($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)) {
          [void]$pids.Add([int]$p.ProcessId);
          $changed = $true;
        }
      }
    }
    $procs = Get-Process -Id @($pids) -ErrorAction SilentlyContinue;
    $privateBytes = ($procs | Measure-Object -Property PrivateMemorySize64 -Sum).Sum;
    $workingSet = ($procs | Measure-Object -Property WorkingSet64 -Sum).Sum;
    $cpuSeconds = ($procs | Measure-Object -Property CPU -Sum).Sum;
    $handles = ($procs | Measure-Object -Property HandleCount -Sum).Sum;
    [pscustomobject]@{
      processCount = $procs.Count;
      privateMiB = [math]::Round($privateBytes / 1MB, 2);
      workingSetMiB = [math]::Round($workingSet / 1MB, 2);
      cpuSeconds = [math]::Round($cpuSeconds, 4);
      handleCount = [int]$handles;
    } | ConvertTo-Json -Compress
  `;
  const raw = execFileSync('pwsh', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  return JSON.parse(raw);
}

async function runBenchmark() {
  if (!existsSync(packagedExe)) {
    throw new Error(`Packaged executable not found at ${packagedExe}. Run npm run package first.`);
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'td-bench-data-'));
  const tFixtureStart = performance.now();
  const wt1 = populateBenchmarkWorktree('wt1', Math.floor(totalFiles / 2), Math.floor(totalManifests / 2));
  const wt2 = populateBenchmarkWorktree('wt2', Math.ceil(totalFiles / 2), Math.ceil(totalManifests / 2));
  const fixtureBuildMs = Math.round(performance.now() - tFixtureStart);

  const pipePath = `\\\\.\\pipe\\tracedesk-bench-${randomUUID()}`;
  let socket = null;
  const pending = new Map();
  const waiters = [];
  let seq = 0;

  const server = createServer((sock) => {
    socket = sock;
    const rl = createInterface({ input: sock });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      const msg = JSON.parse(trimmed);
      if (typeof msg.id === 'string') {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error));
      } else if (typeof msg.event === 'string') {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(msg);
          }
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(pipePath, resolve));

  const call = (cmd, params = {}) =>
    new Promise((resolve, reject) => {
      const id = String(++seq);
      pending.set(id, { resolve, reject });
      socket.write(JSON.stringify({ id, cmd, params }) + '\n');
    });

  const waitEvent = (pred, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('bench_event_timeout')), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const tLaunch = performance.now();
  const readyPromise = waitEvent((e) => e.event === 'ready', 20_000);
  const proc = spawn(
    packagedExe,
    ['--test-pipe', pipePath, '--start-hidden', '--debounce-ms', '250', '--poll-ms', '60000', '--data-dir', dataDir],
    { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  proc.stderr?.resume();

  try {
    const readyEv = await readyPromise;
    const coldStartMs = Math.round(performance.now() - tLaunch);
    const mainPid = readyEv.payload.runtime.mainPid;

    // Initial full reconciliation of both worktrees (10,000 files + 100 manifests)
    const tAuth1 = performance.now();
    const a1 = await call('authorizeWorkspace', { rootPath: wt1.root, label: 'bench-wt1' });
    const auth1Ms = Math.round(performance.now() - tAuth1);

    const tAuth2 = performance.now();
    const a2 = await call('authorizeWorkspace', { rootPath: wt2.root, label: 'bench-wt2' });
    const auth2Ms = Math.round(performance.now() - tAuth2);

    const ws1Id = a1.workspace.workspaceId;
    const ws2Id = a2.workspace.workspaceId;

    // Warm full reconciliation time across both worktrees
    const tFull = performance.now();
    await call('reconcileNow', { workspaceId: ws1Id });
    await call('reconcileNow', { workspaceId: ws2Id });
    const fullReconcileBothMs = Math.round(performance.now() - tFull);

    // Notification-to-visible latency (10 trials with production 250ms debounce)
    const notifyLatenciesMs = [];
    for (let i = 0; i < notifyTrials; i++) {
      const runId = `bench_r_${i}`;
      const waited = waitEvent(
        (e) =>
          e.event === 'state_updated' &&
          e.payload.reason === 'reconcile:watch' &&
          e.payload.state.workspaces.some(
            (w) =>
              w.workspace.workspaceId === ws1Id &&
              w.latestReview?.frame.runs.some((r) => r.id === runId),
          ),
        8000,
      );
      const t0 = performance.now();
      wt1.publishRuns(sampleRun('r4', 17), sampleRun(runId, 17));
      await waited;
      notifyLatenciesMs.push(Math.round(performance.now() - t0));
    }

    // Burst save coalescing (20 rapid saves -> should coalesce into 1-2 watch scans, zero runaway)
    const checksBeforeBurst = (await call('listChecks', { workspaceId: ws1Id, limit: 200 })).length;
    const burstDone = waitEvent(
      (e) =>
        e.event === 'state_updated' &&
        e.payload.state.workspaces.some(
          (w) =>
            w.workspace.workspaceId === ws1Id &&
            w.latestReview?.frame.runs.some((r) => r.id === 'burst_19'),
        ),
      8000,
    );
    const tBurst = performance.now();
    for (let i = 0; i < 20; i++) {
      wt1.publishRuns(sampleRun('r4', 17), sampleRun(`burst_${i}`, 17));
    }
    await burstDone;
    const burstDrainMs = Math.round(performance.now() - tBurst);
    await new Promise((r) => setTimeout(r, 400));
    const checksAfterBurst = (await call('listChecks', { workspaceId: ws1Id, limit: 200 })).length;

    // Notification-disabled recovery within one timer cycle (500ms)
    await call('reconfigureWorkspace', {
      workspaceId: ws2Id,
      notificationsEnabled: false,
      pollIntervalMs: 500,
    });
    const timerWait = waitEvent(
      (e) =>
        e.event === 'state_updated' &&
        e.payload.reason === 'reconcile:timer' &&
        e.payload.state.workspaces.some(
          (w) =>
            w.workspace.workspaceId === ws2Id &&
            w.latestReview?.frame.runs.some((r) => r.id === 'timer_r1'),
        ),
      5000,
    );
    const tTimer = performance.now();
    wt2.publishRuns(sampleRun('r4', 17), sampleRun('timer_r1', 17));
    await timerWait;
    const timerRecoveryMs = Math.round(performance.now() - tTimer);
    await call('reconfigureWorkspace', {
      workspaceId: ws2Id,
      notificationsEnabled: true,
      pollIntervalMs: 60_000,
    });

    // Headless tray idle measurement (window destroyed -> 0 open windows) with periodic time-series sampling
    await call('destroyWindow');
    const winInfo = await call('getWindowInfo');
    const samples = [];
    const tIdle0 = performance.now();
    const memStart = sampleWindowsProcessTree(mainPid);
    if (memStart) samples.push({ elapsedSec: 0, ...memStart });

    const stepSec = Math.min(sampleIntervalSeconds, idleSeconds);
    let slept = 0;
    while (slept < idleSeconds) {
      const nextChunk = Math.min(stepSec, idleSeconds - slept);
      await new Promise((r) => setTimeout(r, nextChunk * 1000));
      slept += nextChunk;
      const snap = sampleWindowsProcessTree(mainPid);
      if (snap) {
        samples.push({
          elapsedSec: Number(((performance.now() - tIdle0) / 1000).toFixed(1)),
          ...snap,
        });
      }
    }
    const elapsedIdleSec = (performance.now() - tIdle0) / 1000;
    const memEnd = samples.at(-1) ?? memStart;

    const privateSeries = samples.map((s) => s.privateMiB);
    const maxPrivateMiB = privateSeries.length ? Math.max(...privateSeries) : null;
    const minPrivateMiB = privateSeries.length ? Math.min(...privateSeries) : null;
    const avgPrivateMiB = privateSeries.length
      ? Number((privateSeries.reduce((a, b) => a + b, 0) / privateSeries.length).toFixed(2))
      : null;

    const idleCpuSingleCorePct =
      memStart && memEnd
        ? Number((((memEnd.cpuSeconds - memStart.cpuSeconds) / elapsedIdleSec) * 100).toFixed(2))
        : null;

    // Post-soak liveness check: verify watcher is STILL responsive after idle soak!
    const postSoakWait = waitEvent(
      (e) =>
        e.event === 'state_updated' &&
        e.payload.reason === 'reconcile:watch' &&
        e.payload.state.workspaces.some(
          (w) =>
            w.workspace.workspaceId === ws1Id &&
            w.latestReview?.frame.runs.some((r) => r.id === 'post_soak_r1'),
        ),
      8000,
    );
    const tPostSoak = performance.now();
    wt1.publishRuns(sampleRun('r4', 17), sampleRun('post_soak_r1', 17));
    await postSoakWait;
    const postSoakNotifyMs = Math.round(performance.now() - tPostSoak);

    await call('quit');
    await new Promise((resolve) => proc.once('exit', resolve));

    const report = {
      note: 'P1 synthetic benchmark (empirical measurement on current Windows machine)',
      machine: {
        platform: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model ?? 'unknown',
        logicalCores: cpus().length,
        totalRamGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      },
      runtime: {
        electron: readyEv.payload.runtime.electronVersion,
        node: readyEv.payload.runtime.nodeVersion,
        sqlite: readyEv.payload.runtime.sqliteVersion,
        journalMode: readyEv.payload.runtime.journalMode,
      },
      fixture: {
        worktrees: 2,
        totalFiles,
        totalManifests,
        fixtureBuildMs,
      },
      timings: {
        coldStartMs,
        initialReconcileWt1Ms: auth1Ms,
        initialReconcileWt2Ms: auth2Ms,
        warmFullReconcileBothMs: fullReconcileBothMs,
        notifyP50Ms: percentile(notifyLatenciesMs, 50),
        notifyP95Ms: percentile(notifyLatenciesMs, 95),
        notifyMaxMs: Math.max(...notifyLatenciesMs),
        burst20SavesDrainMs: burstDrainMs,
        burst20SavesCoalescedChecks: checksAfterBurst - checksBeforeBurst,
        timerRecoveryWith500msPollMs: timerRecoveryMs,
        postSoakNotifyMs,
      },
      headlessTrayIdle: {
        windowOpen: winInfo.open,
        sampledSeconds: Number(elapsedIdleSec.toFixed(1)),
        sampleCount: samples.length,
        processCount: memEnd?.processCount ?? null,
        privateMemoryStartMiB: memStart?.privateMiB ?? null,
        privateMemoryEndMiB: memEnd?.privateMiB ?? null,
        privateMemoryMinMiB: minPrivateMiB,
        privateMemoryAvgMiB: avgPrivateMiB,
        privateMemoryMaxMiB: maxPrivateMiB,
        workingSetEndMiB: memEnd?.workingSetMiB ?? null,
        handleCountStart: memStart?.handleCount ?? null,
        handleCountEnd: memEnd?.handleCount ?? null,
        avgCpuPctOfOneCore: idleCpuSingleCorePct,
        budgetComparison: {
          privateMemEndUnder200MiB: memEnd ? memEnd.privateMiB < 200 : null,
          privateMemMaxUnder200MiB: maxPrivateMiB !== null ? maxPrivateMiB < 200 : null,
          avgCpuUnder1PctOneCore: idleCpuSingleCorePct !== null ? idleCpuSingleCorePct < 1.0 : null,
          notifyP95Under2000ms: percentile(notifyLatenciesMs, 95) < 2000,
          postSoakWatcherAlive: postSoakNotifyMs < 2000,
        },
        samples,
      },
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    try {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    try {
      socket?.destroy();
      server.close();
    } catch {
      // ignore
    }
    wt1.dispose();
    wt2.dispose();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
}

await runBenchmark();
