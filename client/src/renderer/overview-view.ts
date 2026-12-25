import type {
  EvidenceCitation,
  ManualDocMapping,
  ManualMappingRole,
  ProjectScopePreview,
  ProjectSnapshot,
  RepoGitOverview,
  TaskRecord,
  WorkspaceSummary,
} from '../shared/types.js';
import { esc, fmtBytes, fmtTime, ROLE_LABELS, shortHash } from './shared.js';

export type OverviewHandlers = {
  onCopyText: (text: string, label: string) => void;
  onOpenExplorer: (opts: { relativePath?: string; worktreePath?: string }) => void;
  onOpenEvidence: (snapshotId: number, citation: EvidenceCitation) => void;
  onConvertChecklistToTask: (item: { title: string; sourceFile: string; sourceLine: number }) => void;
  onBatchImportChecklists: (items: Array<{ title: string; sourceFile: string; sourceLine: number }>) => void;
  onLoadMoreCommits: () => void;
  onInspectDirtyFile: (relativePath: string) => void;
  onInspectCommit: (oid: string) => void;
};

export function renderOverviewTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  gitOverview: RepoGitOverview | null,
  existingTasks: TaskRecord[],
  handlers: OverviewHandlers,
): void {
  const ws = summary.workspace;
  const snap: ProjectSnapshot | null = summary.latestSnapshot;
  const wt = snap?.worktree ?? ws.lastWorktree;

  const dirtyFilesHtml = (() => {
    if (!wt?.isGitRepo) {
      return '<p class="small muted">当前未开启 Git 跟踪或非 Git 仓库。</p>';
    }
    if (wt.error) {
      return `<p class="small text-danger">Git 读取受限：${esc(wt.error)}</p>`;
    }
    if (!wt.dirty || wt.dirtyFiles.length === 0) {
      return '<p class="small text-success">工作区干净，没有未提交文件。</p>';
    }
    const rows = wt.dirtyFiles
      .map((f) => {
        const tone =
          f.status === 'conflicted'
            ? 'red'
            : f.status === 'staged'
              ? 'green'
              : f.status === 'untracked'
                ? 'gray'
                : 'amber';
        const isDeleted = f.code[1] === 'D' || (f.code[0] === 'D' && f.code[1] === '.');
        return `
          <tr data-dirty-path="${esc(`${f.path} ${f.originalPath ?? ''} ${f.status}`.toLowerCase())}">
            <td><span class="pill ${tone} mono">${esc(f.code.trim() || f.status)}</span></td>
            <td class="mono">${esc(f.path)}${f.originalPath ? ` <span class="muted">← ${esc(f.originalPath)}</span>` : ''}</td>
            <td>
              <div class="row">
                <button type="button" class="link-btn" data-diff-dirty="${esc(f.path)}">查看 Diff</button>
                ${isDeleted ? '<span class="xs muted">已删除</span>' : `<button type="button" class="link-btn" data-reveal-rel="${esc(f.path)}">定位</button>`}
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
    return `
      <div class="toolbar-row small muted mb-sm">
        <div class="row">
          <span>暂存 ${wt.stagedCount}</span>
          <span>未暂存 ${wt.unstagedCount}</span>
          <span>未跟踪 ${wt.untrackedCount}</span>
          ${wt.conflictedCount ? `<span class="text-danger">冲突 ${wt.conflictedCount}</span>` : ''}
          ${wt.dirtyFilesTruncated ? '<span>（前 200 项）</span>' : ''}
        </div>
        ${
          wt.dirtyFiles.length > 5
            ? '<input id="dirtyFilterInput" class="input input-compact mono" type="search" placeholder="筛选脏文件路径…" aria-label="筛选脏文件路径">'
            : ''
        }
      </div>
      <div class="scroll-260">
        <table class="data-table">
          <thead><tr><th class="col-w-78">状态</th><th>路径</th><th class="col-w-120">操作</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  })();

  const worktreesHtml = (() => {
    if (!gitOverview || !gitOverview.gitAuthorized) {
      return '<p class="small muted">未授权 Git 元数据读取。</p>';
    }
    if (!gitOverview.isGitRepo) {
      return `<p class="small muted">${gitOverview.error ? `Git 读取异常：${esc(gitOverview.error)}` : '非 Git 仓库。'}</p>`;
    }
    const wtRows = gitOverview.worktrees
      .map((item) => {
        const ab =
          item.aheadOfMain !== null && item.behindMain !== null
            ? `<span class="mono">+${item.aheadOfMain} / -${item.behindMain}</span>`
            : '<span class="muted">—</span>';
        const dirtyBadge =
          item.dirty === null
            ? '<span class="pill gray">未知</span>'
            : item.dirty
              ? `<span class="pill amber">脏 (${item.stagedCount + item.unstagedCount + item.untrackedCount})</span>`
              : '<span class="pill green">干净</span>';
        return `
          <tr>
            <td>
              <div class="row">
                <strong>${esc(item.branch ?? (item.detached ? 'detached' : 'unborn'))}</strong>
                ${item.isMain ? '<span class="pill blue">主树</span>' : ''}
                ${item.isCurrent ? '<span class="pill green">当前</span>' : ''}
                ${item.locked ? '<span class="pill amber">已锁</span>' : ''}
              </div>
              <div class="mono xs muted">${esc(item.path)}</div>
              ${item.note ? `<div class="xs muted">${esc(item.note)}</div>` : ''}
            </td>
            <td>
              ${
                item.headOid
                  ? `<button type="button" class="link-btn mono" data-copy="${esc(item.headOid)}" data-copy-label="提交号">${esc(item.shortHead)}</button>`
                  : '—'
              }
            </td>
            <td>${ab}</td>
            <td>${dirtyBadge}</td>
            <td>
              ${
                item.exists
                  ? `<button type="button" class="link-btn" data-open-wt="${esc(item.path)}">打开目录</button>`
                  : '<span class="xs muted">不可用</span>'
              }
            </td>
          </tr>
        `;
      })
      .join('');

    const extraBranches = gitOverview.uncheckedOutBranches.length
      ? `
        <div class="mt-sm small">
          <span class="muted">其他未检出本地分支 (${gitOverview.uncheckedOutBranches.length})：</span>
          <div class="row mt-xs">
            ${gitOverview.uncheckedOutBranches
              .slice(0, 16)
              .map(
                (b) =>
                  `<span class="pill gray mono">${esc(b.branch)}${b.shortOid ? ` @ ${esc(b.shortOid)}` : ''}</span>`,
              )
              .join('')}
          </div>
        </div>
      `
      : '';

    return `
      <div class="xs muted mb-xs">
        主线基准：<code>${esc(gitOverview.mainlineBranch ?? '无')}</code> · 共 ${gitOverview.worktrees.length} 个工作树
      </div>
      <div class="scroll-x">
        <table class="data-table">
          <thead><tr><th>分支与路径</th><th>HEAD</th><th>相对主线</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>${wtRows || '<tr><td colspan="5" class="muted">暂无工作树记录</td></tr>'}</tbody>
        </table>
      </div>
      ${extraBranches}
    `;
  })();

  const commitsHtml = (() => {
    if (!gitOverview || !gitOverview.isGitRepo || !gitOverview.gitAuthorized) {
      return '<p class="small muted">无 Git 提交历史。</p>';
    }
    if (gitOverview.commits.length === 0) {
      return '<p class="small muted">暂无提交记录。</p>';
    }
    const rows = gitOverview.commits
      .map(
        (c) => `
          <tr data-commit-search="${esc(`${c.shortOid} ${c.oid} ${c.subject} ${c.authorName}`.toLowerCase())}">
            <td class="col-w-90">
              <button type="button" class="link-btn mono" data-copy="${esc(c.oid)}" data-copy-label="完整提交号" title="点击复制完整提交号">${esc(c.shortOid)}</button>
            </td>
            <td>
              <button type="button" class="link-btn commit-subject-btn" data-diff-commit="${esc(c.oid)}" title="查看此提交的改动详情">${esc(c.subject)}</button>
            </td>
            <td class="small muted col-w-120">${esc(c.authorName || '—')}</td>
            <td class="xs muted mono col-w-145">${esc(fmtTime(c.authoredAt))}</td>
            <td class="col-w-84">
              <button type="button" class="link-btn" data-diff-commit="${esc(c.oid)}">查看改动</button>
            </td>
          </tr>
        `,
      )
      .join('');
    return `
      ${
        gitOverview.commits.length > 5
          ? '<div class="mb-sm"><input id="commitFilterInput" class="input input-compact" type="search" placeholder="筛选提交说明、作者或 SHA…" aria-label="筛选提交历史"></div>'
          : ''
      }
      <div class="scroll-300">
        <table class="data-table">
          <thead><tr><th>提交</th><th>说明</th><th>作者</th><th>时间</th><th>差异</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${
        gitOverview.commitsTruncated
          ? '<div class="mt-sm"><button id="btnMoreCommits" type="button" class="btn quiet btn-sm">加载更多历史提交</button></div>'
          : ''
      }
    `;
  })();

  const mappedHtml =
    snap && snap.overview.mappedSections.length > 0
      ? snap.overview.mappedSections
          .map(
            (m) => `
              <div class="item-card">
                <div class="between">
                  <div class="row">
                    <span class="pill blue">${esc(ROLE_LABELS[m.role])}</span>
                    <strong>${esc(m.sectionTitle)}</strong>
                    ${m.autoDetected ? '<span class="pill gray">自动识别</span>' : '<span class="pill green">手动映射</span>'}
                  </div>
                  <button type="button" class="link-btn mono" data-ev-rel="${esc(m.citation.relativePath)}" data-ev-loc="${esc(m.citation.locator)}" data-ev-ls="${m.citation.lineStart ?? ''}" data-ev-le="${m.citation.lineEnd ?? ''}">
                    ${esc(m.citation.relativePath)}${m.citation.lineStart ? `:L${m.citation.lineStart}` : ''}
                  </button>
                </div>
                ${
                  m.items.length
                    ? `<ul class="small mt-xs bullet-list">${m.items.map((it) => `<li>${esc(it)}</li>`).join('')}</ul>`
                    : `<p class="small muted mt-xs">${esc(m.excerpt)}</p>`
                }
              </div>
            `,
          )
          .join('')
      : '<p class="small muted">尚未匹配到状态/计划章节，可在「范围与映射」标签页通过下拉框选择文档章节。</p>';

  const docsHtml =
    snap && snap.overview.docs.length > 0
      ? snap.overview.docs
          .map((d) => {
            const pct = d.checklistTotal > 0 ? Math.round((d.checklistDone / d.checklistTotal) * 100) : null;
            return `
              <div class="item-card">
                <div class="between">
                  <div>
                    <strong>${esc(d.title)}</strong>
                    <span class="mono xs muted ml-xs">${esc(d.relativePath)}</span>
                  </div>
                  <div class="row">
                    <span class="xs muted">${d.lineCount} 行 · ${fmtBytes(d.sizeBytes)} · ${d.headings.length} 标题</span>
                    <button type="button" class="link-btn" data-ev-rel="${esc(d.relativePath)}" data-ev-loc="${esc(d.title)}" data-ev-ls="1" data-ev-le="${Math.min(40, d.lineCount)}">查看原文</button>
                    <button type="button" class="link-btn" data-reveal-rel="${esc(d.relativePath)}">定位</button>
                  </div>
                </div>
                ${d.excerpt ? `<p class="small muted mt-xs">${esc(d.excerpt)}</p>` : ''}
                ${
                  pct !== null
                    ? `
                      <div class="between xs muted mt-xs">
                        <span>Markdown 复选框进度：${d.checklistDone} / ${d.checklistTotal}</span>
                        <span>${pct}%</span>
                      </div>
                      <progress class="doc-progress mt-xs" value="${d.checklistDone}" max="${d.checklistTotal}"></progress>
                    `
                    : ''
                }
              </div>
            `;
          })
          .join('')
      : '<p class="small muted">暂未捕获到已跟踪文档，请检查「范围与映射」。</p>';

  const activeTasks = existingTasks.filter((t) => t.status !== 'archived');
  const importedLocs = new Set(
    activeTasks.filter((t) => t.sourceFile && t.sourceLine !== null).map((t) => `${t.sourceFile}#${t.sourceLine}`),
  );
  const importedTitles = new Set(activeTasks.map((t) => t.title.trim().toLowerCase()));
  const isChecklistImported = (c: { relativePath: string; line: number; text: string }) =>
    importedLocs.has(`${c.relativePath}#${c.line}`) || importedTitles.has(c.text.trim().toLowerCase());

  const unimportedChecklists =
    snap?.overview.checklists.filter((c) => !c.checked && !isChecklistImported(c)) ?? [];

  const checklistsHtml =
    snap && snap.overview.checklists.length > 0
      ? `
        <div class="stack scroll-320">
          ${snap.overview.checklists
            .map((c) => {
              const alreadyImported = !c.checked && isChecklistImported(c);
              return `
                <div class="between item-card">
                  <div class="row">
                    <span class="pill ${c.checked ? 'green' : 'gray'}">${c.checked ? '✓' : '○'}</span>
                    <div>
                      <div class="${c.checked ? 'text-strike' : ''}">${esc(c.text)}</div>
                      <div class="xs muted mono">${esc(c.relativePath)}:L${c.line} · ${esc(c.sectionTitle)}</div>
                    </div>
                  </div>
                  <div class="row">
                    <button type="button" class="link-btn" data-ev-rel="${esc(c.relativePath)}" data-ev-loc="${esc(c.citation.locator)}" data-ev-ls="${c.line}" data-ev-le="${c.line}">原文</button>
                    ${
                      c.checked
                        ? ''
                        : alreadyImported
                          ? '<span class="pill blue">已转任务</span>'
                          : `<button type="button" class="btn quiet btn-sm" data-to-task-title="${esc(c.text)}" data-to-task-file="${esc(c.relativePath)}" data-to-task-line="${c.line}">转为任务</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      `
      : '<p class="small muted">跟踪文档中未发现 Markdown 复选框（<code>- [ ]</code> / <code>- [x]</code>）。</p>';

  const gapsHtml =
    snap && snap.overview.gaps.length > 0
      ? `
        <div class="panel">
          <h3>文档与仓库提示 (${snap.overview.gaps.length})</h3>
          <div class="stack mt-sm">
            ${snap.overview.gaps
              .map(
                (g) => `
                  <div class="item-card ${g.severity === 'error' ? 'fail' : g.severity === 'warn' ? 'revisit' : ''}">
                    <div class="between">
                      <strong>${esc(g.title)}</strong>
                      <span class="pill ${g.severity === 'error' ? 'red' : g.severity === 'warn' ? 'amber' : 'blue'}">${esc(g.severity)}</span>
                    </div>
                    <p class="small muted mt-xs">${esc(g.detail)}</p>
                  </div>
                `,
              )
              .join('')}
          </div>
        </div>
      `
      : '';

  container.innerHTML = `
    ${gapsHtml}

    <div class="cols-2">
      <div class="panel">
        <div class="between">
          <h3>Git 工作副本与脏文件</h3>
          ${
            wt?.head
              ? `<button type="button" class="link-btn mono" data-copy="${esc(wt.head)}" data-copy-label="HEAD 提交号">复制 HEAD (${esc(shortHash(wt.head))})</button>`
              : ''
          }
        </div>
        <div class="mt-sm">${dirtyFilesHtml}</div>
      </div>

      <div class="panel">
        <h3>Worktrees 与分支对照</h3>
        <div class="mt-sm">${worktreesHtml}</div>
      </div>
    </div>

    <div class="panel">
      <div class="between">
        <h3>最近提交历史</h3>
        <span class="xs muted">${gitOverview?.shallow ? '浅克隆仓库' : '只读本地对象库'}</span>
      </div>
      <div class="mt-sm">${commitsHtml}</div>
    </div>

    <div class="cols-2">
      <div class="panel">
        <h3>文档章节摘要（手动映射 / 自动提取）</h3>
        <div class="stack mt-sm">${mappedHtml}</div>
      </div>

      <div class="panel">
        <div class="between">
          <h3>文档复选框清单</h3>
          <div class="row">
            ${
              unimportedChecklists.length > 0
                ? `<button id="btnBatchImportChecklists" type="button" class="btn quiet btn-sm">批量转入未导入项 (${unimportedChecklists.length})</button>`
                : ''
            }
            <span class="pill gray">${snap ? `${snap.overview.checklistDone}/${snap.overview.checklistTotal}` : '0/0'}</span>
          </div>
        </div>
        <div class="mt-sm">${checklistsHtml}</div>
      </div>
    </div>

    <div class="panel">
      <h3>已跟踪文档 (${snap?.overview.docs.length ?? 0})</h3>
      <div class="stack mt-sm">${docsHtml}</div>
    </div>
  `;

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
    btn.addEventListener('click', () => handlers.onCopyText(btn.dataset.copy!, btn.dataset.copyLabel ?? '文本'));
  }
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-reveal-rel]')) {
    btn.addEventListener('click', () => handlers.onOpenExplorer({ relativePath: btn.dataset.revealRel! }));
  }
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-open-wt]')) {
    btn.addEventListener('click', () => handlers.onOpenExplorer({ worktreePath: btn.dataset.openWt! }));
  }
  if (snap) {
    for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-ev-rel]')) {
      btn.addEventListener('click', () => {
        const ls = btn.dataset.evLs ? Number(btn.dataset.evLs) : null;
        const le = btn.dataset.evLe ? Number(btn.dataset.evLe) : null;
        handlers.onOpenEvidence(snap.id, {
          relativePath: btn.dataset.evRel!,
          locator: btn.dataset.evLoc ?? btn.dataset.evRel!,
          lineStart: Number.isFinite(ls) ? ls : null,
          lineEnd: Number.isFinite(le) ? le : null,
          excerpt: '',
          fileSha256: null,
        });
      });
    }
  }
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-to-task-title]')) {
    btn.addEventListener('click', () =>
      handlers.onConvertChecklistToTask({
        title: btn.dataset.toTaskTitle!,
        sourceFile: btn.dataset.toTaskFile!,
        sourceLine: Number(btn.dataset.toTaskLine!),
      }),
    );
  }
  container.querySelector('#btnBatchImportChecklists')?.addEventListener('click', () => {
    if (unimportedChecklists.length === 0) return;
    handlers.onBatchImportChecklists(
      unimportedChecklists.map((c) => ({
        title: c.text,
        sourceFile: c.relativePath,
        sourceLine: c.line,
      })),
    );
  });

  const dirtyFilter = container.querySelector('#dirtyFilterInput') as HTMLInputElement | null;
  dirtyFilter?.addEventListener('input', () => {
    const q = dirtyFilter.value.trim().toLowerCase();
    for (const tr of container.querySelectorAll<HTMLTableRowElement>('tr[data-dirty-path]')) {
      tr.classList.toggle('hidden', Boolean(q) && !(tr.dataset.dirtyPath ?? '').includes(q));
    }
  });

  const commitFilter = container.querySelector('#commitFilterInput') as HTMLInputElement | null;
  commitFilter?.addEventListener('input', () => {
    const q = commitFilter.value.trim().toLowerCase();
    for (const tr of container.querySelectorAll<HTMLTableRowElement>('tr[data-commit-search]')) {
      tr.classList.toggle('hidden', Boolean(q) && !(tr.dataset.commitSearch ?? '').includes(q));
    }
  });

  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-diff-dirty]')) {
    btn.addEventListener('click', () => handlers.onInspectDirtyFile(btn.dataset.diffDirty!));
  }
  for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-diff-commit]')) {
    btn.addEventListener('click', () => handlers.onInspectCommit(btn.dataset.diffCommit!));
  }
  container.querySelector('#btnMoreCommits')?.addEventListener('click', handlers.onLoadMoreCommits);
}

