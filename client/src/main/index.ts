import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  Notification,
  protocol,
  screen,
  session,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { isPathStrictlyInside } from '../core/scope.js';
import type { AppStatePayload, NavigateEventPayload, WindowBoundsSetting } from '../core/types.js';
import type { WorkerChangeNotice } from '../worker/protocol.js';
import { registerIpcHandlers } from './ipc.js';
import { buildTrayIconPng, type TrayVisualTone } from './tray-icon.js';
import { WorkerHost } from './worker-host.js';

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefixed = process.argv.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : undefined;
}

const customDataDir = getArgValue('--data-dir');
const startHidden = process.argv.includes('--start-hidden');

if (customDataDir) {
  const absDataDir = resolve(customDataDir);
  mkdirSync(absDataDir, { recursive: true });
  app.setPath('userData', absDataDir);
}

// Register secure custom app:// protocol BEFORE app.whenReady() so renderer can load native ES modules
// under strict webSecurity + sandbox + CSP without any file:// exposure.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: false,
    },
  },
]);

// Pure HTML/CSS local workbench UI: disabling hardware acceleration keeps tray idle RAM lean.
app.disableHardwareAcceleration();
if (process.platform === 'win32') {
  app.setAppUserModelId('com.tracedesk.workbench');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let currentTrayTooltip = 'TraceDesk · 启动中';
let isQuitting = false;
let workerHost: WorkerHost | null = null;
let saveBoundsTimer: NodeJS.Timeout | undefined;
let pendingNavigate: NavigateEventPayload | null = null;

const distRoot = resolve(__dirname, '..');
const workerEntryPath = join(distRoot, 'worker', 'index.js');
const preloadPath = join(distRoot, 'preload', 'index.js');
const rendererDirPath = join(distRoot, 'renderer');
const APP_RENDERER_ORIGIN = 'app://tracedesk';
const EXPECTED_RENDERER_URL = `${APP_RENDERER_ORIGIN}/index.html`;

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

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function computeTrayTone(state: AppStatePayload): TrayVisualTone {
  if (state.runtime.workerState !== 'ready') return 'alert';
  if (state.workspaces.some((w) => w.unresolvedFailCount > 0 || w.workspace.lastCheckState === 'unknown')) {
    return 'alert';
  }
  if (state.workspaces.some((w) => w.revisitDecisionCount > 0 || w.blockedTaskCount > 0)) {
    return 'warn';
  }
  return 'ok';
}

function updateTrayPresentation(state: AppStatePayload): void {
  if (!tray || tray.isDestroyed()) return;
  const total = state.workspaces.length;
  const attentionCount = state.workspaces.filter((w) => w.needsAttention).length;
  const statusText = state.runtime.workerState === 'ready' ? '运行中' : `状态:${state.runtime.workerState}`;

  currentTrayTooltip = `TraceDesk · ${total} 个项目 · 待关注 ${attentionCount} · ${statusText}`;
  tray.setToolTip(currentTrayTooltip.slice(0, 127));
  tray.setImage(nativeImage.createFromBuffer(buildTrayIconPng(computeTrayTone(state))));

  const workspaceSubmenu: MenuItemConstructorOptions[] = state.workspaces.slice(0, 12).map((s) => {
    const ws = s.workspace;
    const tag =
      ws.lastCheckState === 'unknown' || s.unresolvedFailCount > 0
        ? '[!]'
        : s.revisitDecisionCount > 0 || s.blockedTaskCount > 0
          ? '[*]'
          : ws.pinned
            ? '[★]'
            : '   ';
    const targetTab: NavigateEventPayload['targetTab'] =
      s.revisitDecisionCount > 0 || s.unresolvedFailCount > 0
        ? 'memory'
        : s.blockedTaskCount > 0
          ? 'tasks'
          : 'overview';
    return {
      label: `${tag} ${ws.label}`.trim(),
      click: () => void openAndNavigate({ workspaceId: ws.workspaceId, targetTab }),
    };
  });

  const menuItems: MenuItemConstructorOptions[] = [
    { label: `TraceDesk (${state.runtime.appVersion})`, enabled: false },
    { label: `已接入项目：${total} · 待关注：${attentionCount}`, enabled: false },
    { type: 'separator' },
    {
      label: mainWindow && !mainWindow.isDestroyed() ? '聚焦工作台窗口' : '打开工作台窗口',
      click: () => void openMainWindow(),
    },
    {
      label: '多项目总览首页',
      click: () => void openAndNavigate({ workspaceId: null }),
    },
    ...(workspaceSubmenu.length > 0
      ? [{ label: '快速切换项目', submenu: workspaceSubmenu } as MenuItemConstructorOptions]
      : []),
    {
      label: '立即刷新全部项目',
      enabled: state.runtime.workerState === 'ready' && total > 0,
      click: () => void workerHost?.call('reconcileAll', undefined).catch(() => {}),
    },
    { type: 'separator' },
    {
      label: '退出 TraceDesk',
      click: () => void explicitQuit(),
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(menuItems));
}

function maybeNotifyChange(notice: WorkerChangeNotice): void {
  if (!workerHost?.getPreferences().desktopNotificationsEnabled) return;
  if (!Notification.isSupported()) return;
  const focused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
  if (focused) return;

  const title =
    notice.decisionsFlaggedForRevisit > 0
      ? `TraceDesk · ${notice.workspaceLabel} 有决策待重审`
      : `TraceDesk · ${notice.workspaceLabel} 检测到变更`;
  const body =
    notice.decisionsFlaggedForRevisit > 0
      ? `${notice.decisionsFlaggedForRevisit} 条工程决策的关联文件已更新，点击直达决策重审。`
      : '已记录新的项目快照，点击直达逐行差异。';

  const n = new Notification({ title, body });
  n.on('click', () => {
    void openAndNavigate({
      workspaceId: notice.workspaceId,
      targetTab: notice.decisionsFlaggedForRevisit > 0 ? 'memory' : 'diff',
    });
  });
  n.show();
}

async function openAndNavigate(payload: NavigateEventPayload): Promise<void> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    await openMainWindow();
    try {
      mainWindow.webContents.send('tracedesk:navigate', payload);
    } catch {
      // window closing
    }
    return;
  }
  pendingNavigate = payload;
  await openMainWindow();
}

