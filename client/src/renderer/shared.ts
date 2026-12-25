import type {
  DecisionStatus,
  ManualMappingRole,
  RunVerdict,
  TaskPriority,
  TaskStatus,
} from '../shared/types.js';

export const ROLE_LABELS: Record<ManualMappingRole, string> = {
  status: '当前状态',
  tasks: '任务清单',
  next_step: '下一步',
  stop_points: '停点与风险',
  evidence: '依据与决策',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, [string, string]> = {
  open: ['待办', 'gray'],
  in_progress: ['进行中', 'blue'],
  blocked: ['阻塞', 'red'],
  done: ['已完成', 'green'],
  archived: ['已归档', 'gray'],
};

export const TASK_PRIORITY_LABELS: Record<TaskPriority, [string, string]> = {
  high: ['高优先级', 'red'],
  normal: ['常规', 'gray'],
  low: ['低', 'gray'],
};

export const DECISION_STATUS_LABELS: Record<DecisionStatus, [string, string]> = {
  active: ['有效', 'green'],
  needs_revisit: ['关联文件已变 · 建议重审', 'amber'],
  superseded: ['已替代', 'gray'],
};

export const VERDICT_LABELS: Record<RunVerdict, [string, string]> = {
  pass: ['PASS 通过', 'green'],
  fail: ['FAIL 失败', 'red'],
  partial: ['PARTIAL 部分通过', 'amber'],
};

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function fmtBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function shortHash(oid: string | null | undefined): string {
  return oid ? oid.slice(0, 7) : '—';
}

export function wireDialogCloseButtons(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-close-dialog]')) {
    btn.addEventListener('click', () => {
      const dlg = btn.closest('dialog');
      if (dlg?.open) dlg.close('cancel');
    });
  }
}

export function askConfirm(options: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  const dlg = document.getElementById('confirmDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('confirmTitle')!;
  const bodyEl = document.getElementById('confirmBody')!;
  const okBtn = document.getElementById('confirmOkBtn') as HTMLButtonElement;
  const cancelBtn = document.getElementById('confirmCancelBtn') as HTMLButtonElement;

  if (dlg.open) dlg.close('cancel');
  dlg.returnValue = '';

  titleEl.textContent = options.title;
  bodyEl.innerHTML = `<p>${esc(options.message)}</p>`;
  okBtn.textContent = options.confirmLabel ?? '确认';
  okBtn.className = options.danger === false ? 'btn primary' : 'btn danger';

  return new Promise<boolean>((resolve) => {
    const onClose = () => {
      const confirmed = dlg.returnValue === 'confirm';
      dlg.returnValue = '';
      resolve(confirmed);
    };
    dlg.addEventListener('close', onClose, { once: true });
    dlg.showModal();
    cancelBtn.focus();
  });
}

export function askPromptText(options: {
  title: string;
  label: string;
  initialValue: string;
}): Promise<string | null> {
  const dlg = document.getElementById('promptDialog') as HTMLDialogElement;
  const titleEl = document.getElementById('promptTitle')!;
  const labelEl = document.getElementById('promptLabel')!;
  const inputEl = document.getElementById('promptInput') as HTMLInputElement;
  const cancelBtn = document.getElementById('promptCancelBtn') as HTMLButtonElement;

  if (dlg.open) dlg.close('cancel');
  dlg.returnValue = '';

  titleEl.textContent = options.title;
  labelEl.textContent = options.label;
  inputEl.value = options.initialValue;

  return new Promise<string | null>((resolve) => {
    const onCancelClick = () => dlg.close('cancel');
    cancelBtn.addEventListener('click', onCancelClick, { once: true });
    dlg.addEventListener(
      'close',
      () => {
        cancelBtn.removeEventListener('click', onCancelClick);
        const val = dlg.returnValue === 'ok' ? inputEl.value.trim() : null;
        dlg.returnValue = '';
        resolve(val && val.length > 0 ? val : null);
      },
      { once: true },
    );
    dlg.showModal();
    inputEl.select();
  });
}
