import type { DiffHunk, DiffLine } from './types.js';

const MAX_DIFF_LINES_PER_SIDE = 2400;
const MAX_DP_CELLS = 4_000_000;
const DEFAULT_CONTEXT_LINES = 3;

export type LineDiffComputation = {
  addedLines: number;
  removedLines: number;
  truncated: boolean;
  note: string | null;
  hunks: DiffHunk[];
};

function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  const norm = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = norm.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Computes a bounded line-by-line unified diff between two text blobs.
 * Uses prefix/suffix trimming + exact LCS DP when within cell budget,
 * and falls back cleanly to a bounded line-level summary when files are huge.
 */
export function computeUnifiedLineDiff(
  beforeText: string | null,
  afterText: string | null,
  contextLines = DEFAULT_CONTEXT_LINES,
): LineDiffComputation {
  const aAll = splitNormalizedLines(beforeText ?? '');
  const bAll = splitNormalizedLines(afterText ?? '');

  if (aAll.length === 0 && bAll.length === 0) {
    return { addedLines: 0, removedLines: 0, truncated: false, note: null, hunks: [] };
  }

  let truncated = false;
  let note: string | null = null;
  const a = aAll.length > MAX_DIFF_LINES_PER_SIDE ? aAll.slice(0, MAX_DIFF_LINES_PER_SIDE) : aAll;
  const b = bAll.length > MAX_DIFF_LINES_PER_SIDE ? bAll.slice(0, MAX_DIFF_LINES_PER_SIDE) : bAll;
  if (a.length < aAll.length || b.length < bAll.length) {
    truncated = true;
    note = `文件行数超出逐行对比上限（仅对比前 ${MAX_DIFF_LINES_PER_SIDE} 行）`;
  }

  // Fast trim identical leading & trailing lines
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    return { addedLines: 0, removedLines: 0, truncated, note, hunks: [] };
  }

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  const m = aMid.length;
  const n = bMid.length;

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
  } else if ((m + 1) * (n + 1) <= MAX_DP_CELLS) {
    // Classic LCS DP over the changed middle slice (Int32Array for speed & low GC).
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
      j++;
    }
  } else {
    // Middle diff slice too large for full DP: emit clean replacement hunk so worker never stalls.
    truncated = true;
    note = note ?? '变更区段过大，已以整块替换方式展示差异';
    for (let i = 0; i < m; i++) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    ops.push({ type: 'context', oldLine: oldIdx + 1, newLine: newIdx + 1, text: a[oldIdx] });
  }

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'add') {
      addedLines++;
      changeIndices.push(idx);
    } else if (ops[idx].type === 'del') {
      removedLines++;
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    return { addedLines: 0, removedLines: 0, truncated, note, hunks: [] };
  }

  // Group nearby changes into unified hunks with `contextLines` padding.
  const ranges: [number, number][] = [];
  for (const ci of changeIndices) {
    const start = Math.max(0, ci - contextLines);
    const end = Math.min(ops.length - 1, ci + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = ranges.map(([start, end]) => {
    const slice = ops.slice(start, end + 1);
    let oldStart = 0;
    let oldCount = 0;
    let newStart = 0;
    let newCount = 0;
    for (const line of slice) {
      if (line.oldLine !== null) {
        if (oldStart === 0) oldStart = line.oldLine;
        oldCount++;
      }
      if (line.newLine !== null) {
        if (newStart === 0) newStart = line.newLine;
        newCount++;
      }
    }
    return { oldStart, oldCount, newStart, newCount, lines: slice };
  });

  return { addedLines, removedLines, truncated, note, hunks };
}