function broadcastState(state: AppStatePayload, _reason: string, changeNotice?: WorkerChangeNotice): void {
  updateTrayPresentation(state);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('tracedesk:stateUpdated', state);
    } catch {
      // window closing
    }
  }
  if (changeNotice) {
    maybeNotifyChange(changeNotice);
  }
}

function clampWindowBounds(saved: WindowBoundsSetting | null): {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
} {
  const fallback = { width: 1280, height: 840, maximized: false };
  if (!saved) return fallback;
  const width = Math.max(960, Math.min(2800, Math.floor(saved.width || 1280)));
  const height = Math.max(640, Math.min(1800, Math.floor(saved.height || 840)));
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    const display = screen.getDisplayMatching({ x: saved.x, y: saved.y, width, height });
    const area = display.workArea;
    const clampedW = Math.min(width, area.width);
    const clampedH = Math.min(height, area.height);
    const clampedX = Math.max(area.x, Math.min(saved.x, area.x + area.width - clampedW));
    const clampedY = Math.max(area.y, Math.min(saved.y, area.y + area.height - clampedH));
    return { x: clampedX, y: clampedY, width: clampedW, height: clampedH, maximized: Boolean(saved.maximized) };
  }
  return { width, height, maximized: Boolean(saved.maximized) };
}

function scheduleSaveWindowBounds(win: BrowserWindow): void {
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(() => {
    if (win.isDestroyed() || !workerHost) return;
    const isMax = win.isMaximized();
    const b = isMax ? win.getNormalBounds() : win.getBounds();
    workerHost.saveWindowBounds({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: isMax });
  }, 400);
}

