import type { FileTextDiff, ProjectSnapshot, SnapshotDiffResult } from '../shared/types.js';
import { esc, fmtTime, shortHash } from './shared.js';

export type DiffViewState = {
  beforeId: number | null;
  afterId: number | null; // null when compareLive === true
  compareLive: boolean;
  result: SnapshotDiffResult | null;
  fileFilter?: string;
};

export type DiffTabHandlers = {
  onSelectCompare: (beforeId: number | null, afterId: number | null, compareLive: boolean) => void;
  onCopyDiff?: (text: string) => void;
  onFilterChange?: (query: string) => void;
};

function serializeSnapshotDiff(diff: SnapshotDiffResult, files: FileTextDiff[]): string {
  const parts: string[] = [
    `# ${diff.beforeLabel} -> ${diff.afterLabel}`,
    `# HEAD: ${diff.beforeHead ?? 'none'} -> ${diff.afterHead ?? 'none'}`,
    '',
  ];
  for (const f of files) {
    parts.push(`--- a/${f.relativePath}`);
    parts.push(`+++ b/${f.relativePath}`);
    if (f.hunks.length === 0 && f.note) {
      parts.push(`# ${f.note}`);
    }
    for (const h of f.hunks) {
      parts.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
      for (const line of h.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
        parts.push(`${prefix}${line.text}`);
      }
    }
    parts.push('');
  }
  return parts.join('\n').trimEnd() + '\n';
}

