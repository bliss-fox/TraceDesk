import type {
  AppPreferences,
  BackupListItem,
  GlobalDigestOptions,
  HandoffExportOptions,
  ProjectEvidenceView,
  ProjectScopePreview,
  RuntimeHealth,
} from '../shared/types.js';
import { askConfirm, esc, fmtBytes, fmtTime } from './shared.js';

export function openAddProjectModal(
  previewToken: string,
  preview: ProjectScopePreview,
  onConfirm: (payload: {
    previewToken: string;
    label: string;
    allowedPaths: string[];
    allowGit: boolean;
    allowRetainHistory: boolean;
  }) => Promise<void>,
  onError: (message: string) => void,
): void {
  const dlg = document.getElementById('addProjectDialog') as HTMLDialogElement;
  const body = document.getElementById('addProjectBody')!;

  const docsHtml = preview.availableDocs.length
    ? preview.availableDocs
        .map((d) => {
          const checked = preview.proposedAllowedPaths.includes(d.relativePath);
          return `
            <label class="check-row">
              <input type="checkbox" class="add-doc-cb" value="${esc(d.relativePath)}" ${checked ? 'checked' : ''}>
              <span>
                <code class="mono">${esc(d.relativePath)}</code>
                <span class="xs muted"> · ${fmtBytes(d.sizeBytes)} · ${d.headings.length} 标题 · ${esc(d.purpose)}</span>
              </span>
            </label>
          `;
        })
        .join('')
    : '<p class="small muted">未在常见目录中发现 Markdown 文件，仍可添加项目以跟踪 Git 状态、任务、决策与反证。</p>';

  body.innerHTML = `
    <form id="addProjectForm" class="stack">
      <div class="form-grid">
        <div>
          <label class="field-label" for="addProjLabel">项目显示名称</label>
          <input id="addProjLabel" class="input" type="text" maxlength="80" required value="${esc(preview.suggestedLabel)}" autofocus>
        </div>
        <div>
          <label class="field-label">本地目录（只读接入，不修改仓库文件）</label>
          <div class="mono xs muted pad-y-sm">${esc(preview.rootPath)}</div>
        </div>
      </div>

      <div>
        <div class="between">
          <label class="field-label">自动发现的 Markdown/文本文档（共 ${preview.availableDocs.length} 份）</label>
          <div class="row">
            <button type="button" class="link-btn" id="addSelectAllDocs">全选</button>
            <button type="button" class="link-btn" id="addSelectNoneDocs">全不选</button>
          </div>
        </div>
        <div class="check-scroll">${docsHtml}</div>
      </div>

      <div class="form-grid">
        <label class="check-row item-card">
          <input id="addAllowGit" type="checkbox" ${preview.defaultAllowGit ? 'checked' : ''}>
          <span><strong>启用只读 Git 状态、提交与工作树</strong><br><span class="xs muted">${preview.hasGitMarker ? '已检测到 .git 仓库' : '未检测到 .git，可保持关闭'}</span></span>
        </label>
        <label class="check-row item-card">
          <input id="addRetainHistory" type="checkbox" ${preview.defaultAllowRetainHistory ? 'checked' : ''}>
          <span><strong>本地保留文档快照正文</strong><br><span class="xs muted">支持逐行快照 Diff 与历史原文回看</span></span>
        </label>
      </div>

      <div class="dialog-footer dialog-footer-inline">
        <button type="button" class="btn quiet" id="addCancelBtn">取消</button>
        <button type="submit" class="btn primary" id="addSubmitBtn">添加到工作台</button>
      </div>
    </form>
  `;

  body.querySelector('#addCancelBtn')?.addEventListener('click', () => dlg.close('cancel'));
  body.querySelector('#addSelectAllDocs')?.addEventListener('click', () => {
    for (const cb of body.querySelectorAll<HTMLInputElement>('.add-doc-cb')) cb.checked = true;
  });
  body.querySelector('#addSelectNoneDocs')?.addEventListener('click', () => {
    for (const cb of body.querySelectorAll<HTMLInputElement>('.add-doc-cb')) cb.checked = false;
  });

  body.querySelector('#addProjectForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = body.querySelector('#addSubmitBtn') as HTMLButtonElement | null;
    const label = (body.querySelector('#addProjLabel') as HTMLInputElement).value.trim() || preview.suggestedLabel;
    const allowedPaths = Array.from(body.querySelectorAll<HTMLInputElement>('.add-doc-cb:checked')).map(
      (cb) => cb.value,
    );
    const allowGit = (body.querySelector('#addAllowGit') as HTMLInputElement).checked;
    const allowRetainHistory = (body.querySelector('#addRetainHistory') as HTMLInputElement).checked;
    if (submitBtn) submitBtn.disabled = true;
    try {
      await onConfirm({ previewToken, label, allowedPaths, allowGit, allowRetainHistory });
      if (dlg.open) dlg.close('confirm');
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      onError(err instanceof Error ? err.message : String(err));
    }
  });

  dlg.showModal();
}

