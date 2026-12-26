import type { GitPatchFile, GitPatchView, GlobalSearchHit } from '../shared/types.js';
import { esc, fmtTime } from './shared.js';

function renderPatchFileCard(file: GitPatchFile, index: number): string {
  const tone =
    file.changeType === 'added'
      ? 'green'
      : file.changeType === 'deleted'
        ? 'red'
        : file.changeType === 'renamed'
          ? 'blue'
          : 'amber';
  const typeLabel =
    file.changeType === 'added'
      ? '新增'
      : file.changeType === 'deleted'
        ? '删除'
        : file.changeType === 'renamed'
          ? '重命名'
          : '修改';

  const bodyHtml = file.binary
    ? `<div class="small muted pad-md">${esc(file.note ?? '二进制文件，略过文本行差异。')}</div>`
    : file.hunks.length === 0
      ? `<div class="small muted pad-md">${esc(file.note ?? '无文本行差异。')}</div>`
      : `
        <div class="diff-table-wrap">
          <table class="diff-table">
            <tbody>
              ${file.hunks
                .map(
                  (h) => `
                    <tr class="diff-hunk-row">
                      <td colspan="4">@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@</td>
                    </tr>
                    ${h.lines
                      .map((line) => {
                        const cls = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : 'ctx';
                        const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
                        return `
                          <tr class="diff-line ${cls}">
                            <td class="diff-ln">${line.oldLine ?? ''}</td>
                            <td class="diff-ln">${line.newLine ?? ''}</td>
                            <td class="diff-sign">${sign}</td>
                            <td>${esc(line.text)}</td>
                          </tr>
                        `;
                      })
                      .join('')}
                  `,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;

  return `
    <div id="git-patch-file-${index}" class="diff-file-card">
      <div class="diff-file-header">
        <div class="row">
          <span class="pill ${tone}">${typeLabel}</span>
          <strong class="mono">${esc(file.path)}</strong>
          ${file.oldPath ? `<span class="xs muted mono">← ${esc(file.oldPath)}</span>` : ''}
        </div>
        <div class="row mono xs">
          <span class="text-success">+${file.addedLines}</span>
          <span class="text-danger">-${file.removedLines}</span>
        </div>
      </div>
      ${file.note && file.hunks.length > 0 ? `<div class="xs muted diff-note-bar">${esc(file.note)}</div>` : ''}
      ${bodyHtml}
    </div>
  `;
}

export function openGitDiffModal(
  view: GitPatchView,
  handlers: {
    onCopy: (text: string, label: string) => void;
    onRevealFile?: (relativePath: string) => void;
  },
): void {
  const dlg = document.getElementById('gitDiffDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('gitDiffTitle')!;
  const body = document.getElementById('gitDiffBody')!;

  titleEl.textContent =
    view.mode === 'commit'
      ? `提交改动 · ${view.shortOid ?? view.title}`
      : `实时文件差异 · ${view.title}`;

  const errorBanner = view.error
    ? `<div class="banner error banner-flush">无法读取 Git 差异：${esc(view.error)}</div>`
    : '';

  const jumpBar =
    view.files.length > 1
      ? `
        <div class="diff-jump-bar" aria-label="改动文件快速跳转">
          ${view.files
            .map(
              (f, idx) =>
                `<button type="button" class="diff-jump-chip mono" data-jump-idx="${idx}">${esc(f.path)} <span class="text-success">+${f.addedLines}</span>/<span class="text-danger">-${f.removedLines}</span></button>`,
            )
            .join('')}
        </div>
      `
      : '';

  const canRevealDirty =
    view.mode === 'dirty_file' &&
    Boolean(handlers.onRevealFile) &&
    !view.error &&
    view.files[0]?.changeType !== 'deleted';

  body.innerHTML = `
    <div class="stack">
      <div class="between">
        <div>
          <strong>${esc(view.title)}</strong>
          <div class="row xs muted mt-xs mono">
            <span>${esc(view.subtitle)}</span>
            ${view.authoredAt ? `<span>${esc(fmtTime(view.authoredAt))}</span>` : ''}
          </div>
        </div>
        <div class="row">
          <span class="pill gray">文件 ${view.files.length}</span>
          <span class="pill green mono">+${view.totalAdded}</span>
          <span class="pill red mono">-${view.totalRemoved}</span>
          ${view.oid ? '<button id="gitDiffCopyOid" type="button" class="btn quiet btn-sm">复制提交号</button>' : ''}
          ${view.rawPatch ? '<button id="gitDiffCopyPatch" type="button" class="btn primary btn-sm">复制 Patch</button>' : ''}
          ${canRevealDirty ? '<button id="gitDiffReveal" type="button" class="btn quiet btn-sm">定位文件</button>' : ''}
        </div>
      </div>

      ${view.body ? `<pre class="code-box code-box-sm">${esc(view.body)}</pre>` : ''}
      ${errorBanner}
      ${view.truncated ? '<div class="banner warn banner-flush">差异内容超过安全预览上限，已截断展示；如需完整补丁请在本地终端运行 git show / git diff。</div>' : ''}
      ${jumpBar}
      ${
        !view.error && view.files.length === 0
          ? '<p class="small muted pad-md">没有可展示的文本差异（相对 HEAD 无未提交改动，或该提交未修改文件内容）。</p>'
          : view.files.map((f, idx) => renderPatchFileCard(f, idx)).join('')
      }
    </div>
  `;

  body.querySelector('#gitDiffCopyOid')?.addEventListener('click', () => {
    if (view.oid) handlers.onCopy(view.oid, '完整提交号');
  });
  body.querySelector('#gitDiffCopyPatch')?.addEventListener('click', () => {
    handlers.onCopy(view.rawPatch, '差异 Patch');
  });
  body.querySelector('#gitDiffReveal')?.addEventListener('click', () => {
    handlers.onRevealFile?.(view.title);
  });
  for (const btn of body.querySelectorAll<HTMLButtonElement>('[data-jump-idx]')) {
    btn.addEventListener('click', () => {
      const target = body.querySelector(`#git-patch-file-${btn.dataset.jumpIdx}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  if (!dlg.open) dlg.showModal();
}

