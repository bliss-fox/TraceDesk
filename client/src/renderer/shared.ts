(() => {
  interface ActiveFocusSnapshot {
    id: string;
    start: number | null;
    end: number | null;
  }

  function esc(v: unknown): string {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTime(iso: string | null | undefined): string {
    if (!iso) return '—';
    return iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  }

  function captureActiveFocus(container: HTMLElement): ActiveFocusSnapshot | null {
    const ae = document.activeElement;
    if (ae && container.contains(ae) && ae.id) {
      const inp = ae as HTMLInputElement;
      return {
        id: ae.id,
        start: typeof inp.selectionStart === 'number' ? inp.selectionStart : null,
        end: typeof inp.selectionEnd === 'number' ? inp.selectionEnd : null,
      };
    }
    return null;
  }

  function bindAndRestoreDrafts(
    container: HTMLElement,
    drafts: Map<string, string | boolean>,
    prevFocus: ActiveFocusSnapshot | null,
    ids?: string[],
  ): void {
    const controls: (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[] = [];
    if (ids) {
      for (const id of ids) {
        const ctrl = container.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          `#${CSS.escape(id)}`,
        );
        if (ctrl) controls.push(ctrl);
      }
    } else {
      container
        .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          'input[id], select[id], textarea[id]',
        )
        .forEach((ctrl) => controls.push(ctrl));
    }

    for (const ctrl of controls) {
      if (drafts.has(ctrl.id)) {
        const saved = drafts.get(ctrl.id);
        if (ctrl instanceof HTMLInputElement && ctrl.type === 'checkbox') {
          ctrl.checked = Boolean(saved);
        } else {
          ctrl.value = String(saved);
        }
      }
      const record = () => {
        if (ctrl instanceof HTMLInputElement && ctrl.type === 'checkbox') {
          drafts.set(ctrl.id, ctrl.checked);
        } else {
          drafts.set(ctrl.id, ctrl.value);
        }
      };
      ctrl.addEventListener('input', record);
      ctrl.addEventListener('change', record);
    }

    if (prevFocus && (!ids || ids.includes(prevFocus.id))) {
      const target = container.querySelector<HTMLElement>(`#${CSS.escape(prevFocus.id)}`);
      if (target && !target.hasAttribute('disabled')) {
        target.focus();
        const inp = target as HTMLInputElement;
        if (prevFocus.start !== null && prevFocus.end !== null && typeof inp.setSelectionRange === 'function') {
          try {
            inp.setSelectionRange(prevFocus.start, prevFocus.end);
          } catch {
            // non-selectable input type
          }
        }
      }
    }
  }

  (window as unknown as Record<string, unknown>).__tdShared = {
    esc,
    fmtTime,
    captureActiveFocus,
    bindAndRestoreDrafts,
  };
})();