export type ScopeTabHandlers = {
  onReloadDiscovery: () => void;
  onDirty?: () => void;
  onSaveScope: (payload: {
    allowedPaths: string[];
    manualMappings: ManualDocMapping[];
    allowGit: boolean;
    allowRetainHistory: boolean;
    notificationsEnabled: boolean;
    pollIntervalMs: number | null;
  }) => void;
};

export function renderScopeTab(
  container: HTMLElement,
  summary: WorkspaceSummary,
  preview: ProjectScopePreview | null,
  handlers: ScopeTabHandlers,
): void {
  const ws = summary.workspace;
  const scope = ws.projectScope;
  const candidateDocs = preview?.availableDocs ?? [];
  const docMap = new Map(candidateDocs.map((d) => [d.relativePath, d]));
  const allDocPaths = [...new Set([...candidateDocs.map((d) => d.relativePath), ...scope.allowedPaths])].sort();

  const currentMappings: ManualDocMapping[] = scope.manualMappings.map((m) => ({ ...m }));

  const renderMappingRows = (mappings: ManualDocMapping[]) => {
    const host = container.querySelector('#mappingRowsHost');
    if (!host) return;
    if (mappings.length === 0) {
      host.innerHTML = '<p class="small muted">尚未配置手动章节映射（留空时工作台将自动识别常见状态与计划标题）。</p>';
      return;
    }
    host.innerHTML = mappings
      .map((m, idx) => {
        const headings = docMap.get(m.relativePath)?.headings ?? [];
        const docOptions = allDocPaths
          .map((p) => `<option value="${esc(p)}" ${p === m.relativePath ? 'selected' : ''}>${esc(p)}</option>`)
          .join('');
        const headingOptions = [
          `<option value="">（整个文档 / 首章节）</option>`,
          ...headings.map(
            (h) =>
              `<option value="${esc(h.title)}" ${h.title === m.sectionHeading ? 'selected' : ''}>${'—'.repeat(h.level - 1)} ${esc(h.title)} (L${h.line})</option>`,
          ),
          ...(m.sectionHeading && !headings.some((h) => h.title === m.sectionHeading)
            ? [`<option value="${esc(m.sectionHeading)}" selected>${esc(m.sectionHeading)}（自定义）</option>`]
            : []),
        ].join('');
        const roleOptions = (Object.keys(ROLE_LABELS) as ManualMappingRole[])
          .map((r) => `<option value="${r}" ${r === m.role ? 'selected' : ''}>${esc(ROLE_LABELS[r])}</option>`)
          .join('');
        return `
          <div class="row item-card" data-map-idx="${idx}">
            <div class="map-col-role">
              <label class="xs muted">语义角色</label>
              <select class="map-role">${roleOptions}</select>
            </div>
            <div class="map-col-file">
              <label class="xs muted">跟踪文档</label>
              <select class="map-file">${docOptions}</select>
            </div>
            <div class="map-col-heading">
              <label class="xs muted">章节标题（自动提取下拉）</label>
              <select class="map-heading">${headingOptions}</select>
            </div>
            <button type="button" class="btn danger btn-sm map-del self-end">删除</button>
          </div>
        `;
      })
      .join('');

    for (const row of host.querySelectorAll<HTMLElement>('[data-map-idx]')) {
      const idx = Number(row.dataset.mapIdx);
      row.querySelector<HTMLSelectElement>('.map-role')?.addEventListener('change', (e) => {
        mappings[idx].role = (e.target as HTMLSelectElement).value as ManualMappingRole;
        handlers.onDirty?.();
      });
      row.querySelector<HTMLSelectElement>('.map-file')?.addEventListener('change', (e) => {
        mappings[idx].relativePath = (e.target as HTMLSelectElement).value;
        mappings[idx].sectionHeading = null;
        handlers.onDirty?.();
        renderMappingRows(mappings);
      });
      row.querySelector<HTMLSelectElement>('.map-heading')?.addEventListener('change', (e) => {
        const val = (e.target as HTMLSelectElement).value;
        mappings[idx].sectionHeading = val || null;
        handlers.onDirty?.();
      });
      row.querySelector<HTMLButtonElement>('.map-del')?.addEventListener('click', () => {
        mappings.splice(idx, 1);
        handlers.onDirty?.();
        renderMappingRows(mappings);
      });
    }
  };

  container.innerHTML = `
    <div class="panel">
      <div class="between">
        <div>
          <h3>跟踪文档范围（自动发现根目录与 docs / adr / plans / design）</h3>
          <p class="small muted">${preview ? `共发现 ${candidateDocs.length} 份 Markdown/文本文档，已提取标题结构供下方下拉映射。` : '正在加载磁盘文档结构…如未显示可点击右侧「重新扫描磁盘文档」。'}</p>
        </div>
        <button id="btnRescanDocs" class="btn quiet btn-sm" type="button">重新扫描磁盘文档</button>
      </div>

      <div class="check-scroll mt-sm" id="scopeFileChecks">
        ${
          allDocPaths.length
            ? allDocPaths
                .map((p) => {
                  const info = docMap.get(p);
                  const checked = scope.allowedPaths.includes(p);
                  return `
                    <label class="check-row">
                      <input type="checkbox" class="scope-doc-cb" value="${esc(p)}" ${checked ? 'checked' : ''}>
                      <span>
                        <code class="mono">${esc(p)}</code>
                        ${
                          info
                            ? `<span class="xs muted"> · ${fmtBytes(info.sizeBytes)} · ${info.headings.length} 标题 · ${esc(info.purpose)}</span>`
                            : '<span class="xs muted"> · 手动添加 / 当前未扫描到</span>'
                        }
                      </span>
                    </label>
                  `;
                })
                .join('')
            : '<p id="scopeNoDocsHint" class="small muted">目录中未发现默认 Markdown 文档，可在下方手动添加相对路径。</p>'
        }
      </div>

      <div class="row mt-sm">
        <input
          id="inpCustomScopePath"
          class="input input-compact mono"
          type="text"
          placeholder="手动添加相对路径，如 packages/core/README.md"
          aria-label="手动添加跟踪文档相对路径"
        >
        <button id="btnAddCustomScopePath" class="btn quiet btn-sm" type="button">+ 添加跟踪路径</button>
        <span id="customScopePathMsg" class="xs muted"></span>
      </div>

      <div class="mt-md">
        <div class="between">
          <h3>文档章节映射（下拉选择标题）</h3>
          <button id="btnAddMapping" class="btn quiet btn-sm" type="button" ${allDocPaths.length === 0 ? 'disabled' : ''}>+ 新增映射</button>
        </div>
        <div id="mappingRowsHost" class="stack mt-sm"></div>
      </div>

      <div class="form-grid mt-md">
        <label class="check-row item-card">
          <input id="cbAllowGit" type="checkbox" ${scope.allowGit ? 'checked' : ''}>
          <span><strong>启用只读 Git 检查</strong><br><span class="xs muted">读取分支、HEAD、脏文件清单、提交历史与关联工作树</span></span>
        </label>
        <label class="check-row item-card">
          <input id="cbRetainHistory" type="checkbox" ${scope.allowRetainHistory ? 'checked' : ''}>
          <span><strong>保留快照正文历史</strong><br><span class="xs muted">用于逐行快照 Diff 与历史原文回看（关闭会清理旧正文）</span></span>
        </label>
        <label class="check-row item-card">
          <input id="cbNotify" type="checkbox" ${ws.notificationsEnabled ? 'checked' : ''}>
          <span><strong>文件监听与变更提醒</strong><br><span class="xs muted">目录保存时防抖自动刷新，窗口未聚焦时发送系统通知</span></span>
        </label>
        <div class="item-card">
          <label class="field-label" for="inpPollSec">独立轮询间隔（秒，留空使用全局默认）</label>
          <input id="inpPollSec" class="input" type="number" min="5" max="3600" placeholder="跟随全局设置" value="${ws.pollIntervalMs ? Math.round(ws.pollIntervalMs / 1000) : ''}">
        </div>
      </div>

      <div class="row mt-md">
        <button id="btnSaveScope" class="btn primary" type="button">保存配置并立即核对</button>
      </div>
    </div>
  `;

  renderMappingRows(currentMappings);

  for (const el of container.querySelectorAll<HTMLInputElement>('.scope-doc-cb, #cbAllowGit, #cbRetainHistory, #cbNotify, #inpPollSec')) {
    el.addEventListener('change', () => handlers.onDirty?.());
    if (el.id === 'inpPollSec') el.addEventListener('input', () => handlers.onDirty?.());
  }

  const customPathInput = container.querySelector('#inpCustomScopePath') as HTMLInputElement;
  const customPathMsg = container.querySelector('#customScopePathMsg') as HTMLElement;
  const addCustomScopePath = () => {
    const clean = customPathInput.value
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (!clean) return;
    const segs = clean.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..' || s.includes(':'))) {
      customPathMsg.textContent = '请输入仓库内的合法相对路径（禁止 .. 或绝对路径）。';
      return;
    }
    const existingCb = Array.from(container.querySelectorAll<HTMLInputElement>('.scope-doc-cb')).find(
      (cb) => cb.value.toLowerCase() === clean.toLowerCase(),
    );
    if (existingCb) {
      existingCb.checked = true;
      customPathInput.value = '';
      customPathMsg.textContent = `已勾选现有路径：${existingCb.value}`;
      handlers.onDirty?.();
      return;
    }
    const checksHost = container.querySelector('#scopeFileChecks')!;
    checksHost.querySelector('#scopeNoDocsHint')?.remove();
    const label = document.createElement('label');
    label.className = 'check-row';
    label.innerHTML = `<input type="checkbox" class="scope-doc-cb" value="${esc(clean)}" checked><span><code class="mono">${esc(clean)}</code><span class="xs muted"> · 手动添加（保存后生效）</span></span>`;
    label.querySelector('input')?.addEventListener('change', () => handlers.onDirty?.());
    checksHost.appendChild(label);
    allDocPaths.push(clean);
    allDocPaths.sort();
    const addMapBtn = container.querySelector('#btnAddMapping') as HTMLButtonElement | null;
    if (addMapBtn) addMapBtn.disabled = false;
    renderMappingRows(currentMappings);
    customPathInput.value = '';
    customPathMsg.textContent = `已添加：${clean}（点击下方「保存配置并立即核对」生效）`;
    handlers.onDirty?.();
  };
  container.querySelector('#btnAddCustomScopePath')?.addEventListener('click', addCustomScopePath);
  customPathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCustomScopePath();
    }
  });

  container.querySelector('#btnRescanDocs')?.addEventListener('click', handlers.onReloadDiscovery);
  container.querySelector('#btnAddMapping')?.addEventListener('click', () => {
    const firstPath =
      Array.from(container.querySelectorAll<HTMLInputElement>('.scope-doc-cb:checked'))[0]?.value ?? allDocPaths[0];
    if (!firstPath) return;
    currentMappings.push({ relativePath: firstPath, sectionHeading: null, role: 'status' });
    handlers.onDirty?.();
    renderMappingRows(currentMappings);
  });

  container.querySelector('#btnSaveScope')?.addEventListener('click', () => {
    const checkedPaths = Array.from(container.querySelectorAll<HTMLInputElement>('.scope-doc-cb:checked')).map(
      (cb) => cb.value,
    );
    // Auto-include files explicitly referenced by manual mappings so user mappings are never silently dropped.
    const allowedPaths = [...new Set([...checkedPaths, ...currentMappings.map((m) => m.relativePath)])];
    const pollRaw = (container.querySelector('#inpPollSec') as HTMLInputElement).value.trim();
    const pollIntervalMs = pollRaw ? Math.max(5, Number(pollRaw)) * 1000 : null;
    handlers.onSaveScope({
      allowedPaths,
      manualMappings: currentMappings,
      allowGit: (container.querySelector('#cbAllowGit') as HTMLInputElement).checked,
      allowRetainHistory: (container.querySelector('#cbRetainHistory') as HTMLInputElement).checked,
      notificationsEnabled: (container.querySelector('#cbNotify') as HTMLInputElement).checked,
      pollIntervalMs: Number.isFinite(pollIntervalMs) ? pollIntervalMs : null,
    });
  });
}
