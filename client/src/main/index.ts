import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  session,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import type { SyntheticFixture } from '../core/fixture.js';
import type { AppStatePayload } from '../core/types.js';
import { registerIpcHandlers } from './ipc.js';
import type { TestControlBridge, TestControlContext } from './test-control.js';
import { buildTrayIconPng, type TrayVisualTone } from './tray-icon.js';
import { WorkerHost } from './worker-host.js';

function loadOptionalTestControl():
  | ((pipePath: string, ctx: TestControlContext) => Promise<TestControlBridge>)
  | null {
  try {
    // Stripped completely from production release app.asar by scripts/package.mjs.
    const mod = require('./test-control.js') as {
      attachTestControl?: (pipePath: string, ctx: TestControlContext) => Promise<TestControlBridge>;
    };
    return typeof mod.attachTestControl === 'function' ? mod.attachTestControl : null;
  } catch {
    return null;
  }
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefixed = process.argv.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

const customDataDir = getArgValue('--data-dir');
const testPipePath = getArgValue('--test-pipe');
const startHidden = hasFlag('--start-hidden');
const testControlRequested = Boolean(testPipePath && customDataDir);
const debounceMsArg = Number(getArgValue('--debounce-ms'));
const pollMsArg = Number(getArgValue('--poll-ms'));

if (customDataDir) {
  const absDataDir = resolve(customDataDir);
  mkdirSync(absDataDir, { recursive: true });
  app.setPath('userData', absDataDir);
}

// Pure HTML/CSS local engineering review UI (no WebGL/video): disabling GPU hardware acceleration
// eliminates ~65–95 MiB of resident GPU-process private memory in headless tray mode.
app.disableHardwareAcceleration();

// Single-instance lock prevents concurrent writers against the same userData SQLite DB.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  if (hasFlag('--test-duplicate-check')) {
    process.stdout.write(
      JSON.stringify({ event: 'duplicate_instance_blocked', pid: process.pid }) + '\n',
    );
  }
  app.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let currentTrayTooltip = 'TraceDesk · 启动中';
let isQuitting = false;
let duplicateBlockedCount = 0;
let workerHost: WorkerHost | null = null;
let testBridge: TestControlBridge | null = null;
const ownedSyntheticFixtures: SyntheticFixture[] = [];

const distRoot = resolve(__dirname, '..');
const workerEntryPath = join(distRoot, 'worker', 'index.js');
const preloadPath = join(distRoot, 'preload', 'index.js');
const rendererDirPath = join(distRoot, 'renderer');
const rendererHtmlPath = join(rendererDirPath, 'index.html');
const expectedRendererUrl = pathToFileURL(rendererHtmlPath).toString();
const allowedRendererDirUrl = pathToFileURL(rendererDirPath + sep).toString();

const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function computeTrayTone(state: AppStatePayload): TrayVisualTone {
  if (state.runtime.workerState !== 'ready') return 'alert';
  for (const s of state.workspaces) {
    if (s.workspace.revoked) continue;
    const r = s.latestReview?.result;
    if (r && (r.historicalConflict || r.missing.length || r.collisions.length || r.fails.length)) {
      return 'alert';
    }
    if (s.latestProjectSnapshot?.overview.hasBlockingConflict) {
      return 'alert';
    }
    if (
      s.latestWorktreeSnapshot?.overview.primarySummary.formalWriterConflict ||
      s.latestWorktreeSnapshot?.overview.gaps.some((g) => g.severity === 'blocker')
    ) {
      return 'alert';
    }
  }
  if (state.workspaces.some((s) => s.needsReview)) return 'warn';
  return 'ok';
}

function updateTrayPresentation(state: AppStatePayload): void {
  if (!tray || tray.isDestroyed()) return;
  const active = state.workspaces.filter((w) => !w.workspace.revoked);
  const pendingCount = active.filter((w) => w.needsReview).length;
  const unknownCount = active.filter((w) => w.workspace.lastCheckState === 'unknown').length;
  const lastChecks = active
    .map((w) => w.workspace.lastSuccessCheckAt)
    .filter((v): v is string => Boolean(v))
    .sort();
  const lastSuccess = lastChecks.at(-1) ?? '尚未完成';

  const degradedText =
    state.runtime.workerState !== 'ready'
      ? `降级:${state.runtime.workerState}`
      : unknownCount > 0
        ? `未知:${unknownCount}`
        : '正常';

  currentTrayTooltip = `TraceDesk · 待复核 ${pendingCount} · 状态 ${degradedText} · 最近核对 ${lastSuccess}`;
  tray.setToolTip(currentTrayTooltip.slice(0, 127));
  tray.setImage(nativeImage.createFromBuffer(buildTrayIconPng(computeTrayTone(state))));

  const menuItems: MenuItemConstructorOptions[] = [
    { label: `TraceDesk (${state.runtime.appVersion})`, enabled: false },
    { label: `待复核工作区：${pendingCount} · 状态：${degradedText}`, enabled: false },
    { label: `最近成功核对：${lastSuccess}`, enabled: false },
    { type: 'separator' },
    {
      label: mainWindow && !mainWindow.isDestroyed() ? '聚焦工作台窗口' : '打开工作台窗口',
      click: () => {
        void openMainWindow();
      },
    },
    {
      label: '立即核对全部活动工作区',
      enabled:
        state.runtime.workerState === 'ready' &&
        active.some((w) => !w.workspace.paused && !w.workspace.reauthRequired),
      click: () => {
        for (const w of active) {
          if (!w.workspace.paused && !w.workspace.reauthRequired) {
            void workerHost?.call('reconcileNow', { workspaceId: w.workspace.workspaceId }).catch(() => {});
          }
        }
      },
    },
    {
      label: active.some((w) => !w.workspace.paused && !w.workspace.reauthRequired)
        ? '暂停全部活动工作区'
        : '恢复已授权工作区',
      enabled:
        state.runtime.workerState === 'ready' &&
        active.some((w) => !w.workspace.reauthRequired),
      click: () => {
        const eligible = active.filter((w) => !w.workspace.reauthRequired);
        const shouldPause = eligible.some((w) => !w.workspace.paused);
        for (const w of eligible) {
          void workerHost?.call('setPaused', { workspaceId: w.workspace.workspaceId, paused: shouldPause }).catch(() => {});
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出 TraceDesk（停止后台核对）',
      click: () => {
        void explicitQuit();
      },
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(menuItems));
}

function broadcastState(state: AppStatePayload, reason: string): void {
  updateTrayPresentation(state);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('tracedesk:stateUpdated', state);
    } catch {
      // window closing
    }
  }
  if (testBridge) {
    testBridge.emit('state_updated', { reason, state });
  }
}

async function openMainWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!testControlRequested) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    return mainWindow;
  }

  const win = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    show: !testControlRequested,
    title: 'TraceDesk · 独立工程复核客户端 (P2.1-B)',
    icon: nativeImage.createFromBuffer(buildTrayIconPng('ok')),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });

  // Block any navigation, redirects, webviews, or popups away from our bundled local page.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== expectedRendererUrl) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (url !== expectedRendererUrl) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      if (workerHost) {
        updateTrayPresentation(workerHost.getCachedState());
      }
    }
  });

  mainWindow = win;
  await win.loadFile(rendererHtmlPath);
  if (workerHost) {
    win.webContents.send('tracedesk:stateUpdated', workerHost.getCachedState());
  }
  return win;
}

function destroyMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  mainWindow = null;
  if (workerHost) {
    updateTrayPresentation(workerHost.getCachedState());
  }
}

async function explicitQuit(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;

  destroyMainWindow();

  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }

  if (workerHost) {
    try {
      await workerHost.shutdown();
    } catch {
      // ignore shutdown error
    }
  }

  if (testBridge) {
    testBridge.close();
    testBridge = null;
  }

  for (const fx of ownedSyntheticFixtures) {
    try {
      fx.dispose();
    } catch {
      // ignore cleanup error
    }
  }
  ownedSyntheticFixtures.length = 0;

  app.quit();
}

app.on('second-instance', () => {
  duplicateBlockedCount += 1;
  if (testBridge) {
    testBridge.emit('second_instance_blocked', { count: duplicateBlockedCount });
  }
  if (!startHidden && !testControlRequested) {
    void openMainWindow();
  }
});

// Keep running in the Windows tray after all windows are destroyed.
app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (!isQuitting) {
    event.preventDefault();
    void explicitQuit();
  }
});

app.whenReady().then(async () => {
  // Deny all browser runtime permission requests (camera, mic, geolocation, notifications, etc.).
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });

  // Block any outbound non-local network requests AND any file:// URL outside our bundled renderer dir (blocks UNC SMB leaks!).
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    if (details.url.startsWith('data:') || details.url.startsWith('devtools://')) {
      allowed = true;
    } else if (details.url.startsWith('file://')) {
      try {
        const parsed = new URL(details.url);
        if (parsed.hostname === '') {
          const normUrl = process.platform === 'win32' ? parsed.href.toLowerCase() : parsed.href;
          const normPrefix =
            process.platform === 'win32' ? allowedRendererDirUrl.toLowerCase() : allowedRendererDirUrl;
          allowed = normUrl.startsWith(normPrefix);
        }
      } catch {
        allowed = false;
      }
    }
    callback({ cancel: !allowed });
  });

  // Enforce strict CSP on all renderer responses.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [STRICT_CSP],
      },
    });
  });

  const userDataDir = app.getPath('userData');
  const dbPath = join(userDataDir, 'tracedesk.sqlite');
  const backupDir = join(userDataDir, 'backups');
  if (!existsSync(backupDir)) mkdirSync(backupDir, { recursive: true });

  tray = new Tray(nativeImage.createFromBuffer(buildTrayIconPng('ok')));
  tray.setToolTip(currentTrayTooltip);
  tray.on('double-click', () => {
    void openMainWindow();
  });

  workerHost = new WorkerHost({
    workerEntryPath,
    initParams: {
      dbPath,
      backupDir,
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? null,
      debounceMs: Number.isFinite(debounceMsArg) && debounceMsArg >= 10 ? debounceMsArg : 250,
      maxWaitMs: 2000,
      pollIntervalMs: Number.isFinite(pollMsArg) && pollMsArg >= 50 ? pollMsArg : 60_000,
    },
    onStateUpdate: (state, reason) => {
      broadcastState(state, reason);
    },
    isWindowOpen: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  });

  registerIpcHandlers({
    worker: workerHost,
    getWindow: () => mainWindow,
    expectedRendererUrl,
    ownedSyntheticFixtures,
  });

  if (testControlRequested && testPipePath) {
    const attach = loadOptionalTestControl();
    if (attach) {
      try {
        testBridge = await attach(testPipePath, {
          worker: workerHost,
          openWindow: openMainWindow,
          destroyWindow: destroyMainWindow,
          getWindow: () => mainWindow,
          getTrayTooltip: () => currentTrayTooltip,
          getDuplicateBlockedCount: () => duplicateBlockedCount,
          explicitQuit,
        });
      } catch (err) {
        console.error('Failed to attach test pipe:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  try {
    await workerHost.start();
  } catch (err) {
    console.error('Worker startup failed:', err instanceof Error ? err.message : String(err));
  }

  if (!startHidden) {
    await openMainWindow();
  }

  if (testBridge) {
    testBridge.emit('ready', workerHost.getCachedState());
  }
});
