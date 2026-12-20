import { createConnection, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { app, type BrowserWindow } from 'electron';
import { validateDraftPayload } from './ipc.js';
import type { WorkerHost } from './worker-host.js';

export type TestControlContext = {
  worker: WorkerHost;
  openWindow: () => Promise<BrowserWindow>;
  destroyWindow: () => void;
  getWindow: () => BrowserWindow | null;
  getTrayTooltip: () => string;
  getDuplicateBlockedCount: () => number;
  explicitQuit: () => Promise<void>;
};

export type TestControlBridge = {
  emit: (event: string, payload: unknown) => void;
  close: () => void;
};

/**
 * Local OS named-pipe test control bridge (zero TCP/HTTP ports).
 * Active ONLY when both `--test-pipe <pipeName>` and `--data-dir <dir>` are supplied on CLI.
 */
export function attachTestControl(
  pipePath: string,
  ctx: TestControlContext,
): Promise<TestControlBridge> {
  return new Promise((resolve, reject) => {
    const socket: Socket = createConnection(pipePath);
    let settled = false;

    const writeLine = (obj: unknown): void => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(JSON.stringify(obj) + '\n');
      } catch {
        // socket closing
      }
    };

    socket.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    socket.once('connect', () => {
      settled = true;
      const rl = createInterface({ input: socket, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let req: { id?: string; cmd?: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(trimmed);
        } catch (err) {
          writeLine({ id: null, ok: false, error: `invalid_json:${String(err)}` });
          return;
        }

        const id = typeof req.id === 'string' ? req.id : null;
        const cmd = typeof req.cmd === 'string' ? req.cmd : '';
        const p = req.params ?? {};

        void (async () => {
          try {
            const result = await handleCmd(ctx, cmd, p);
            writeLine({ id, ok: true, result });
          } catch (err) {
            writeLine({
              id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
      });

      resolve({
        emit(event: string, payload: unknown) {
          writeLine({ event, payload });
        },
        close() {
          try {
            socket.end();
          } catch {
            // ignore
          }
        },
      });
    });
  });
}

async function handleCmd(
  ctx: TestControlContext,
  cmd: string,
  p: Record<string, unknown>,
): Promise<unknown> {
  switch (cmd) {
    case 'getState':
      return ctx.worker.refreshState();

    case 'getCachedState':
      return ctx.worker.getCachedState();

    case 'getWindowInfo': {
      const win = ctx.getWindow();
      return {
        open: Boolean(win && !win.isDestroyed()),
        trayTooltip: ctx.getTrayTooltip(),
        duplicateBlockedCount: ctx.getDuplicateBlockedCount(),
      };
    }

    case 'openWindow': {
      await ctx.openWindow();
      return { open: true };
    }

    case 'destroyWindow': {
      ctx.destroyWindow();
      return { open: false };
    }

    case 'inspectRenderer': {
      const win = await ctx.openWindow();
      const info = await win.webContents.executeJavaScript(
        `(async () => {
          let ipcStateOk = false;
          let invalidIdRejected = false;
          try {
            const st = await window.tracedesk.getState();
            ipcStateOk = Boolean(st && st.runtime && st.runtime.electronVersion);
          } catch {}
          try {
            await window.tracedesk.reconcileNow('../bad-id');
          } catch (err) {
            invalidIdRejected = String(err).includes('invalid_workspace_id');
          }
          return {
            hasRequire: typeof window.require !== 'undefined',
            hasProcess: typeof window.process !== 'undefined',
            hasBuffer: typeof window.Buffer !== 'undefined',
            hasTracedeskApi: typeof window.tracedesk === 'object' && window.tracedesk !== null,
            apiMethods: window.tracedesk ? Object.keys(window.tracedesk).sort() : [],
            ipcStateOk,
            invalidIdRejected,
            title: document.title,
            cspMeta: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || null,
            bodyTextSample: (document.body.innerText || '').slice(0, 2000),
          };
        })()`,
        true,
      );
      return info;
    }

    case 'getProcessMetrics': {
      return {
        mainPid: process.pid,
        workerPid: ctx.worker.getRuntimeHealth().workerPid,
        metrics: app.getAppMetrics(),
      };
    }

    case 'authorizeWorkspace':
      return ctx.worker.call('authorizeWorkspace', {
        rootPath: String(p.rootPath),
        label: typeof p.label === 'string' ? p.label : undefined,
        pollIntervalMs: typeof p.pollIntervalMs === 'number' ? p.pollIntervalMs : undefined,
        notificationsEnabled:
          typeof p.notificationsEnabled === 'boolean' ? p.notificationsEnabled : undefined,
      });

    case 'reauthorizeWorkspace':
      return ctx.worker.call('reauthorizeWorkspace', {
        workspaceId: String(p.workspaceId),
        rootPath: String(p.rootPath),
      });

    case 'reconcileNow':
      return ctx.worker.call('reconcileNow', { workspaceId: String(p.workspaceId) });

    case 'reconfigureWorkspace':
      return ctx.worker.call('reconfigureWorkspace', {
        workspaceId: String(p.workspaceId),
        pollIntervalMs: typeof p.pollIntervalMs === 'number' ? p.pollIntervalMs : undefined,
        notificationsEnabled:
          typeof p.notificationsEnabled === 'boolean' ? p.notificationsEnabled : undefined,
      });

    case 'setPaused':
      return ctx.worker.call('setPaused', {
        workspaceId: String(p.workspaceId),
        paused: Boolean(p.paused),
      });

    case 'revokeWorkspace':
      return ctx.worker.call('revokeWorkspace', {
        workspaceId: String(p.workspaceId),
        retainSanitized: Boolean(p.retainSanitized),
      });

    case 'listReviews':
      return ctx.worker.call('listReviews', { workspaceId: String(p.workspaceId) });

    case 'diffReviews':
      return ctx.worker.call('diffReviews', {
        workspaceId: String(p.workspaceId),
        beforeId: p.beforeId === null || p.beforeId === undefined ? null : Number(p.beforeId),
        afterId: Number(p.afterId),
      });

    case 'listChecks':
      return ctx.worker.call('listChecks', {
        workspaceId: String(p.workspaceId),
        limit: typeof p.limit === 'number' ? p.limit : 100,
      });

    case 'listDecisions':
      return ctx.worker.call('listDecisions', { workspaceId: String(p.workspaceId) });

    case 'getEvidenceFile':
      return ctx.worker.call('getEvidenceFile', {
        workspaceId: String(p.workspaceId),
        relativePath: String(p.relativePath),
      });

    case 'saveDecisionDraft':
      return ctx.worker.call('saveDecisionDraft', validateDraftPayload(p));

    case 'commitDecision':
      return ctx.worker.call('commitDecision', validateDraftPayload(p));

    case 'exportHandoffRequest':
      return ctx.worker.call('exportHandoffRequest', {
        workspaceId: String(p.workspaceId),
        reviewId: Number(p.reviewId),
      });

    case 'createBackup':
      return ctx.worker.call('createBackup', {
        backupDir: typeof p.backupDir === 'string' ? p.backupDir : undefined,
      });

    case 'listBackups':
      return ctx.worker.call('listBackups', {
        backupDir: typeof p.backupDir === 'string' ? p.backupDir : undefined,
      });

    case 'verifyBackup':
      return ctx.worker.call('verifyBackup', {
        backupPath: String(p.backupPath),
        manifestPath: String(p.manifestPath),
      });

    case 'restoreBackup':
      return ctx.worker.restoreBackup(String(p.backupPath), String(p.manifestPath));

    case 'restartWorker':
      await ctx.worker.restartManual();
      return ctx.worker.refreshState();

    case 'rebuildHead':
      return ctx.worker.call('rebuildHead', undefined);

    case 'quit':
      setImmediate(() => {
        void ctx.explicitQuit();
      });
      return { quitting: true };

    default:
      throw new Error(`unknown_test_cmd:${cmd}`);
  }
}
