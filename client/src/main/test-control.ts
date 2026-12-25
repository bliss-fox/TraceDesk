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
  if (typeof pipePath !== 'string' || !pipePath.trim()) {
    return Promise.reject(new Error('invalid_test_pipe_path'));
  }
  if (process.platform === 'win32') {
    if (!pipePath.startsWith('\\\\.\\pipe\\')) {
      return Promise.reject(new Error('invalid_windows_named_pipe_path'));
    }
  } else if (!pipePath.startsWith('/') || /^\d+$/.test(pipePath)) {
    return Promise.reject(new Error('invalid_unix_socket_path'));
  }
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

    case 'submitSampleCandidate': {
      const oid = String(p.oid);
      if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error('invalid_sample_commit');
      const win = await ctx.openWindow();
      return win.webContents.executeJavaScript(`(async () => {
        const { workspaces } = await window.tracedesk.getState();
        if (workspaces.length !== 1 || workspaces[0].workspace.sourceClass !== 'synthetic_sample') return false;
        document.querySelector('[data-ptab="worktrees"]').click();
        const form = document.getElementById('freezeCandidateForm');
        const task = document.getElementById('fcTask');
        if (!form || task.options.length !== 2) return false;
        task.selectedIndex = 1;
        document.getElementById('fcLabel').value = 'Sample candidate';
        document.getElementById('fcRevision').value = 'rev 2';
        document.getElementById('fcCommit').value = '${oid}';
        if (!form.checkValidity()) return false;
        form.requestSubmit();
        return true;
      })()`, true);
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

    case 'previewProjectScope':
      return ctx.worker.call('previewProjectScope', {
        rootPath: String(p.rootPath),
      });

    case 'authorizeProjectWorkspace':
      return ctx.worker.call('authorizeProjectWorkspace', {
        rootPath: String(p.rootPath),
        label: typeof p.label === 'string' ? p.label : undefined,
        sourceClass: (p.sourceClass === 'synthetic_sample' ? 'synthetic_sample' : 'real_project'),
        profile: String(p.profile) as 'genesis' | 'replaydelta' | 'tracedesk' | 'generic',
        allowedPaths: Array.isArray(p.allowedPaths) ? p.allowedPaths.map(String) : [],
        manualMappings: Array.isArray(p.manualMappings)
          ? (p.manualMappings as { relativePath: string; sectionHeading: string | null; role: 'status' | 'tasks' | 'next_step' | 'stop_points' | 'evidence' }[])
          : undefined,
        permissions: {
          allowRetainHistory: (p.permissions as { allowRetainHistory?: boolean })?.allowRetainHistory !== false,
          allowGit: (p.permissions as { allowGit?: boolean })?.allowGit !== false,
        },
        pollIntervalMs: typeof p.pollIntervalMs === 'number' ? p.pollIntervalMs : undefined,
        notificationsEnabled:
          typeof p.notificationsEnabled === 'boolean' ? p.notificationsEnabled : undefined,
      });

    case 'updateProjectScope':
      return ctx.worker.call('updateProjectScope', {
        workspaceId: String(p.workspaceId),
        profile: p.profile ? (String(p.profile) as 'genesis' | 'replaydelta' | 'tracedesk' | 'generic') : undefined,
        sourceClass: p.sourceClass ? (String(p.sourceClass) as 'real_project' | 'synthetic_sample') : undefined,
        allowedPaths: Array.isArray(p.allowedPaths) ? p.allowedPaths.map(String) : undefined,
        manualMappings: Array.isArray(p.manualMappings)
          ? (p.manualMappings as { relativePath: string; sectionHeading: string | null; role: 'status' | 'tasks' | 'next_step' | 'stop_points' | 'evidence' }[])
          : undefined,
        permissions: p.permissions as { allowRetainHistory?: boolean; allowGit?: boolean } | undefined,
      });

    case 'listProjectSnapshots':
      return ctx.worker.call('listProjectSnapshots', { workspaceId: String(p.workspaceId) });

    case 'diffProjectSnapshots':
      return ctx.worker.call('diffProjectSnapshots', {
        workspaceId: String(p.workspaceId),
        beforeId: p.beforeId === null || p.beforeId === undefined ? null : Number(p.beforeId),
        afterId: Number(p.afterId),
      });

    case 'getProjectEvidence':
      return ctx.worker.call('getProjectEvidence', {
        workspaceId: String(p.workspaceId),
        snapshotId: Number(p.snapshotId),
        relativePath: String(p.relativePath),
        locator: typeof p.locator === 'string' ? p.locator : null,
        lineStart: typeof p.lineStart === 'number' ? p.lineStart : null,
        lineEnd: typeof p.lineEnd === 'number' ? p.lineEnd : null,
      });

    case 'listProjectConfirmations':
      return ctx.worker.call('listProjectConfirmations', { workspaceId: String(p.workspaceId) });

    case 'saveProjectConfirmation':
      return ctx.worker.call('saveProjectConfirmation', {
        workspaceId: String(p.workspaceId),
        fieldKey: String(p.fieldKey),
        targetLabel: String(p.targetLabel),
        choice: String(p.choice) as 'adopt' | 'defer' | 'reject' | 'custom_priority' | 'select_source' | 'undecided',
        note: typeof p.note === 'string' ? p.note : '',
        boundPaths: Array.isArray(p.boundPaths) ? p.boundPaths.map(String) : [],
        boundSnapshotId: Number(p.boundSnapshotId),
      });

    case 'revokeProjectConfirmation':
      return ctx.worker.call('revokeProjectConfirmation', {
        workspaceId: String(p.workspaceId),
        confirmationId: Number(p.confirmationId),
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

    case 'previewWorktreeRegistry':
      return ctx.worker.call('previewWorktreeRegistry', { workspaceId: String(p.workspaceId) });

    case 'getWorktreeConfig':
      return ctx.worker.call('getWorktreeConfig', { workspaceId: String(p.workspaceId) });

    case 'saveWorktreeConfig':
      return ctx.worker.call('saveWorktreeConfig', p as Parameters<WorkerHost['call']>[1] & { workspaceId: string });

    case 'addAuthorizedWorktree':
      return ctx.worker.call('addAuthorizedWorktree', {
        workspaceId: String(p.workspaceId),
        rootPath: String(p.rootPath),
        alias: typeof p.alias === 'string' ? p.alias : undefined,
        roleHint: p.roleHint as 'formal_writer' | 'readonly_verifier' | 'mainline_ref' | 'other' | undefined,
        allowContentRead: typeof p.allowContentRead === 'boolean' ? p.allowContentRead : undefined,
        allowDeliveryFiles: typeof p.allowDeliveryFiles === 'boolean' ? p.allowDeliveryFiles : undefined,
      });

    case 'revokeAuthorizedWorktree':
      return ctx.worker.call('revokeAuthorizedWorktree', {
        workspaceId: String(p.workspaceId),
        worktreeKey: String(p.worktreeKey),
      });

    case 'reauthorizeSiblingWorktree':
      return ctx.worker.call('reauthorizeSiblingWorktree', {
        workspaceId: String(p.workspaceId),
        worktreeKey: String(p.worktreeKey),
        rootPath: String(p.rootPath),
      });

    case 'listWorktreeSnapshots':
      return ctx.worker.call('listWorktreeSnapshots', { workspaceId: String(p.workspaceId) });

    case 'reconcileWorktrees':
      return ctx.worker.call('reconcileWorktrees', { workspaceId: String(p.workspaceId) });

    case 'compareCommits':
      return ctx.worker.call('compareCommits', {
        workspaceId: String(p.workspaceId),
        baseRef: String(p.baseRef),
        targetRef: String(p.targetRef),
        subpaths: Array.isArray(p.subpaths) ? p.subpaths.map(String) : undefined,
      });

    case 'reverseLookupDeliveryFile':
      return ctx.worker.call('reverseLookupDeliveryFile', {
        workspaceId: String(p.workspaceId),
        worktreeKey: String(p.worktreeKey),
        relativePath: String(p.relativePath),
      });

    case 'createTask':
      return ctx.worker.call('createTask', p as {
        workspaceId: string;
        projectTaskKey: string;
        title: string;
        deliveryGoal: string;
        roundLabel?: string;
        workflowMode?: 'main_single_writer' | 'short_task_branch' | 'direct_doc_edit' | 'special_agreement' | 'unspecified';
        status?: 'active' | 'awaiting_verification' | 'awaiting_owner' | 'accepted' | 'accepted_limited' | 'paused' | 'discussion_only' | 'archived';
        formalWriterWorktreeKey?: string | null;
        formalWriterTool?: string | null;
        stopPoints?: string[];
        origin?: 'machine_measured' | 'project_record' | 'user_specified' | 'revocable_suggestion' | 'unknown' | 'conflict';
      });

    case 'handoffTaskWriter':
      return ctx.worker.call('handoffTaskWriter', p as {
        workspaceId: string;
        taskId: string;
        stopCurrentWriter?: boolean;
        newWriterWorktreeKey?: string | null;
        newWriterTool?: string | null;
        roundLabel?: string;
        status?: 'active' | 'awaiting_verification' | 'awaiting_owner' | 'accepted' | 'accepted_limited' | 'paused' | 'discussion_only' | 'archived';
      });

    case 'saveTaskBinding':
      return ctx.worker.call('saveTaskBinding', p as {
        workspaceId: string;
        taskId?: string | null;
        action: 'bind_commit_only' | 'track_round_here' | 'new_local_task' | 'discussion_only' | 'defer_binding' | 'split_task' | 'correct_binding' | 'undo_binding';
        worktreeKey?: string | null;
        commitOid?: string | null;
        branchName?: string | null;
        handoffPath?: string | null;
        note?: string;
        epistemicLevel?: 'machine_measured' | 'project_record' | 'user_specified' | 'revocable_suggestion' | 'unknown' | 'conflict';
        supersedesBindingId?: number | null;
      });

    case 'undoTaskBinding':
      return ctx.worker.call('undoTaskBinding', {
        workspaceId: String(p.workspaceId),
        bindingId: Number(p.bindingId),
      });

    case 'freezeCandidate':
      return ctx.worker.call('freezeCandidate', p as {
        workspaceId: string;
        taskId?: string | null;
        roundLabel: string;
        candidateLabel: string;
        revisionLabel?: string;
        ruleVersion?: string | null;
        baselineCommit?: string | null;
        frozenCodeCommit?: string | null;
        workingCopyScope?: string;
        integrationCommit?: string | null;
        handoffCommit?: string | null;
        signoffOrArchiveCommit?: string | null;
      });

    case 'recordDeliveryRun':
      return ctx.worker.call('recordDeliveryRun', {
        workspaceId: String(p.workspaceId),
        run: p.run as {
          projectNs: string;
          sourceNs: string;
          runId: string | null;
          batchId: string | null;
          contentSha256: string;
          loadedArtifacts: string[];
          verdict: 'pass' | 'fail' | 'blocked' | 'unverified';
          method: 'direct_run' | 'material_review' | 'forwarded_report';
          forwardedBy: string[];
          worktreeReusePermitted: boolean;
          scopeNote: string;
        },
      });

    case 'quit':
      setImmediate(() => {
        void ctx.explicitQuit();
      });
      return { quitting: true };

    default:
      throw new Error(`unknown_test_cmd:${cmd}`);
  }
}
