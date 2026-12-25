import { randomUUID } from 'node:crypto';
import { utilityProcess, type UtilityProcess } from 'electron';
import {
  EVALUATOR_VERSION,
  SCHEMA_VERSION,
  type AppStatePayload,
  type BackupStatus,
  type RuntimeHealth,
  type WorkspaceSummary,
} from '../core/types.js';
import type {
  WorkerEvent,
  WorkerInitParams,
  WorkerMethod,
  WorkerMethodMap,
  WorkerReadyPayload,
  WorkerRequest,
  WorkerResponse,
} from '../worker/protocol.js';

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

const MAX_CRASHES_PER_MINUTE = 5;

export class WorkerHost {
  private readonly workerEntryPath: string;
  readonly initParams: WorkerInitParams;
  private readonly onStateUpdate: (state: AppStatePayload, reason: string) => void;
  private readonly isWindowOpen: () => boolean;

  private proc: UtilityProcess | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private crashTimestamps: number[] = [];
  private restartTimer?: NodeJS.Timeout;
  private stopping = false;
  private spawnChain: Promise<void> = Promise.resolve();
  private spawnSeq = 0;

  private workerPid: number | null = null;
  private sqliteVersion: string | null = null;
  private journalMode: string | null = null;
  private workerState: RuntimeHealth['workerState'] = 'starting';
  private workerRestartCount = 0;
  private workerLastError: string | null = null;

  private backupStatus: BackupStatus = {
    verified: false,
    lastVerifiedAt: null,
    lastBackupPath: null,
    lastManifestPath: null,
    lastBackupSha256: null,
  };
  private cachedWorkspaces: WorkspaceSummary[] = [];

  constructor(options: {
    workerEntryPath: string;
    initParams: WorkerInitParams;
    onStateUpdate: (state: AppStatePayload, reason: string) => void;
    isWindowOpen: () => boolean;
  }) {
    this.workerEntryPath = options.workerEntryPath;
    this.initParams = options.initParams;
    this.onStateUpdate = options.onStateUpdate;
    this.isWindowOpen = options.isWindowOpen;
  }

  getRuntimeHealth(): RuntimeHealth {
    return {
      appVersion: this.initParams.appVersion,
      electronVersion: process.versions.electron ?? null,
      nodeVersion: process.versions.node,
      chromeVersion: process.versions.chrome ?? null,
      sqliteVersion: this.sqliteVersion,
      journalMode: this.journalMode,
      evaluatorVersion: EVALUATOR_VERSION,
      schemaVersion: SCHEMA_VERSION,
      mainPid: process.pid,
      workerPid: this.workerPid,
      workerState: this.workerState,
      workerRestartCount: this.workerRestartCount,
      workerLastError: this.workerLastError,
      windowOpen: this.isWindowOpen(),
      backup: this.backupStatus,
    };
  }

  getCachedState(): AppStatePayload {
    return {
      runtime: this.getRuntimeHealth(),
      workspaces: this.cachedWorkspaces,
    };
  }