export function renderDiffTab(
  container: HTMLElement,
  snapshots: ProjectSnapshot[],
  state: DiffViewState,
  handlers: DiffTabHandlers,
): void {
  if (snapshots.length === 0) {
    container.innerHTML = `
      <div class="panel">
        <h3>快照与逐行差异</h3>
        <p class="small muted mt-sm">尚未生成项目快照。点击顶部「立即刷新」生成首份快照即可开始对比。</p>
      </div>
    `;
    return;
  }

  const orderedDesc = [...snapshots].reverse();
  const beforeOptions = [
    `<option value="" ${state.beforeId === null ? 'selected' : ''}>（初始空基线）</option>`,
    ...orderedDesc.map(
      (s) =>
        `<option value="${s.id}" ${state.beforeId === s.id ? 'selected' : ''}>快照 #${s.id} · ${esc(fmtTime(s.createdAt))}${s.worktree.head ? ` · ${shortHash(s.worktree.head)}` : ''}</option>`,
    ),
  ].join('');

  const afterOptions = [
    `<option value="LIVE" ${state.compareLive ? 'selected' : ''}>★ 当前磁盘工作副本（实时）</option>`,
    ...orderedDesc.map(
      (s) =>
        `<option value="${s.id}" ${!state.compareLive && state.afterId === s.id ? 'selected' : ''}>快照 #${s.id} · ${esc(fmtTime(s.createdAt))}${s.worktree.head ? ` · ${shortHash(s.worktree.head)}` : ''}</option>`,
    ),
  ].join('');

  const renderFileDiff = (file: FileTextDiff, idx: number): string => {
    const tone = file.changeType === 'added' ? 'green' : file.changeType === 'removed' ? 'red' : 'amber';
    const typeLabel = file.changeType === 'added' ? '新增' : file.changeType === 'removed' ? '删除' : '修改';

    const bodyHtml =
      file.hunks.length === 0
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
      <div id="diff-file-${idx}" class="diff-file-card" data-diff-path="${esc(file.relativePath.toLowerCase())}">
        <div class="diff-file-header">
          <div class="row">
            <span class="pill ${tone}">${typeLabel}</span>
            <strong class="mono">${esc(file.relativePath)}</strong>
          </div>
          <div class="row mono xs">
            <span class="text-success">+${file.addedLines}</span>
            <span class="text-danger">-${file.removedLines}</span>
            ${file.truncated ? '<span class="pill amber">已截断</span>' : ''}
          </div>
        </div>
        ${file.note && file.hunks.length > 0 ? `<div class="xs muted diff-note-bar">${esc(file.note)}</div>` : ''}
        ${bodyHtml}
      </div>
    `;
  };

  const diff = state.result;
  const initialFilter = state.fileFilter ?? '';
  const summaryHtml = diff
    ? `
      <div class="panel">
        <div class="between">
          <div>
            <h3>${esc(diff.beforeLabel)} → ${esc(diff.afterLabel)}</h3>
            <div class="xs muted mt-xs mono">
              HEAD：${esc(shortHash(diff.beforeHead))} (${esc(diff.beforeBranch ?? '—')}) → ${esc(shortHash(diff.afterHead))} (${esc(diff.afterBranch ?? '—')})
            </div>
          </div>
          <div class="row">
            <span class="pill green">新增 ${diff.addedCount}</span>
            <span class="pill amber">修改 ${diff.modifiedCount}</span>
            <span class="pill red">删除 ${diff.removedCount}</span>
            ${
              diff.files.length > 0 && handlers.onCopyDiff
                ? '<button id="btnCopyDiff" class="btn quiet btn-sm" type="button">复制差异</button>'
                : ''
            }
          </div>
        </div>
        ${
          diff.files.length > 0
            ? `
              <div class="toolbar-row mt-sm">
                <input
                  id="diffFileFilter"
                  class="input input-compact mono"
                  type="search"
                  value="${esc(initialFilter)}"
                  placeholder="按文件路径筛选差异…"
                  aria-label="按文件路径筛选差异"
                >
                <div class="diff-jump-bar" id="diffJumpBar">
                  ${diff.files
                    .map(
                      (f, idx) =>
                        `<button type="button" class="diff-jump-chip mono" data-jump-file="${idx}" data-chip-path="${esc(f.relativePath.toLowerCase())}">${esc(f.relativePath)} <span class="text-success">+${f.addedLines}</span>/<span class="text-danger">-${f.removedLines}</span></button>`,
                    )
                    .join('')}
                </div>
              </div>
              <div id="diffFilesWrap">${diff.files.map(renderFileDiff).join('')}</div>
              <p id="diffFilterEmpty" class="small muted mt-md hidden">没有匹配当前路径过滤条件的差异文件。</p>
            `
            : '<p class="small muted mt-md">两个版本之间的跟踪文档内容完全一致，没有逐行差异。</p>'
        }
      </div>
    `
    : '<div class="panel"><p class="small muted">正在加载快照差异…</p></div>';

  container.innerHTML = `
    <div class="panel">
      <div class="diff-controls">
        <div>
          <label class="field-label" for="selDiffBefore">基线版本 (Before)</label>
          <select id="selDiffBefore">${beforeOptions}</select>
        </div>
        <div>
          <label class="field-label" for="selDiffAfter">对比版本 (After)</label>
          <select id="selDiffAfter">${afterOptions}</select>
        </div>
        <button id="btnRunDiff" class="btn primary" type="button">对比逐行差异</button>
      </div>
    </div>
    ${summaryHtml}
  `;

  const trigger = () => {
    const bVal = (container.querySelector('#selDiffBefore') as HTMLSelectElement).value;
    const aVal = (container.querySelector('#selDiffAfter') as HTMLSelectElement).value;
    const beforeId = bVal ? Number(bVal) : null;
    if (aVal === 'LIVE') {
      handlers.onSelectCompare(beforeId, null, true);
    } else {
      handlers.onSelectCompare(beforeId, Number(aVal), false);
    }
  };

  container.querySelector('#btnRunDiff')?.addEventListener('click', trigger);
  container.querySelector('#selDiffBefore')?.addEventListener('change', trigger);
  container.querySelector('#selDiffAfter')?.addEventListener('change', trigger);

  if (diff && diff.files.length > 0) {
    const filterInput = container.querySelector('#diffFileFilter') as HTMLInputElement | null;
    const emptyMsg = container.querySelector('#diffFilterEmpty') as HTMLElement | null;

    const applyFileFilter = (raw: string) => {
      const q = raw.trim().toLowerCase();
      let visibleCount = 0;
      for (const card of container.querySelectorAll<HTMLElement>('[data-diff-path]')) {
        const show = !q || (card.dataset.diffPath ?? '').includes(q);
        card.classList.toggle('hidden', !show);
        if (show) visibleCount += 1;
      }
      for (const chip of container.querySelectorAll<HTMLElement>('[data-chip-path]')) {
        const show = !q || (chip.dataset.chipPath ?? '').includes(q);
        chip.classList.toggle('hidden', !show);
      }
      emptyMsg?.classList.toggle('hidden', visibleCount > 0);
    };

    if (initialFilter) applyFileFilter(initialFilter);

    filterInput?.addEventListener('input', () => {
      applyFileFilter(filterInput.value);
      handlers.onFilterChange?.(filterInput.value);
    });

    for (const chip of container.querySelectorAll<HTMLButtonElement>('[data-jump-file]')) {
      chip.addEventListener('click', () => {
        container
          .querySelector(`#diff-file-${chip.dataset.jumpFile}`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    container.querySelector('#btnCopyDiff')?.addEventListener('click', () => {
      const q = (filterInput?.value ?? '').trim().toLowerCase();
      const targetFiles = q
        ? diff.files.filter((f) => f.relativePath.toLowerCase().includes(q))
        : diff.files;
      handlers.onCopyDiff?.(serializeSnapshotDiff(diff, targetFiles));
    });
  }
}