export async function openSettingsModal(
  runtime: RuntimeHealth,
  handlers: {
    onSavePreferences: (patch: Partial<AppPreferences>) => Promise<void>;
    onCreateBackup: () => Promise<void>;
    onRestoreManaged: (backupFileName: string) => Promise<void>;
    onDeleteBackup: (backupFileName: string) => Promise<void>;
    onOpenBackupDir: () => Promise<void>;
    onPickRestore: () => Promise<void>;
    onRestartWorker: () => Promise<void>;
    loadBackups: () => Promise<BackupListItem[]>;
    onError: (message: string) => void;
  },
): Promise<void> {
  const dlg = document.getElementById('settingsDialog') as HTMLDialogElement;
  const body = document.getElementById('settingsBody')!;
  body.innerHTML = '<p class="small muted">正在加载设置与备份列表…</p>';
  dlg.showModal();

  let backups: BackupListItem[] = [];
  try {
    backups = await handlers.loadBackups();
  } catch {
    backups = [];
  }

  const isWorkerReady = runtime.workerState === 'ready';
  const prefs = runtime.preferences;
  const backupRows = backups.length
    ? backups
        .map(
          (b) => `
            <tr>
              <td class="mono xs">${esc(b.manifest.backupFile)}</td>
              <td class="xs muted">${esc(fmtTime(b.manifest.createdAt))}</td>
              <td class="xs">项目 ${b.manifest.workspaceCount} · 快照 ${b.manifest.snapshotCount ?? 0} · 决策 ${b.manifest.decisionCount ?? 0}</td>
              <td>${b.valid ? '<span class="pill green">校验通过</span>' : `<span class="pill red">${esc(b.reason ?? '损坏')}</span>`}</td>
              <td>
                <div class="row">
                  <button type="button" class="btn quiet btn-sm restore-bk-btn" data-bk="${esc(b.manifest.backupFile)}" ${b.valid ? '' : 'disabled'}>恢复</button>
                  <button type="button" class="btn danger btn-sm del-bk-btn" data-bk="${esc(b.manifest.backupFile)}">删除</button>
                </div>
              </td>
            </tr>
          `,
        )
        .join('')
    : '<tr><td colspan="5" class="small muted">暂无备份文件，点击下方按钮即可生成一致性 SQLite 备份。</td></tr>';

  body.innerHTML = `
    <div class="stack">
      ${
        !isWorkerReady
          ? `<div class="banner error banner-flush">工作进程当前处于「${esc(runtime.workerState)}」状态${runtime.workerLastError ? `：${esc(runtime.workerLastError)}` : ''}。可直接从下方恢复已验证备份或重启工作进程。</div>`
          : ''
      }
      <div class="item-card">
        <h3>常规偏好</h3>
        <form id="prefsForm" class="stack mt-sm">
          <div class="form-grid">
            <div>
              <label class="field-label" for="prefTheme">外观主题</label>
              <select id="prefTheme" ${isWorkerReady ? '' : 'disabled'}>
                <option value="system" ${prefs.theme === 'system' ? 'selected' : ''}>跟随系统</option>
                <option value="light" ${prefs.theme === 'light' ? 'selected' : ''}>浅色模式</option>
                <option value="dark" ${prefs.theme === 'dark' ? 'selected' : ''}>深色模式</option>
              </select>
            </div>
            <div>
              <label class="field-label" for="prefPollSec">默认后台轮询间隔（秒）</label>
              <input id="prefPollSec" class="input" type="number" min="5" max="3600" value="${Math.round(prefs.defaultPollIntervalMs / 1000)}" ${isWorkerReady ? '' : 'disabled'}>
            </div>
          </div>
          <label class="check-row small">
            <input id="prefDesktopNotify" type="checkbox" ${prefs.desktopNotificationsEnabled ? 'checked' : ''} ${isWorkerReady ? '' : 'disabled'}>
            <span>开启系统桌面通知（当窗口最小化或未聚焦时提醒文档变更与决策重审）</span>
          </label>
          <div>
            <button type="submit" class="btn primary btn-sm" ${isWorkerReady ? '' : 'disabled'}>保存偏好</button>
          </div>
        </form>
      </div>

      <div class="item-card">
        <div class="between">
          <div>
            <h3>SQLite 一致性备份与恢复</h3>
            <p class="xs muted">使用 SQLite <code>VACUUM INTO</code> 生成事务一致快照，恢复前自动校验 SHA-256 与数据库完整性。</p>
          </div>
          <div class="row">
            <button id="btnCreateBk" type="button" class="btn primary btn-sm" ${isWorkerReady ? '' : 'disabled'}>立即创建备份</button>
            <button id="btnOpenBkDir" type="button" class="btn quiet btn-sm">打开备份目录</button>
            <button id="btnPickBk" type="button" class="btn quiet btn-sm">从外部文件恢复…</button>
          </div>
        </div>
        <div class="mt-sm scroll-220">
          <table class="data-table">
            <thead><tr><th>文件</th><th>时间</th><th>内容</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${backupRows}</tbody>
          </table>
        </div>
      </div>

      <div class="item-card">
        <div class="between">
          <h3>运行环境状态</h3>
          <button id="btnRestartWorker" type="button" class="btn quiet btn-sm">重启工作进程</button>
        </div>
        <div class="row xs muted mt-sm mono">
          <span>版本：${esc(runtime.appVersion)}</span>
          <span>Electron：${esc(runtime.electronVersion ?? '—')}</span>
          <span>Node：${esc(runtime.nodeVersion)}</span>
          <span>SQLite：${esc(runtime.sqliteVersion ?? '—')} (${esc(runtime.journalMode ?? '—')})</span>
          <span>Schema：v${runtime.schemaVersion}</span>
          <span>数据库大小：${fmtBytes(runtime.dbSizeBytes)}</span>
          <span>工作进程：${esc(runtime.workerState)} (PID ${runtime.workerPid ?? '—'})</span>
        </div>
      </div>

      <div class="item-card">
        <h3>键盘快捷键速查</h3>
        <div class="row small mt-sm">
          <span><kbd class="kbd">Ctrl+K</kbd> 跨项目全局检索</span>
          <span><kbd class="kbd">Ctrl+R</kbd> 立即刷新</span>
          <span><kbd class="kbd">Ctrl+0</kbd> 返回总览首页</span>
          <span><kbd class="kbd">Ctrl+1–5</kbd> 切换项目页签</span>
          <span><kbd class="kbd">Esc</kbd> 关闭弹窗 / 清空筛选</span>
        </div>
      </div>
    </div>
  `;

  const guard = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      handlers.onError(err instanceof Error ? err.message : String(err));
    }
  };

  body.querySelector('#prefsForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void guard(async () => {
      const theme = (body.querySelector('#prefTheme') as HTMLSelectElement).value as AppPreferences['theme'];
      const pollSec = Math.max(5, Number((body.querySelector('#prefPollSec') as HTMLInputElement).value) || 60);
      const desktopNotificationsEnabled = (body.querySelector('#prefDesktopNotify') as HTMLInputElement).checked;
      await handlers.onSavePreferences({
        theme,
        defaultPollIntervalMs: pollSec * 1000,
        desktopNotificationsEnabled,
      });
    });
  });

  body.querySelector('#btnCreateBk')?.addEventListener('click', () => {
    void guard(async () => {
      await handlers.onCreateBackup();
      if (dlg.open) dlg.close('done');
    });
  });

  body.querySelector('#btnOpenBkDir')?.addEventListener('click', () => {
    void guard(async () => {
      await handlers.onOpenBackupDir();
    });
  });

  body.querySelector('#btnPickBk')?.addEventListener('click', () => {
    void guard(async () => {
      const ok = await askConfirm({
        title: '从外部备份恢复数据库',
        message: '恢复备份将用所选备份替换当前 TraceDesk 本地数据库（目标代码仓库文件不受任何影响）。是否继续？',
        confirmLabel: '选择备份并恢复',
      });
      if (!ok) return;
      await handlers.onPickRestore();
      if (dlg.open) dlg.close('done');
    });
  });

  body.querySelector('#btnRestartWorker')?.addEventListener('click', () => {
    void guard(async () => {
      await handlers.onRestartWorker();
      if (dlg.open) dlg.close('done');
    });
  });

  for (const btn of body.querySelectorAll<HTMLButtonElement>('.restore-bk-btn')) {
    btn.addEventListener('click', () => {
      const file = btn.dataset.bk!;
      void guard(async () => {
        const ok = await askConfirm({
          title: '确认恢复备份',
          message: `确定要将 TraceDesk 数据库恢复到备份 ${file} 吗？当前未备份的记录将被替换。`,
          confirmLabel: '确认恢复',
        });
        if (!ok) return;
        await handlers.onRestoreManaged(file);
        if (dlg.open) dlg.close('done');
      });
    });
  }

  for (const btn of body.querySelectorAll<HTMLButtonElement>('.del-bk-btn')) {
    btn.addEventListener('click', () => {
      const file = btn.dataset.bk!;
      void guard(async () => {
        const ok = await askConfirm({
          title: '删除受管备份',
          message: `确定永久删除备份文件 ${file} 及其校验清单吗？不会影响当前运行中的数据库。`,
          confirmLabel: '确认删除',
        });
        if (!ok) return;
        await handlers.onDeleteBackup(file);
        btn.closest('tr')?.remove();
      });
    });
  }
}