async function openMainWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  const initialBounds = clampWindowBounds(workerHost?.getSavedWindowBounds() ?? null);
  const win = new BrowserWindow({
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: 940,
    minHeight: 620,
    show: false,
    title: 'TraceDesk · 本地个人工程工作台',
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

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== EXPECTED_RENDERER_URL) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event, url) => {
    if (url !== EXPECTED_RENDERER_URL) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  win.on('resize', () => scheduleSaveWindowBounds(win));
  win.on('move', () => scheduleSaveWindowBounds(win));
  win.on('close', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    if (!win.isDestroyed() && workerHost) {
      const isMax = win.isMaximized();
      const b = isMax ? win.getNormalBounds() : win.getBounds();
      workerHost.saveWindowBounds({ x: b.x, y: b.y, width: b.width, height: b.height, maximized: isMax });
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      if (workerHost) updateTrayPresentation(workerHost.getCachedState());
    }
  });

  mainWindow = win;
  await win.loadURL(EXPECTED_RENDERER_URL);
  if (initialBounds.maximized) win.maximize();
  win.show();
  if (workerHost) {
    win.webContents.send('tracedesk:stateUpdated', workerHost.getCachedState());
  }
  if (pendingNavigate) {
    const nextNav = pendingNavigate;
    pendingNavigate = null;
    try {
      win.webContents.send('tracedesk:navigate', nextNav);
    } catch {
      // ignore
    }
  }
  return win;
}

async function explicitQuit(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  mainWindow = null;

  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }

  if (workerHost) {
    try {
      await workerHost.shutdown();
    } catch {
      // ignore
    }
  }
  app.quit();
}

app.on('second-instance', (_event, commandLine) => {
  if (!commandLine.includes('--start-hidden')) void openMainWindow();
});

app.on('window-all-closed', () => {
  if (isQuitting) app.quit();
});

app.on('before-quit', (event) => {
  if (!isQuitting) {
    event.preventDefault();
    void explicitQuit();
  }
});

app.whenReady().then(async () => {
  const rendererDirReal = realpathSync(rendererDirPath);

  protocol.handle('app', (request) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      const url = new URL(request.url);
      if (url.hostname !== 'tracedesk') {
        return new Response('Forbidden', { status: 403 });
      }
      const rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
      if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('\0')) {
        return new Response('Forbidden', { status: 403 });
      }
      const candidate = resolve(rendererDirReal, rawPath);
      if (!isPathStrictlyInside(rendererDirReal, candidate)) {
        return new Response('Forbidden', { status: 403 });
      }
      const st = lstatSync(candidate);
      if (!st.isFile() || st.isSymbolicLink()) {
        return new Response('Not Found', { status: 404 });
      }
      const candidateReal = realpathSync(candidate);
      if (!isPathStrictlyInside(rendererDirReal, candidateReal)) {
        return new Response('Forbidden', { status: 403 });
      }
      const data = readFileSync(candidateReal);
      const contentType = MIME_BY_EXT[extname(candidate).toLowerCase()] ?? 'application/octet-stream';
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Security-Policy': STRICT_CSP,
        },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  });

  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed =
      details.url.startsWith(`${APP_RENDERER_ORIGIN}/`) ||
      details.url.startsWith('data:') ||
      details.url.startsWith('devtools://');
    callback({ cancel: !allowed });
  });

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
  tray.on('double-click', () => void openMainWindow());

  workerHost = new WorkerHost({
    workerEntryPath,
    initParams: {
      dbPath,
      backupDir,
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? null,
    },
    onStateUpdate: (state, reason, notice) => broadcastState(state, reason, notice),
    isWindowOpen: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  });

  registerIpcHandlers({
    worker: workerHost,
    getWindow: () => mainWindow,
    expectedRendererUrl: EXPECTED_RENDERER_URL,
  });

  try {
    await workerHost.start();
  } catch (err) {
    console.error('Worker startup failed:', err instanceof Error ? err.message : String(err));
  }

  if (!startHidden) {
    await openMainWindow();
  }
});