  private cancelRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  private async terminateExistingChild(): Promise<void> {
    const oldChild = this.proc;
    this.proc = null;
    this.workerPid = null;
    this.rejectAllPending(new Error('worker_replaced'));
    if (!oldChild) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(fallback);
        resolve();
      };
      const fallback = setTimeout(() => {
        finish();
      }, 2000);
      oldChild.once('exit', finish);
      try {
        oldChild.kill();
      } catch {
        finish();
      }
    });
  }

  private enqueueSpawn(isRestart: boolean): Promise<void> {
    this.cancelRestartTimer();
    const next = this.spawnChain
      .catch(() => {})
      .then(() => this.spawnAndInitLocked(isRestart));
    this.spawnChain = next;
    return next;
  }

  async start(): Promise<void> {
    if (this.stopping) return;
    await this.enqueueSpawn(false);
  }

  async restartManual(): Promise<void> {
    if (this.stopping) return;
    // Cancel any scheduled crash-backoff restart FIRST to prevent dual-worker races (fixes STOP-SHIP-2).
    this.cancelRestartTimer();
    this.crashTimestamps = [];
    this.workerLastError = null;
    await this.enqueueSpawn(true);
  }

  applyReadyPayload(ready: WorkerReadyPayload, reason: string): void {
    this.workerPid = ready.pid;
    this.sqliteVersion = ready.sqliteVersion;
    this.journalMode = ready.journalMode;
    this.backupStatus = ready.backup;
    this.cachedWorkspaces = ready.workspaces;
    this.workerState = 'ready';
    this.workerLastError = null;
    this.onStateUpdate(this.getCachedState(), reason);
  }

  private async spawnAndInitLocked(isRestart: boolean): Promise<void> {
    if (this.stopping) return;
    this.cancelRestartTimer();
    const mySeq = ++this.spawnSeq;

    // Guarantee previous worker has fully exited before spawning replacement (strict single-writer).
    await this.terminateExistingChild();
    if (this.stopping || mySeq !== this.spawnSeq) return;

    this.workerState = isRestart ? 'restarting' : 'starting';
    this.workerPid = null;
    this.onStateUpdate(this.getCachedState(), isRestart ? 'worker_restarting' : 'worker_starting');

    const child = utilityProcess.fork(this.workerEntryPath, [], {
      serviceName: 'tracedesk-worker',
      stdio: 'pipe',
    });
    // Continuously drain child stdout/stderr pipes so Windows pipe buffers can never stall the worker process.
    child.stdout?.resume();
    child.stderr?.resume();
    this.proc = child;

    child.on('message', (data: unknown) => {
      if (this.proc !== child) return;
      if (typeof data === 'object' && data !== null && typeof (data as { id?: unknown }).id === 'string') {
        const resp = data as WorkerResponse;
        const call = this.pending.get(resp.id);
        if (!call) return;
        this.pending.delete(resp.id);
        clearTimeout(call.timer);
        if (resp.ok) {
          call.resolve(resp.result);
        } else {
          call.reject(new Error(resp.error || 'worker_error'));
        }
        return;
      }

      const maybeEvent = data as Partial<WorkerEvent>;
      if (maybeEvent.event === 'state_changed' && maybeEvent.payload) {
        this.backupStatus = maybeEvent.payload.backup;
        this.cachedWorkspaces = maybeEvent.payload.workspaces;
        this.onStateUpdate(this.getCachedState(), maybeEvent.payload.reason);
      }
    });

    child.on('exit', (code: number) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.workerPid = null;
      this.rejectAllPending(new Error(`worker_exited:${code}`));

      if (this.stopping) return;

      const now = Date.now();
      this.crashTimestamps = this.crashTimestamps.filter((t) => now - t < 60_000);
      this.crashTimestamps.push(now);
      this.workerRestartCount += 1;
      this.workerLastError = `工作进程意外退出 (code=${code})，当前状态暂标未知，正从最近完整事务恢复`;

      if (this.crashTimestamps.length > MAX_CRASHES_PER_MINUTE) {
        this.workerState = 'degraded';
        this.workerLastError = `工作进程 1 分钟内连续崩溃超过 ${MAX_CRASHES_PER_MINUTE} 次，已停止自动重启，请人工检查后重启`;
        this.onStateUpdate(this.getCachedState(), 'worker_degraded');
        return;
      }

      this.workerState = 'restarting';
      this.onStateUpdate(this.getCachedState(), 'worker_crashed');

      const scheduledSeq = this.spawnSeq;
      const delayMs = Math.min(250 * this.crashTimestamps.length, 1500);
      this.cancelRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (this.stopping || scheduledSeq !== this.spawnSeq) return;
        void this.enqueueSpawn(true);
      }, delayMs);
    });

    try {
      const ready = await this.call('init', this.initParams, 15_000);
      if (this.proc !== child || mySeq !== this.spawnSeq) return;
      this.applyReadyPayload(ready, isRestart ? 'worker_recovered' : 'worker_ready');
    } catch (err) {
      if (this.proc !== child || mySeq !== this.spawnSeq) return;
      // Stay alive in degraded recovery mode so the UI can list/verify/restore backups (fixes STOP-SHIP-3).
      const msg = err instanceof Error ? err.message : String(err);
      this.workerState = 'degraded';
      this.workerLastError = `数据库初始化失败（可能已损坏）：${msg}。请从已验证备份恢复后继续。`;
      this.workerPid = child.pid ?? null;
      this.onStateUpdate(this.getCachedState(), 'worker_init_failed');
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.reject(err);
    }
  }

  async call<M extends WorkerMethod>(
    method: M,
    params: WorkerMethodMap[M]['params'],
    timeoutMs = 15_000,
  ): Promise<WorkerMethodMap[M]['result']> {
    if (!this.proc) {
      throw new Error(`worker_unavailable:${this.workerState}`);
    }
    const id = randomUUID();
    const req: WorkerRequest<M> = { id, method, params };
    return new Promise<WorkerMethodMap[M]['result']>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`worker_rpc_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as WorkerMethodMap[M]['result']),
        reject,
        timer,
      });
      this.proc!.postMessage(req);
    });
  }

  async restoreBackup(
    backupPath: string,
    manifestPath: string,
  ): Promise<WorkerMethodMap['restoreBackup']['result']> {
    const res = await this.call('restoreBackup', { backupPath, manifestPath }, 120_000);
    if (res.ok) {
      this.applyReadyPayload(res.ready, 'backup_restored');
    }
    return res;
  }

  async refreshState(): Promise<AppStatePayload> {
    if (this.workerState === 'ready' && this.proc) {
      const state = await this.call('getState', undefined);
      this.backupStatus = state.backup;
      this.cachedWorkspaces = state.workspaces;
    }
    return this.getCachedState();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.cancelRestartTimer();
    this.spawnSeq += 1;
    const child = this.proc;
    if (!child) return;

    await new Promise<void>((resolve) => {
      const killFallback = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 2500);

      child.once('exit', () => {
        clearTimeout(killFallback);
        resolve();
      });

      this.call('shutdown', undefined, 2000).catch(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
    });

    this.proc = null;
    this.workerPid = null;
    this.rejectAllPending(new Error('worker_shutdown'));
  }
}