export async function openHandoffModal(
  projectLabel: string,
  fetchMarkdown: (opts: HandoffExportOptions) => Promise<string>,
  onCopy: (text: string) => Promise<void>,
  onExport: (defaultFileName: string, content: string) => Promise<void>,
  onError: (message: string) => void,
): Promise<void> {
  const dlg = document.getElementById('handoffDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('handoffTitle')!;
  const body = document.getElementById('handoffBody')!;
  titleEl.textContent = `导出工程交接简报 · ${projectLabel}`;

  let currentMarkdown = '';
  const render = async (opts: HandoffExportOptions) => {
    body.innerHTML = '<p class="small muted">正在生成工程交接简报…</p>';
    try {
      currentMarkdown = await fetchMarkdown(opts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      body.innerHTML = `<div class="banner error banner-flush">生成交接简报失败：${esc(msg)}</div>`;
      onError(msg);
      return;
    }
    const safeSlug = projectLabel.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-|-$/g, '') || 'project';
    const defaultName = `${safeSlug}-handoff-${new Date().toISOString().slice(0, 10)}.md`;

    body.innerHTML = `
      <div class="stack">
        <div class="between">
          <div class="row small">
            <label class="check-row"><input id="hoCommits" type="checkbox" ${opts.includeRecentCommits !== false ? 'checked' : ''}> 包含最近提交</label>
            <label class="check-row"><input id="hoResolved" type="checkbox" ${opts.includeResolvedRuns !== false ? 'checked' : ''}> 包含全部验证记录</label>
            <label class="check-row"><input id="hoDone" type="checkbox" ${opts.includeDoneTasks ? 'checked' : ''}> 包含已完成任务</label>
          </div>
          <div class="row">
            <button id="btnCopyHandoff" type="button" class="btn primary">一键复制到剪贴板</button>
            <button id="btnExportHandoff" type="button" class="btn quiet">导出为 .md 文件</button>
          </div>
        </div>
        <pre class="code-box code-box-tall">${esc(currentMarkdown)}</pre>
      </div>
    `;

    const reload = () => {
      void render({
        includeRecentCommits: (body.querySelector('#hoCommits') as HTMLInputElement).checked,
        includeResolvedRuns: (body.querySelector('#hoResolved') as HTMLInputElement).checked,
        includeDoneTasks: (body.querySelector('#hoDone') as HTMLInputElement).checked,
      });
    };
    body.querySelector('#hoCommits')?.addEventListener('change', reload);
    body.querySelector('#hoResolved')?.addEventListener('change', reload);
    body.querySelector('#hoDone')?.addEventListener('change', reload);
    body.querySelector('#btnCopyHandoff')?.addEventListener('click', () => {
      void onCopy(currentMarkdown).catch((err) => onError(err instanceof Error ? err.message : String(err)));
    });
    body.querySelector('#btnExportHandoff')?.addEventListener('click', () => {
      void onExport(defaultName, currentMarkdown).catch((err) =>
        onError(err instanceof Error ? err.message : String(err)),
      );
    });
  };

  if (!dlg.open) dlg.showModal();
  await render({ includeRecentCommits: true, includeResolvedRuns: true, includeDoneTasks: false });
}

export async function openGlobalDigestModal(
  fetchMarkdown: (opts: GlobalDigestOptions) => Promise<string>,
  onCopy: (text: string) => Promise<void>,
  onExport: (defaultFileName: string, content: string) => Promise<void>,
  onError: (message: string) => void,
): Promise<void> {
  const dlg = document.getElementById('handoffDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('handoffTitle')!;
  const body = document.getElementById('handoffBody')!;
  titleEl.textContent = '导出跨项目工程总览简报 (Global Digest)';

  let currentMarkdown = '';
  const render = async (opts: GlobalDigestOptions) => {
    body.innerHTML = '<p class="small muted">正在汇总全部项目生成跨项目简报…</p>';
    try {
      currentMarkdown = await fetchMarkdown(opts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      body.innerHTML = `<div class="banner error banner-flush">生成跨项目简报失败：${esc(msg)}</div>`;
      onError(msg);
      return;
    }
    const defaultName = `tracedesk-global-digest-${new Date().toISOString().slice(0, 10)}.md`;

    body.innerHTML = `
      <div class="stack">
        <div class="between">
          <div class="row small">
            <label class="check-row"><input id="gdClean" type="checkbox" ${opts.includeCleanRepos !== false ? 'checked' : ''}> 包含干净且无待办的项目明细</label>
            <label class="check-row"><input id="gdDone" type="checkbox" ${opts.includeDoneTasks ? 'checked' : ''}> 包含已完成任务</label>
          </div>
          <div class="row">
            <button id="btnCopyHandoff" type="button" class="btn primary">一键复制到剪贴板</button>
            <button id="btnExportHandoff" type="button" class="btn quiet">导出为 .md 文件</button>
          </div>
        </div>
        <pre class="code-box code-box-tall">${esc(currentMarkdown)}</pre>
      </div>
    `;

    const reload = () => {
      void render({
        includeCleanRepos: (body.querySelector('#gdClean') as HTMLInputElement).checked,
        includeDoneTasks: (body.querySelector('#gdDone') as HTMLInputElement).checked,
      });
    };
    body.querySelector('#gdClean')?.addEventListener('change', reload);
    body.querySelector('#gdDone')?.addEventListener('change', reload);
    body.querySelector('#btnCopyHandoff')?.addEventListener('click', () => {
      void onCopy(currentMarkdown).catch((err) => onError(err instanceof Error ? err.message : String(err)));
    });
    body.querySelector('#btnExportHandoff')?.addEventListener('click', () => {
      void onExport(defaultName, currentMarkdown).catch((err) =>
        onError(err instanceof Error ? err.message : String(err)),
      );
    });
  };

  if (!dlg.open) dlg.showModal();
  await render({ includeCleanRepos: true, includeDoneTasks: false });
}

export function openEvidenceModal(
  ev: ProjectEvidenceView,
  onCopyPath: (path: string) => void,
  onRevealFile: (relPath: string) => void,
): void {
  const dlg = document.getElementById('evidenceDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('evidenceTitle')!;
  const body = document.getElementById('evidenceBody')!;

  titleEl.textContent = `原文依据 · ${ev.relativePath}${ev.lineStart ? ` (L${ev.lineStart})` : ''}`;

  const linesHtml =
    ev.content !== null
      ? ev.content
          .split(/\r?\n/)
          .map((line, idx) => {
            const ln = idx + 1;
            const hl =
              ev.lineStart !== null &&
              ln >= ev.lineStart &&
              ln <= (ev.lineEnd ?? ev.lineStart);
            return `<div class="ev-line ${hl ? 'highlight' : ''}" data-ln="${ln}"><span class="ev-ln">${ln}</span><span>${esc(line)}</span></div>`;
          })
          .join('')
      : '<p class="small muted pad-md">正文不可用。</p>';

  body.innerHTML = `
    <div class="stack">
      <div class="between">
        <div class="row xs muted mono">
          <span class="pill blue">快照 #${ev.snapshotId}</span>
          <span>${esc(fmtTime(ev.snapshotCreatedAt))}</span>
          <span>来源：${ev.sourceKind === 'snapshot_blob' ? '冻结快照正文' : ev.sourceKind === 'live_verified' ? '现行文件（摘要一致）' : '不可用（未核实原件）'}</span>
          ${ev.snapshotSha256 ? `<span>快照摘要：${esc(ev.snapshotSha256.slice(0, 12))}</span>` : '<span>快照摘要：无</span>'}
          ${ev.currentSha256 ? `<span>现行摘要：${esc(ev.currentSha256.slice(0, 12))}</span>` : ''}
        </div>
        <div class="row">
          <button id="evCopyPath" type="button" class="btn quiet btn-sm">复制路径</button>
          <button id="evReveal" type="button" class="btn quiet btn-sm">在资源管理器定位</button>
        </div>
      </div>
      ${
        ev.content !== null
          ? `
            <div class="toolbar-row">
              <div class="row">
                <input id="evSearchInput" class="input input-compact" type="search" placeholder="在正文内查找关键词…" aria-label="原文内查找">
                <button id="evPrevMatch" type="button" class="btn quiet btn-sm" disabled>上一处</button>
                <button id="evNextMatch" type="button" class="btn quiet btn-sm" disabled>下一处</button>
              </div>
              <span id="evSearchCount" class="xs muted">输入关键词可快速跳转匹配行</span>
            </div>
          `
          : ''
      }
      ${ev.warning ? `<div class="banner warn banner-flush">${esc(ev.warning)}</div>` : ''}
      <div class="evidence-lines">${linesHtml}</div>
    </div>
  `;

  body.querySelector('#evCopyPath')?.addEventListener('click', () => onCopyPath(ev.relativePath));
  body.querySelector('#evReveal')?.addEventListener('click', () => onRevealFile(ev.relativePath));

  const searchInput = body.querySelector('#evSearchInput') as HTMLInputElement | null;
  if (searchInput) {
    const prevBtn = body.querySelector('#evPrevMatch') as HTMLButtonElement;
    const nextBtn = body.querySelector('#evNextMatch') as HTMLButtonElement;
    const countEl = body.querySelector('#evSearchCount') as HTMLElement;
    const lineEls = Array.from(body.querySelectorAll<HTMLElement>('.ev-line'));
    let matchedEls: HTMLElement[] = [];
    let activeMatchIdx = 0;

    const focusMatch = (idx: number) => {
      for (const el of matchedEls) el.classList.remove('ev-match-active');
      if (matchedEls.length === 0) return;
      activeMatchIdx = ((idx % matchedEls.length) + matchedEls.length) % matchedEls.length;
      const target = matchedEls[activeMatchIdx];
      target.classList.add('ev-match-active');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      countEl.textContent = `匹配 ${activeMatchIdx + 1} / ${matchedEls.length} 行`;
    };

    const runFind = () => {
      const q = searchInput.value.trim().toLowerCase();
      for (const el of lineEls) el.classList.remove('ev-match', 'ev-match-active');
      if (!q) {
        matchedEls = [];
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        countEl.textContent = '输入关键词可快速跳转匹配行';
        return;
      }
      matchedEls = lineEls.filter((el) => (el.textContent ?? '').toLowerCase().includes(q));
      for (const el of matchedEls) el.classList.add('ev-match');
      prevBtn.disabled = matchedEls.length === 0;
      nextBtn.disabled = matchedEls.length === 0;
      if (matchedEls.length === 0) {
        countEl.textContent = '未找到匹配行';
      } else {
        focusMatch(0);
      }
    };

    searchInput.addEventListener('input', runFind);
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && matchedEls.length > 0) {
        e.preventDefault();
        focusMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
      }
    });
    prevBtn.addEventListener('click', () => focusMatch(activeMatchIdx - 1));
    nextBtn.addEventListener('click', () => focusMatch(activeMatchIdx + 1));
  }

  if (!dlg.open) dlg.showModal();
  if (ev.lineStart !== null) {
    body.querySelector(`[data-ln="${ev.lineStart}"]`)?.scrollIntoView({ block: 'center' });
  }
}
