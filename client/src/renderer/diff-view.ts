import type {
  CollectionCheck,
  DecisionFileReviewView,
  DecisionRecord,
  FileTextDiff,
  ProjectSnapshot,
  SnapshotDiffResult,
  VerificationRunRecord,
} from '../shared/types.js';
import { DECISION_STATUS_LABELS, esc, fmtTime, shortHash, VERDICT_LABELS } from './shared.js';

export type DiffViewState = {
  beforeId: number | null;
  afterId: number | null; // null when compareLive === true
  compareLive: boolean;
  result: SnapshotDiffResult | null;
  fileFilter?: string;
  reviewContext?: DecisionFileReviewView | null;
};

export type DiffTimelineData = {
  checks: CollectionCheck[];
  decisions: DecisionRecord[];
  runs: VerificationRunRecord[];
};

export type DiffTabHandlers = {
  onSelectCompare: (beforeId: number | null, afterId: number | null, compareLive: boolean) => void;
  onCopyDiff?: (text: string) => void;
  onFilterChange?: (query: string) => void;
  onJumpToMemoryItem?: (itemId: string) => void;
  onPruneSnapshots?: (keepLatest: number) => void;
  onInspectLiveGitFile?: (relativePath: string) => void;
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
  timeline: DiffTimelineData,
  handlers: DiffTabHandlers,
): void {
  const unknownChecks = timeline.checks.filter((c) => c.state !== 'readable');
  const timelineHtml = (() => {
    type TimelineEntry = {
      group: 'snapshot' | 'memory' | 'check_error';
      time: string;
      badge: string;
      tone: string;
      title: string;
      detail: string;
      actionHtml: string;
    };
    const entries: TimelineEntry[] = [];

    for (let i = 0; i < snapshots.length; i++) {
      const s = snapshots[i];
      const prev = i > 0 ? snapshots[i - 1] : null;
      const headLabel = s.worktree.isGitRepo
        ? `${s.worktree.branch ?? 'detached'} @ ${shortHash(s.worktree.head)}`
        : '纯文件快照';
      entries.push({
        group: 'snapshot',
        time: s.createdAt,
        badge: `快照 #${s.id}`,
        tone: 'blue',
        title: `${headLabel} · 捕获 ${s.overview.docs.length} 份文档`,
        detail: `触发：${s.via} · 复选框 ${s.overview.checklistDone}/${s.overview.checklistTotal}${s.worktree.dirty ? ` · 脏文件 ${s.worktree.dirtyFiles.length}` : ''}`,
        actionHtml: `<button type="button" class="btn quiet btn-sm" data-tl-diff-before="${prev ? prev.id : ''}" data-tl-diff-after="${s.id}">对比此快照</button>`,
      });
    }

    for (const d of timeline.decisions) {
      const [label, tone] = DECISION_STATUS_LABELS[d.status];
      entries.push({
        group: 'memory',
        time: d.updatedAt,
        badge: `决策 · ${label}`,
        tone,
        title: d.title,
        detail: d.revisitReason || d.rationale.slice(0, 110),
        actionHtml: handlers.onJumpToMemoryItem
          ? `<button type="button" class="btn quiet btn-sm" data-tl-mem="${esc(d.decisionId)}">定位决策</button>`
          : '',
      });
    }

    for (const r of timeline.runs) {
      const [label, tone] = VERDICT_LABELS[r.verdict];
      entries.push({
        group: 'memory',
        time: r.createdAt,
        badge: `验证 · ${label}`,
        tone,
        title: r.title,
        detail: r.conclusion || r.command || (r.resolvedByRunId ? '已关联后续通过记录' : '已登记运行记录'),
        actionHtml: handlers.onJumpToMemoryItem
          ? `<button type="button" class="btn quiet btn-sm" data-tl-mem="${esc(r.runId)}">定位验证</button>`
          : '',
      });
    }

    for (const c of unknownChecks) {
      entries.push({
        group: 'check_error',
        time: c.checkedAt,
        badge: '核对异常',
        tone: 'red',
        title: `读取失败 (${c.via})`,
        detail: c.reason || '未知读取错误',
        actionHtml: '',
      });
    }

    entries.sort((a, b) => b.time.localeCompare(a.time));
    const shown = entries.slice(0, 40);
    const checkSummary = `核对记录 ${timeline.checks.length} 次（异常 ${unknownChecks.length} 次）`;

    return `
      <div class="panel mt-md">
        <div class="toolbar-row">
          <div>
            <h3>项目活动时间线与核对诊断</h3>
            <p class="xs muted mt-xs">${esc(checkSummary)} · 统一按时间倒序汇总快照、工程决策、验证反证与读取异常。</p>
          </div>
          <div class="filter-pills">
            <button type="button" class="filter-pill active" data-tl-filter="all">全部 (${shown.length})</button>
            <button type="button" class="filter-pill" data-tl-filter="snapshot">快照 (${snapshots.length})</button>
            <button type="button" class="filter-pill" data-tl-filter="memory">决策与验证 (${timeline.decisions.length + timeline.runs.length})</button>
            <button type="button" class="filter-pill" data-tl-filter="check_error">核对异常 (${unknownChecks.length})</button>
          </div>
        </div>
        ${
          shown.length === 0
            ? '<p class="small muted mt-sm">暂无活动记录。</p>'
            : `
              <div class="timeline-list">
                ${shown
                  .map(
                    (e) => `
                      <div class="timeline-row" data-tl-group="${e.group}">
                        <div>
                          <div class="row">
                            <span class="pill ${e.tone}">${esc(e.badge)}</span>
                            <strong>${esc(e.title)}</strong>
                            <span class="xs muted mono">${esc(fmtTime(e.time))}</span>
                          </div>
                          ${e.detail ? `<div class="small muted mt-xs">${esc(e.detail)}</div>` : ''}
                        </div>
                        <div class="row">${e.actionHtml}</div>
                      </div>
                    `,
                  )
                  .join('')}
              </div>
              <p id="tlFilterEmpty" class="small muted mt-sm hidden">该分类下暂无活动记录。</p>
            `
        }
      </div>
    `;
  })();

  const wireTimelineEvents = () => {
    const emptyEl = container.querySelector('#tlFilterEmpty');
    for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-tl-filter]')) {
      btn.addEventListener('click', () => {
        const group = btn.dataset.tlFilter!;
        for (const b of container.querySelectorAll<HTMLButtonElement>('[data-tl-filter]')) {
          b.classList.toggle('active', b === btn);
        }
        let visible = 0;
        for (const row of container.querySelectorAll<HTMLElement>('[data-tl-group]')) {
          const show = group === 'all' || row.dataset.tlGroup === group;
          row.classList.toggle('hidden', !show);
          if (show) visible++;
        }
        emptyEl?.classList.toggle('hidden', visible > 0);
      });
    }
    for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-tl-diff-after]')) {
      btn.addEventListener('click', () => {
        const bStr = btn.dataset.tlDiffBefore;
        const aId = Number(btn.dataset.tlDiffAfter);
        handlers.onSelectCompare(bStr ? Number(bStr) : null, aId, false);
        container.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    for (const btn of container.querySelectorAll<HTMLButtonElement>('[data-tl-mem]')) {
      btn.addEventListener('click', () => {
        handlers.onJumpToMemoryItem?.(btn.dataset.tlMem!);
      });
    }
  };

  if (snapshots.length === 0) {
    container.innerHTML = `
      <div class="panel">
        <h3>快照与逐行差异</h3>
        <p class="small muted mt-sm">尚未生成项目快照。点击顶部「立即刷新」生成首份快照即可开始对比。</p>
      </div>
      ${timelineHtml}
    `;
    wireTimelineEvents();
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
    const tone =
      file.changeType === 'added'
        ? 'green'
        : file.changeType === 'removed'
          ? 'red'
          : file.changeType === 'excluded'
            ? 'gray'
            : file.changeType === 'unreadable' || file.changeType === 'ambiguous'
              ? 'amber'
              : 'amber';
    const typeLabel =
      file.changeType === 'added'
        ? '新增'
        : file.changeType === 'removed'
          ? '删除'
          : file.changeType === 'excluded'
            ? '移出范围'
            : file.changeType === 'unreadable'
              ? '不可读'
              : file.changeType === 'ambiguous'
                ? '状态不明'
                : '修改';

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

  const reviewCtx = state.reviewContext ?? null;
  const reviewBannerHtml = reviewCtx
    ? `
      <div class="panel">
        <div class="between">
          <div>
            <h3>决策重审变更定位 · ${esc(reviewCtx.decisionTitle)}</h3>
            <div class="xs muted mt-xs mono">
              文件：${esc(reviewCtx.relativePath)}
              · 基线快照：${reviewCtx.baselineSnapshotId ? `#${reviewCtx.baselineSnapshotId}` : '无（快照间采样或未跟踪）'}
              → 触发快照：${reviewCtx.triggerSnapshotId ? `#${reviewCtx.triggerSnapshotId}` : '无'}
            </div>
            <div class="xs muted mt-xs mono">
              基线摘要：${esc(shortHash(reviewCtx.baselineSha256))}
              · 触发摘要：${esc(shortHash(reviewCtx.triggerSha256))}
              · 现行摘要：${esc(shortHash(reviewCtx.currentSha256))}
            </div>
          </div>
          <div class="row">
            ${
              reviewCtx.liveGitDirty && handlers.onInspectLiveGitFile
                ? `<button id="btnReviewLiveGit" type="button" class="btn quiet btn-sm">查看实时 Git 改动</button>`
                : ''
            }
          </div>
        </div>
        ${reviewCtx.reason ? `<div class="banner warn banner-flush mt-sm">${esc(reviewCtx.reason)}</div>` : ''}
      </div>
    `
    : '';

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
            ${diff.excludedCount > 0 ? `<span class="pill gray">移出范围 ${diff.excludedCount}</span>` : ''}
            ${diff.unreadableCount > 0 ? `<span class="pill amber">不可读 ${diff.unreadableCount}</span>` : ''}
            ${diff.ambiguousCount > 0 ? `<span class="pill amber">状态不明 ${diff.ambiguousCount}</span>` : ''}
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
    : reviewCtx
      ? ''
      : '<div class="panel"><p class="small muted">正在加载快照差异…</p></div>';

  const keepPruneTarget = snapshots.length > 20 ? 20 : 5;
  const pruneBtnHtml =
    snapshots.length > 5 && handlers.onPruneSnapshots
      ? `<button id="btnPruneSnapshots" class="btn quiet btn-sm" type="button" title="保留最近 ${keepPruneTarget} 份快照，并额外保护有效决策基线与待重审对比两端快照">精简旧快照 (共 ${snapshots.length} 份)</button>`
      : '';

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
        <div class="row">
          <button id="btnRunDiff" class="btn primary" type="button">对比逐行差异</button>
          ${pruneBtnHtml}
        </div>
      </div>
    </div>
    ${reviewBannerHtml}
    ${summaryHtml}
    ${timelineHtml}
  `;

  wireTimelineEvents();
  container.querySelector('#btnReviewLiveGit')?.addEventListener('click', () => {
    if (reviewCtx) handlers.onInspectLiveGitFile?.(reviewCtx.relativePath);
  });
  container.querySelector('#btnPruneSnapshots')?.addEventListener('click', () => {
    handlers.onPruneSnapshots?.(keepPruneTarget);
  });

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