export function openGlobalSearchModal(handlers: {
  onSearch: (query: string) => Promise<GlobalSearchHit[]>;
  onSelect: (hit: GlobalSearchHit) => void;
}): void {
  const dlg = document.getElementById('searchDialog') as HTMLDialogElement;
  if (dlg.open) {
    const existingInput = dlg.querySelector<HTMLInputElement>('#globalSearchInput');
    existingInput?.focus();
    existingInput?.select();
    return;
  }
  const body = document.getElementById('searchBody')!;

  let currentHits: GlobalSearchHit[] = [];
  let activeIdx = 0;
  let reqSeq = 0;
  let debounceTimer: number | undefined;

  body.innerHTML = `
    <div class="stack">
      <input
        id="globalSearchInput"
        class="input search-palette-input"
        type="search"
        placeholder="输入关键词检索项目、决策、反证、任务、历史归档，以及文档路径/标题/章节名/摘要…"
        autocomplete="off"
        aria-label="跨项目全局检索"
      >
      <div class="between xs muted">
        <span id="globalSearchCount">快速直达全部项目与待处理事项</span>
        <span>↑ / ↓ 选择 · Enter 直达 · Esc 关闭</span>
      </div>
      <div id="globalSearchResults" class="search-list" role="listbox" aria-label="检索结果"></div>
    </div>
  `;

  const input = body.querySelector('#globalSearchInput') as HTMLInputElement;
  const countEl = body.querySelector('#globalSearchCount')!;
  const resultsEl = body.querySelector('#globalSearchResults')!;

  const choose = (hit: GlobalSearchHit) => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    if (dlg.open) dlg.close('selected');
    handlers.onSelect(hit);
  };

  const renderResults = (query: string) => {
    if (currentHits.length === 0) {
      countEl.textContent = query.trim() ? '无匹配结果' : '暂无已接入项目';
      resultsEl.innerHTML = `<p class="small muted pad-md">${query.trim() ? '没有找到匹配的项目、任务、决策、反证、历史归档或文档路径/标题/章节名/摘要。' : '请先点击顶部「+ 添加项目」接入本地目录。'}</p>`;
      return;
    }

    countEl.textContent = query.trim()
      ? `找到 ${currentHits.length} 条匹配结果`
      : `快速导航 · ${currentHits.length} 项（文档检索覆盖路径、标题、章节名与摘要）`;

    resultsEl.innerHTML = currentHits
      .map((hit, idx) => {
        const badgeTone =
          hit.severity === 'error'
            ? 'red'
            : hit.severity === 'warn'
              ? 'amber'
              : hit.kind === 'workspace'
                ? 'blue'
                : 'gray';
        return `
          <button
            type="button"
            class="search-item ${idx === activeIdx ? 'active' : ''}"
            role="option"
            aria-selected="${idx === activeIdx ? 'true' : 'false'}"
            data-hit-idx="${idx}"
          >
            <div class="between">
              <div class="row">
                <span class="pill ${badgeTone}">${esc(hit.badge)}</span>
                <strong>${esc(hit.title)}</strong>
              </div>
              ${hit.kind !== 'workspace' ? `<span class="pill gray xs">${esc(hit.workspaceLabel)}</span>` : ''}
            </div>
            <div class="mono xs muted mt-xs">${esc(hit.subtitle)}</div>
            ${hit.snippet ? `<div class="small muted mt-xs">${esc(hit.snippet)}</div>` : ''}
          </button>
        `;
      })
      .join('');

    for (const btn of resultsEl.querySelectorAll<HTMLButtonElement>('[data-hit-idx]')) {
      btn.addEventListener('click', () => {
        const hit = currentHits[Number(btn.dataset.hitIdx)];
        if (hit) choose(hit);
      });
    }
  };

  const updateActiveHighlight = () => {
    const items = resultsEl.querySelectorAll<HTMLButtonElement>('[data-hit-idx]');
    items.forEach((el, idx) => {
      const isAct = idx === activeIdx;
      el.classList.toggle('active', isAct);
      el.setAttribute('aria-selected', isAct ? 'true' : 'false');
      if (isAct) el.scrollIntoView({ block: 'nearest' });
    });
  };

  const runSearch = async (query: string) => {
    const mySeq = ++reqSeq;
    try {
      const hits = await handlers.onSearch(query);
      if (mySeq !== reqSeq || !dlg.open) return;
      currentHits = hits;
      activeIdx = 0;
      renderResults(query);
    } catch (err) {
      if (mySeq !== reqSeq || !dlg.open) return;
      resultsEl.innerHTML = `<div class="banner error banner-flush">${esc(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  input.addEventListener('input', () => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => void runSearch(input.value), 90);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (currentHits.length > 0) {
        activeIdx = (activeIdx + 1) % currentHits.length;
        updateActiveHighlight();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (currentHits.length > 0) {
        activeIdx = (activeIdx - 1 + currentHits.length) % currentHits.length;
        updateActiveHighlight();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = currentHits[activeIdx];
      if (hit) choose(hit);
    }
  });

  dlg.addEventListener(
    'close',
    () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      reqSeq += 1;
      currentHits = [];
      resultsEl.innerHTML = '';
    },
    { once: true },
  );

  dlg.showModal();
  input.focus();
  void runSearch('');
}
