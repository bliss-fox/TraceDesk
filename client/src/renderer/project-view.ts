(() => {
  type ProjectProfile = 'genesis' | 'replaydelta' | 'tracedesk' | 'generic';
  type SourceClass = 'real_project' | 'synthetic_sample';
  type EpistemicOrigin = 'project_record' | 'local_observation' | 'rule_derivation' | 'user_selection';
  type ProjectItemStatus =
    | 'not_started'
    | 'unrecorded'
    | 'awaiting_owner'
    | 'awaiting_verification'
    | 'passed'
    | 'limited_scope'
    | 'rejected'
    | 'deferred'
    | 'suggested'
    | 'in_progress'
    | 'ambiguous';
  type ProjectConfirmationChoice =
    | 'adopt'
    | 'defer'
    | 'reject'
    | 'custom_priority'
    | 'select_source'
    | 'undecided';
  type ManualMappingRole = 'status' | 'tasks' | 'next_step' | 'stop_points' | 'evidence';

  interface ManualDocMapping {
    relativePath: string;
    sectionHeading: string | null;
    role: ManualMappingRole;
  }
  interface EvidenceCitation {
    origin: EpistemicOrigin;
    relativePath: string | null;
    fileSha256: string | null;
    locator: string;
    lineStart: number | null;
    lineEnd: number | null;
    excerpt: string;
    derivationReason: string | null;
  }
  interface ProjectScopePreview {
    rootPath: string;
    realRootPath: string;
    suggestedLabel: string;
    directoryHint: string;
    detectedProfile: ProjectProfile;
    detectionReason: string;
    hasGitMarker: boolean;
    availableDocs: {
      relativePath: string;
      exists: boolean;
      sizeBytes: number;
      headings: string[];
      recommended: boolean;
      purpose: string;
    }[];
    proposedAllowedPaths: string[];
    defaultPermissions: {
      allowRead: true;
      allowRetainHistory: boolean;
      allowGit: boolean;
      allowNetwork: false;
      allowOutbound: false;
    };
    purposeSummary: string;
    readBoundaryNotes: string[];
  }
  interface ProjectOverview {
    profile: ProjectProfile;
    sourceClass: SourceClass;
    projectName: string;
    checkedAt: string;
    versionContext: {
      samplingMode: 'git_and_files' | 'file_snapshot_only';
      gitAuthorized: boolean;
      localHead: string | null;
      branch: string | null;
      detached: boolean;
      branchScopeLabel: string;
      worktreeDirty: boolean;
      worktreeStatusDigest: string;
      trackingRef: { refName: string; oid: string } | null;
      remoteSyncStatus: 'not_checked_offline';
      remoteSyncNote: string;
      identities: {
        role: string;
        label: string;
        value: string;
        origin: EpistemicOrigin;
        note: string;
        citation: EvidenceCitation | null;
      }[];
      files: {
        relativePath: string;
        exists: boolean;
        readable: boolean;
        sha256: string | null;
        sizeBytes: number | null;
        errorCode: string | null;
        errorMessage: string | null;
      }[];
    };
    stage: {
      stageId: string | null;
      title: string;
      projectWording: string;
      status: ProjectItemStatus;
      origin: EpistemicOrigin;
      summary: string;
      stages: {
        stageId: string;
        prerequisite: string | null;
        projectWording: string;
        status: ProjectItemStatus;
        releaseRecordRef: string | null;
        releaseCommit: string | null;
        citation: EvidenceCitation;
      }[];
      citations: EvidenceCitation[];
    };
    currentTasks: {
      id: string;
      title: string;
      projectWording: string;
      status: ProjectItemStatus;
      origin: EpistemicOrigin;
      ownerRole: string | null;
      detail: string;
      citations: EvidenceCitation[];
    }[];
    noActiveTaskReason: string | null;
    nextOwnerRole: {
      value: string | null;
      display: string;
      origin: EpistemicOrigin;
      citations: EvidenceCitation[];
    };
    nextSteps: {
      id: string;
      kind: 'required_next' | 'optional_suggestion' | 'blocked_prerequisite' | 'unclear';
      title: string;
      minimumAction: string;
      responsibleRole: string | null;
      preconditions: string[];
      origin: EpistemicOrigin;
      status: ProjectItemStatus;
      citations: EvidenceCitation[];
    }[];
    stopPoints: {
      id: string;
      text: string;
      scope: string;
      origin: EpistemicOrigin;
      citations: EvidenceCitation[];
    }[];
    gaps: {
      id: string;
      kind: string;
      severity: 'info' | 'warn' | 'blocker';
      title: string;
      reason: string;
      origin: EpistemicOrigin;
      citations: EvidenceCitation[];
    }[];
    localObservations: {
      id: string;
      title: string;
      status: 'verified' | 'mismatch' | 'unavailable' | 'sample_only';
      detail: string;
      citations: EvidenceCitation[];
    }[];
    confirmationPrompts: {
      fieldKey: string;
      kind: string;
      title: string;
      detail: string;
      boundPaths: string[];
      suggestedChoices: { choice: ProjectConfirmationChoice; label: string }[];
    }[];
    hasBlockingConflict: boolean;
    promotionBlockedReason: string | null;
  }
  interface ProjectSnapshot {
    id: number;
    workspaceId: string;
    authGeneration: number;
    fingerprint: string;
    via: string;
    evaluatorVersion: string;
    createdAt: string;
    overview: ProjectOverview;
    sourceDigests: Record<string, string | null>;
    sanitizedOnly?: boolean;
  }
  interface ProjectSnapshotDiff {
    beforeId: number | null;
    afterId: number;
    stageChanged: boolean;
    beforeStage: string | null;
    afterStage: string;
    changedFiles: string[];
    addedFiles: string[];
    removedFiles: string[];
    newConflicts: string[];
    resolvedConflicts: string[];
    summaryLines: string[];
  }
  interface ProjectConfirmationRecord {
    id: number;
    workspaceId: string;
    fieldKey: string;
    targetLabel: string;
    choice: ProjectConfirmationChoice;
    note: string;
    boundDigests: Record<string, string | null>;
    boundSnapshotId: number;
    validity: 'valid' | 'invalidated' | 'revoked';
    invalidatedReason: string | null;
    createdAt: string;
    updatedAt: string;
    supersededBy: number | null;
  }
  interface ProjectEvidenceView {
    workspaceId: string;
    snapshotId: number;
    relativePath: string;
    readable: boolean;
    snapshotSha256: string | null;
    liveSha256: string | null;
    liveMatchesSnapshot: boolean;
    liveChangedWarning: string | null;
    sizeBytes: number | null;
    contentPreview: string | null;
    truncated: boolean;
    reason: string | null;
    locator: string | null;
    lineStart: number | null;
    lineEnd: number | null;
  }

  const ORIGIN_LABELS: Record<EpistemicOrigin, [string, string]> = {
    project_record: ['项目记录', 'blue'],
    local_observation: ['本机观察', 'green'],
    rule_derivation: ['规则推导', 'purple'],
    user_selection: ['我的安排', 'amber'],
  };

  const STATUS_LABELS: Record<ProjectItemStatus, [string, string]> = {
    not_started: ['未启动', 'gray'],
    unrecorded: ['未见记录', 'gray'],
    awaiting_owner: ['待本人', 'amber'],
    awaiting_verification: ['待复验', 'amber'],
    passed: ['已通过', 'green'],
    limited_scope: ['限定范围', 'blue'],
    rejected: ['已退回', 'red'],
    deferred: ['暂缓', 'gray'],
    suggested: ['建议', 'purple'],
    in_progress: ['进行中', 'blue'],
    ambiguous: ['依据待确认', 'red'],
  };

  const GAP_KIND_LABELS: Record<string, string> = {
    missing_material: '材料缺失',
    read_failure: '读取失败',
    unsupported_structure: '结构不支持',
    cross_source_conflict: '跨来源冲突',
    unverified_item: '待验项（非失败）',
    scope_limitation: '范围限定',
  };

  const PROFILE_LABELS: Record<ProjectProfile, string> = {
    genesis: 'Genesis 放行表',
    replaydelta: 'ReplayDelta 探针交接',
    tracedesk: 'TraceDesk 交接对照',
    generic: '通用手动映射',
  };

  const CHOICE_LABELS: Record<ProjectConfirmationChoice, string> = {
    adopt: '已采纳（本机安排）',
    defer: '暂缓 / 稍后决定',
    reject: '不采纳',
    custom_priority: '个人优先项',
    select_source: '选定来源',
    undecided: '暂不决定',
  };

  const NEXT_KIND_LABELS: Record<string, [string, string]> = {
    required_next: ['最小下一步', 'blue'],
    optional_suggestion: ['可选下一步（仅建议）', 'purple'],
    blocked_prerequisite: ['前置未满足', 'red'],
    unclear: ['下一步暂不明确', 'gray'],
  };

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

  function originPill(origin: EpistemicOrigin): string {
    const [label, tone] = ORIGIN_LABELS[origin] ?? [origin, 'gray'];
    return `<span class="pill ${tone}">${esc(label)}</span>`;
  }

  function statusPill(status: ProjectItemStatus, wording?: string): string {
    const [label, tone] = STATUS_LABELS[status] ?? [status, 'gray'];
    const suffix = wording && wording !== label ? ` · ${wording}` : '';
    return `<span class="pill ${tone}">${esc(label)}${esc(suffix)}</span>`;
  }

  function renderCitationsBlock(
    citations: EvidenceCitation[],
    snapshotId: number,
    workspaceId: string,
    summaryText = '展开依据',
  ): string {
    if (!citations.length) return '';
    const rows = citations
      .map((c, idx) => {
        const openBtn = c.relativePath
          ? `<button type="button" class="link-btn" data-open-ev-idx="${idx}" data-open-ev-ws="${esc(workspaceId)}" data-open-ev-snap="${snapshotId}" data-open-ev-path="${esc(c.relativePath)}" data-open-ev-loc="${esc(c.locator)}" data-open-ev-ls="${c.lineStart ?? ''}" data-open-ev-le="${c.lineEnd ?? ''}">打开该版本依据</button>`
          : '';
        return `<div class="citation-row">
          <div class="line">
            <div class="badge-row">
              ${originPill(c.origin)}
              <span class="mono small">${esc(c.relativePath ?? '本机元数据')}</span>
              <span class="muted small">${esc(c.locator)}</span>
              ${c.fileSha256 ? `<span class="mono small muted">sha:${esc(c.fileSha256.slice(0, 10))}</span>` : ''}
            </div>
            ${openBtn}
          </div>
          ${c.excerpt ? `<div class="citation-excerpt">${esc(c.excerpt)}</div>` : ''}
          ${c.derivationReason ? `<div class="small muted mt-sm">推导理由：${esc(c.derivationReason)}</div>` : ''}
        </div>`;
      })
      .join('');
    return `<details class="evidence-details"><summary>${esc(summaryText)}（${citations.length} 条）</summary>${rows}</details>`;
  }

  let activeProjectTab: 'overview' | 'worktrees' | 'snapshots' | 'scope' | 'audit' = 'overview';
  let snapshotsCache: ProjectSnapshot[] = [];
  let confirmationsCache: ProjectConfirmationRecord[] = [];
  let selectedSnapshotId: number | null = null;
  let followLatestSnap = true;
  let projectDiff: ProjectSnapshotDiff | null = null;
  let projectDiffBeforeId: number | null = null;
  let projectDiffAfterId: number | null = null;
  let projectEvidenceDrawer: ProjectEvidenceView | null = null;
  let scopeEditPreview: ProjectScopePreview | null = null;

  function renderScopePreviewModal(
    previewToken: string,
    preview: ProjectScopePreview,
    onConfirm: (payload: {
      previewToken: string;
      label: string;
      sourceClass: SourceClass;
      profile: ProjectProfile;
      allowedPaths: string[];
      manualMappings: ManualDocMapping[];
      permissions: { allowRetainHistory: boolean; allowGit: boolean };
    }) => Promise<void>,
  ): void {
    const modal = document.getElementById('projectScopeModal')!;
    const body = document.getElementById('projectScopeModalBody')!;
    modal.classList.remove('hidden');

    const proposedSet = new Set(preview.proposedAllowedPaths);
    const docsHtml = preview.availableDocs
      .map(
        (d, i) => `<label class="check-item">
          <input type="checkbox" name="scopePath" value="${esc(d.relativePath)}" ${proposedSet.has(d.relativePath) ? 'checked' : ''} data-idx="${i}">
          <div>
            <div class="mono"><strong>${esc(d.relativePath)}</strong> ${d.exists ? `<span class="muted small">(${d.sizeBytes} B)</span>` : '<span class="pill amber">缺失</span>'}</div>
            <div class="small muted">${esc(d.purpose)}</div>
          </div>
        </label>`,
      )
      .join('');

    const docOptions = preview.availableDocs
      .filter((d) => d.exists)
      .map((d) => `<option value="${esc(d.relativePath)}">${esc(d.relativePath)}</option>`)
      .join('');

    body.innerHTML = `
      <div class="callout ok no-mt">
        <strong>读取用途：</strong>${esc(preview.purposeSummary)}<br>
        <span class="small">预览仅查看路径和文件元数据，确认后才读取勾选的文档。${esc(preview.detectionReason)} 可在下方调整。</span>
      </div>
      <form id="scopeAuthForm">
        <div class="form-grid">
          <div class="field">
            <label for="projLabel">显示名称</label>
            <input id="projLabel" type="text" value="${esc(preview.suggestedLabel)}" required maxlength="120">
          </div>
          <div class="field">
            <label for="projProfile">识别适配模式</label>
            <select id="projProfile">
              <option value="genesis" ${preview.detectedProfile === 'genesis' ? 'selected' : ''}>Genesis（#genesis-release 放行表）</option>
              <option value="replaydelta" ${preview.detectedProfile === 'replaydelta' ? 'selected' : ''}>ReplayDelta（探针交接与对照样本）</option>
              <option value="tracedesk" ${preview.detectedProfile === 'tracedesk' ? 'selected' : ''}>TraceDesk（自身交接对照）</option>
              <option value="generic" ${preview.detectedProfile === 'generic' ? 'selected' : ''}>普通仓库（手动选择文档与段落）</option>
            </select>
          </div>
          <div class="field">
            <label for="projSourceClass">资料属性（示例与真实资料分开计数）</label>
            <select id="projSourceClass">
              <option value="real_project">真实/公开只读项目</option>
              <option value="synthetic_sample">合成对照样本</option>
            </select>
          </div>
          <div class="field">
            <label>目录路径（本地只读）</label>
            <div class="mono small muted">${esc(preview.rootPath)}</div>
          </div>
        </div>

        <h3 class="mt-md">分级授权（读取、保留、Git、联网与外发分开控制）</h3>
        <div class="perm-grid">
          <label class="perm-box"><input type="checkbox" checked disabled> <strong>只读批准相对路径</strong>（不写入目标仓库，不运行脚本）</label>
          <label class="perm-box"><input id="permRetain" type="checkbox" ${preview.defaultPermissions.allowRetainHistory ? 'checked' : ''}> <strong>本机保留历史快照正文</strong>（用于历史依据对照，撤权时按策略擦除）</label>
          <label class="perm-box"><input id="permGit" type="checkbox" ${preview.defaultPermissions.allowGit ? 'checked' : ''}> <strong>允许只读 Git 元数据</strong>（${preview.hasGitMarker ? '检测到 .git' : '未检测到 .git，关闭则用纯文件快照'}）</label>
          <label class="perm-box"><input type="checkbox" disabled> <strong>联网与模型外发已强制禁用</strong>（纯离线，不宣称远端同步）</label>
        </div>

        <h3 class="mt-md">批准读取的相对路径（文档内链接不会自动扩大授权）</h3>
        <div class="check-list mt-sm">${docsHtml || '<p class="muted small">目录顶层及 docs/ 未发现常见 Markdown/文本状态文档；授权后可在范围页继续配置。</p>'}</div>

        <div id="genericMapBox" class="${preview.detectedProfile === 'generic' ? '' : 'hidden'} mt-md">
          <h3>普通仓库手动映射（可选：指定状态文档与标题段落）</h3>
          <div class="form-grid">
            <div class="field">
              <label for="mapStatusDoc">状态文档</label>
              <select id="mapStatusDoc"><option value="">（不指定）</option>${docOptions}</select>
            </div>
            <div class="field">
              <label for="mapStatusHeading">状态段落标题（可留空取首节）</label>
              <input id="mapStatusHeading" type="text" placeholder="例如：当前状态">
            </div>
            <div class="field">
              <label for="mapNextDoc">下一步文档</label>
              <select id="mapNextDoc"><option value="">（不指定）</option>${docOptions}</select>
            </div>
            <div class="field">
              <label for="mapNextHeading">下一步段落标题</label>
              <input id="mapNextHeading" type="text" placeholder="例如：下一步与停点">
            </div>
          </div>
        </div>

        <ul class="diff-list small muted mt-md">
          ${preview.readBoundaryNotes.map((n) => `<li>${esc(n)}</li>`).join('')}
        </ul>

        <div class="btn-row mt-md">
          <button type="submit" class="btn primary">确认授权并首次核对</button>
          <button type="button" id="btnCancelScopeForm" class="btn quiet">取消</button>
        </div>
      </form>
    `;

    const profileSel = body.querySelector('#projProfile') as HTMLSelectElement;
    const genericBox = body.querySelector('#genericMapBox')!;
    profileSel.addEventListener('change', () => {
      genericBox.classList.toggle('hidden', profileSel.value !== 'generic');
    });

    const closeModal = () => modal.classList.add('hidden');
    body.querySelector('#btnCancelScopeForm')?.addEventListener('click', closeModal);
    document.getElementById('btnCloseScopeModal')!.onclick = closeModal;

    body.querySelector('#scopeAuthForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const checkedPaths = Array.from(body.querySelectorAll<HTMLInputElement>('input[name="scopePath"]:checked')).map(
        (el) => el.value,
      );
      const manualMappings: ManualDocMapping[] = [];
      const statusDoc = (body.querySelector('#mapStatusDoc') as HTMLSelectElement | null)?.value;
      const statusHeading = (body.querySelector('#mapStatusHeading') as HTMLInputElement | null)?.value.trim() || null;
      if (statusDoc && checkedPaths.includes(statusDoc)) {
        manualMappings.push({ relativePath: statusDoc, sectionHeading: statusHeading, role: 'status' });
      }
      const nextDoc = (body.querySelector('#mapNextDoc') as HTMLSelectElement | null)?.value;
      const nextHeading = (body.querySelector('#mapNextHeading') as HTMLInputElement | null)?.value.trim() || null;
      if (nextDoc && checkedPaths.includes(nextDoc)) {
        manualMappings.push({ relativePath: nextDoc, sectionHeading: nextHeading, role: 'next_step' });
      }
      closeModal();
      void onConfirm({
        previewToken,
        label: (body.querySelector('#projLabel') as HTMLInputElement).value.trim(),
        sourceClass: (body.querySelector('#projSourceClass') as HTMLSelectElement).value as SourceClass,
        profile: profileSel.value as ProjectProfile,
        allowedPaths: checkedPaths,
        manualMappings,
        permissions: {
          allowRetainHistory: (body.querySelector('#permRetain') as HTMLInputElement).checked,
          allowGit: (body.querySelector('#permGit') as HTMLInputElement).checked,
        },
      });
    });
  }

  const dirtyProjectDraftsByWs = new Map<string, Map<string, string | boolean>>();

  function getProjectDrafts(wsId: string): Map<string, string | boolean> {
    let m = dirtyProjectDraftsByWs.get(wsId);
    if (!m) {
      m = new Map<string, string | boolean>();
      dirtyProjectDraftsByWs.set(wsId, m);
    }
    return m;
  }

  function clearProjectDrafts(wsId: string, ids: string[]): void {
    const m = dirtyProjectDraftsByWs.get(wsId);
    if (!m) return;
    for (const id of ids) m.delete(id);
  }

  function captureProjectFocus(container: HTMLElement): { id: string; start: number | null; end: number | null } | null {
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

  function bindAndRestoreProjectDrafts(
    container: HTMLElement,
    wsId: string,
    prevFocus: { id: string; start: number | null; end: number | null } | null,
    ids: string[],
  ): void {
    const drafts = getProjectDrafts(wsId);
    for (const id of ids) {
      const ctrl = container.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `#${CSS.escape(id)}`,
      );
      if (!ctrl) continue;
      if (drafts.has(id)) {
        const saved = drafts.get(id);
        if (ctrl instanceof HTMLInputElement && ctrl.type === 'checkbox') {
          ctrl.checked = Boolean(saved);
        } else {
          ctrl.value = String(saved);
        }
      }
      const record = () => {
        if (ctrl instanceof HTMLInputElement && ctrl.type === 'checkbox') {
          drafts.set(id, ctrl.checked);
        } else {
          drafts.set(id, ctrl.value);
        }
      };
      ctrl.addEventListener('input', record);
      ctrl.addEventListener('change', record);
    }
    if (prevFocus && ids.includes(prevFocus.id)) {
      const target = container.querySelector<HTMLElement>(`#${CSS.escape(prevFocus.id)}`);
      if (target && !target.hasAttribute('disabled')) {
        target.focus();
        const inp = target as HTMLInputElement;
        if (prevFocus.start !== null && prevFocus.end !== null && typeof inp.setSelectionRange === 'function') {
          try {
            inp.setSelectionRange(prevFocus.start, prevFocus.end);
          } catch {
            // non-selectable input
          }
        }
      }
    }
  }

  function renderProjectOverviewTab(
    summary: {
      workspace: Record<string, unknown>;
      latestProjectSnapshot: ProjectSnapshot | null;
      latestWorktreeSnapshot?: Record<string, unknown> | null;
    },
    workerDown: boolean,
    deps: {
      openEvidence: (q: {
        workspaceId: string;
        snapshotId: number;
        relativePath: string;
        locator: string | null;
        lineStart: number | null;
        lineEnd: number | null;
      }) => Promise<void>;
      saveConfirmation: (payload: {
        workspaceId: string;
        fieldKey: string;
        targetLabel: string;
        choice: ProjectConfirmationChoice;
        note: string;
        boundPaths: string[];
        boundSnapshotId: number;
      }) => Promise<void>;
      revokeConfirmation: (workspaceId: string, id: number) => Promise<void>;
      jumpToWorktrees?: () => void;
      switchWorktreeRoles?: (patch: { viewingWorktreeKey?: string; formalBasisWorktreeKey?: string }) => Promise<void>;
    },
  ): void {
    const el = document.getElementById('ptab-overview')!;
    const prevFocus = captureProjectFocus(el);
    const ws = summary.workspace as {
      workspaceId: string;
      label: string;
      revoked: boolean;
      retainSanitized: boolean;
      reauthRequired: boolean;
      lastCheckState: string;
      lastCheckReason: string | null;
      lastSuccessCheckAt: string | null;
    };

    if (ws.revoked && !ws.retainSanitized) {
      el.innerHTML = `<div class="panel"><h2>该项目已完全撤权</h2><p class="muted">本地快照、依据正文与个人确认已按撤权要求清除并擦除，监听与核对均已停止。</p></div>`;
      return;
    }

    const effectiveSnaps =
      snapshotsCache.length > 0
        ? snapshotsCache
        : summary.latestProjectSnapshot
          ? [summary.latestProjectSnapshot]
          : [];

    if (!effectiveSnaps.length) {
      el.innerHTML = `<div class="panel"><h2>尚无项目概况快照</h2>
        <p class="muted">当前状态：${esc(workerDown ? '当前未知（工作进程降级）' : ws.lastCheckState)}${ws.lastCheckReason ? `（${esc(ws.lastCheckReason)}）` : ''}。</p></div>`;
      return;
    }

    const latestSnap = effectiveSnaps[effectiveSnaps.length - 1];
    const snap = effectiveSnaps.find((s) => s.id === selectedSnapshotId) ?? latestSnap;
    const isLatest = snap.id === latestSnap.id;
    const ov = snap.overview;
    const vc = ov.versionContext;
    const isUnknown = workerDown || (isLatest && ws.lastCheckState === 'unknown');

    const snapOpts = effectiveSnaps
      .map(
        (s) =>
          `<option value="${s.id}" ${s.id === snap.id ? 'selected' : ''}>快照 #${s.id} · ${esc(fmtTime(s.createdAt))} · ${esc(s.overview.stage.title)}</option>`,
      )
      .join('');

    const identitiesHtml = vc.identities
      .map(
        (id) => `<div class="identity-card">
          <div class="line">
            <span class="id-label">${esc(id.label)}</span>
            ${originPill(id.origin)}
          </div>
          <div class="id-val">${esc(id.value)}</div>
          <div class="id-note">${esc(id.note)}</div>
        </div>`,
      )
      .join('');

    const stageRowsHtml = ov.stage.stages.length
      ? `<table class="table">
          <thead><tr><th>阶段</th><th>前置</th><th>项目原词与规范状态</th><th>独立放行记录</th></tr></thead>
          <tbody>${ov.stage.stages
            .map(
              (st) => `<tr>
                <td class="mono"><strong>${esc(st.stageId)}</strong></td>
                <td class="mono">${esc(st.prerequisite ?? '—')}</td>
                <td>${statusPill(st.status, st.projectWording)}</td>
                <td class="mono small">${st.releaseRecordRef ? `${esc(st.releaseRecordRef)}${st.releaseCommit ? ` (${esc(st.releaseCommit.slice(0, 10))})` : ''}` : '—'}</td>
              </tr>`,
            )
            .join('')}</tbody>
        </table>`
      : '';

    const tasksHtml = ov.currentTasks.length
      ? ov.currentTasks
          .map(
            (t) => `<div class="item-card">
              <div class="line">
                <strong>${esc(t.title)}</strong>
                <div class="badge-row">${originPill(t.origin)}${statusPill(t.status, t.projectWording)}</div>
              </div>
              <p class="small mt-sm">${esc(t.detail)}</p>
              ${t.ownerRole ? `<div class="small muted mt-sm">责任角色：${esc(t.ownerRole)}</div>` : ''}
              ${renderCitationsBlock(t.citations, snap.id, ws.workspaceId)}
            </div>`,
          )
          .join('')
      : `<div class="item-card"><span class="pill gray">未识别到明确的开发任务</span><p class="small muted mt-sm">${esc(ov.noActiveTaskReason ?? '项目未声明当前正在进行的开发任务。')}</p></div>`;

    const nextStepsHtml = ov.nextSteps.length
      ? ov.nextSteps
          .map((n) => {
            const [kLabel, kTone] = NEXT_KIND_LABELS[n.kind] ?? [n.kind, 'gray'];
            return `<div class="item-card ${n.kind === 'blocked_prerequisite' ? 'blocker' : ''}">
              <div class="line">
                <strong>${esc(n.title)}</strong>
                <div class="badge-row">${originPill(n.origin)}<span class="pill ${kTone}">${esc(kLabel)}</span>${statusPill(n.status)}</div>
              </div>
              <p class="small mt-sm">${esc(n.minimumAction)}</p>
              ${n.responsibleRole ? `<div class="small muted mt-sm">责任角色：${esc(n.responsibleRole)}</div>` : ''}
              ${
                n.preconditions.length
                  ? `<ul class="diff-list small muted">${n.preconditions.map((p) => `<li>前置/边界：${esc(p)}</li>`).join('')}</ul>`
                  : ''
              }
              ${renderCitationsBlock(n.citations, snap.id, ws.workspaceId)}
            </div>`;
          })
          .join('')
      : '<p class="muted small">当前无明确下一步记录。</p>';

    const stopPointsHtml = ov.stopPoints.length
      ? ov.stopPoints
          .map(
            (sp) => `<div class="item-card warn">
              <div class="line"><span>${esc(sp.text)}</span>${originPill(sp.origin)}</div>
              <div class="small muted mt-sm">出处范围：${esc(sp.scope)}</div>
              ${renderCitationsBlock(sp.citations, snap.id, ws.workspaceId)}
            </div>`,
          )
          .join('')
      : '<p class="muted small">已授权文档中未提取到显式停点条目。</p>';

    const gapsHtml = ov.gaps.length
      ? ov.gaps
          .map(
            (g) => `<div class="item-card ${g.severity === 'blocker' ? 'blocker' : g.severity === 'warn' ? 'warn' : ''}">
              <div class="line">
                <strong>${esc(g.title)}</strong>
                <div class="badge-row">
                  ${originPill(g.origin)}
                  <span class="pill ${g.severity === 'blocker' ? 'red' : g.severity === 'warn' ? 'amber' : 'gray'}">${esc(GAP_KIND_LABELS[g.kind] ?? g.kind)}</span>
                </div>
              </div>
              <p class="small mt-sm">${esc(g.reason)}</p>
              ${renderCitationsBlock(g.citations, snap.id, ws.workspaceId)}
            </div>`,
          )
          .join('')
      : '<p class="muted small">本次核对未发现材料缺失、读取失败或跨来源冲突。</p>';

    const localObsHtml = ov.localObservations.length
      ? ov.localObservations
          .map((o) => {
            const tone =
              o.status === 'verified'
                ? 'green'
                : o.status === 'mismatch'
                  ? 'red'
                  : o.status === 'sample_only'
                    ? 'purple'
                    : 'amber';
            const lbl =
              o.status === 'verified'
                ? '本机已核对'
                : o.status === 'mismatch'
                  ? '本机核对不一致'
                  : o.status === 'sample_only'
                    ? '仓库对照样本（非本机亲跑）'
                    : '本机未核验';
            return `<div class="item-card ${o.status === 'mismatch' ? 'blocker' : ''}">
              <div class="line">
                <strong>${esc(o.title)}</strong>
                <div class="badge-row">${originPill('local_observation')}<span class="pill ${tone}">${esc(lbl)}</span></div>
              </div>
              <p class="small mt-sm">${esc(o.detail)}</p>
              ${renderCitationsBlock(o.citations, snap.id, ws.workspaceId)}
            </div>`;
          })
          .join('')
      : '<p class="muted small">无额外本机核对条目。</p>';

    const evidenceDrawerHtml = projectEvidenceDrawer
      ? `<div class="panel" id="evidenceDrawerPanel">
          <div class="line">
            <h3>版本化依据查看 · 快照 #${projectEvidenceDrawer.snapshotId} · <span class="mono">${esc(projectEvidenceDrawer.relativePath)}</span></h3>
            <button type="button" id="btnCloseProjectEv" class="btn quiet">关闭</button>
          </div>
          ${
            projectEvidenceDrawer.liveChangedWarning
              ? `<div class="callout danger mt-sm">${esc(projectEvidenceDrawer.liveChangedWarning)}</div>`
              : ''
          }
          <div class="kv-list">
            <div class="kv"><span>定位</span><span class="mono">${esc(projectEvidenceDrawer.locator ?? '全文')}${projectEvidenceDrawer.lineStart ? ` (L${projectEvidenceDrawer.lineStart}${projectEvidenceDrawer.lineEnd && projectEvidenceDrawer.lineEnd !== projectEvidenceDrawer.lineStart ? '-L' + projectEvidenceDrawer.lineEnd : ''})` : ''}</span></div>
            <div class="kv"><span>历史快照 SHA-256</span><span class="mono">${esc(projectEvidenceDrawer.snapshotSha256 ?? '—')}</span></div>
            <div class="kv"><span>当前磁盘 SHA-256</span><span class="mono">${esc(projectEvidenceDrawer.liveSha256 ?? '未读取/不可读')} ${projectEvidenceDrawer.liveMatchesSnapshot ? '（与历史快照一致）' : '（不一致或未读盘）'}</span></div>
          </div>
          ${
            projectEvidenceDrawer.readable && projectEvidenceDrawer.contentPreview !== null
              ? `<pre class="code-box">${esc(projectEvidenceDrawer.contentPreview)}</pre>`
              : `<p class="muted mt-sm">无法展示正文：${esc(projectEvidenceDrawer.reason ?? '不可读')}</p>`
          }
        </div>`
      : '';

    const activeConfs = confirmationsCache.filter((c) => c.supersededBy === null);
    const confListHtml = activeConfs.length
      ? activeConfs
          .map((c) => {
            const tone = c.validity === 'valid' ? 'green' : c.validity === 'invalidated' ? 'amber' : 'gray';
            const vLabel =
              c.validity === 'valid'
                ? '有效'
                : c.validity === 'invalidated'
                  ? '关键依据已变更，需重核'
                  : '已撤销';
            return `<div class="item-card ${c.validity === 'invalidated' ? 'warn' : ''}">
              <div class="line">
                <strong>${esc(c.targetLabel)}</strong>
                <div class="badge-row">
                  ${originPill('user_selection')}
                  <span class="pill blue">${esc(CHOICE_LABELS[c.choice] ?? c.choice)}</span>
                  <span class="pill ${tone}">${esc(vLabel)}</span>
                </div>
              </div>
              ${c.note ? `<p class="small mt-sm">我的备注：${esc(c.note)}</p>` : ''}
              <div class="small muted mt-sm">绑定快照 #${c.boundSnapshotId} · 绑定依据：${esc(Object.keys(c.boundDigests).join(', '))}</div>
              ${c.invalidatedReason ? `<div class="small mt-sm">失效原因：${esc(c.invalidatedReason)}</div>` : ''}
              ${
                c.validity !== 'revoked' && !ws.revoked
                  ? `<div class="btn-row"><button type="button" class="btn danger" data-revoke-conf="${c.id}">撤销此安排</button></div>`
                  : ''
              }
            </div>`;
          })
          .join('')
      : '<p class="muted small">尚未保存任何本机个人确认或优先安排。</p>';

    const promptsHtml = !ws.revoked
      ? ov.confirmationPrompts
          .map(
            (pr, idx) => `<div class="item-card">
              <div class="line"><strong>${esc(pr.title)}</strong>${originPill('user_selection')}</div>
              <p class="small muted mt-sm">${esc(pr.detail)}</p>
              <div class="btn-row">
                ${pr.suggestedChoices
                  .map(
                    (sc) =>
                      `<button type="button" class="btn quiet" data-prompt-idx="${idx}" data-prompt-choice="${esc(sc.choice)}" ${workerDown || ws.revoked || ws.reauthRequired ? 'disabled' : ''}>${esc(sc.label)}</button>`,
                  )
                  .join('')}
              </div>
            </div>`,
          )
          .join('')
      : '';

    el.innerHTML = `
      ${
        ws.reauthRequired
          ? `<div class="callout">该工作区系从备份恢复：当前仅展示历史快照（离线只读，禁止自动读盘与监听）。请点击左侧「重新授权目录访问…」显式重新授权。</div>`
          : ''
      }
      ${
        isUnknown
          ? `<div class="callout danger">当前状态未知（${esc(workerDown ? '独立工作进程未就绪' : ws.lastCheckReason ?? '读取失败')}）；下方仅保留上次完整历史快照 #${snap.id}，不代表当前磁盘现状。</div>`
          : ''
      }
      ${
        ov.hasBlockingConflict
          ? `<div class="callout danger"><strong>跨来源冲突 / 签署核对阻断：</strong>${esc(ov.promotionBlockedReason ?? '存在冲突，已停止自动推荐晋级')}</div>`
          : ''
      }

      <div class="panel summary">
        <div class="line">
          <span class="eyebrow">${esc(PROFILE_LABELS[ov.profile])} · ${ov.sourceClass === 'real_project' ? '真实/公开只读项目' : '合成对照样本'}</span>
          <div class="badge-row">
            ${statusPill(ov.stage.status, ov.stage.projectWording)}
            <span class="pill gray">${vc.samplingMode === 'git_and_files' ? 'Git + 文件快照' : '纯文件快照'}</span>
          </div>
        </div>
        <h2>${esc(ov.projectName)} — ${esc(ov.stage.title)}</h2>
        <p>${esc(ov.stage.summary)}</p>
        <div class="line mt-md">
          <span class="small">分支范围：${esc(vc.branchScopeLabel)} · 离线状态：${esc(vc.remoteSyncNote)} · 最近核对：${esc(fmtTime(ws.lastSuccessCheckAt))}</span>
          <select id="projSnapSelect" aria-label="切换历史快照">${snapOpts}</select>
        </div>
      </div>

      ${evidenceDrawerHtml}

      ${(() => {
        const wv = (window as unknown as {
          __tdWorktreeView?: {
            renderOverviewWorktreeStrip: (wsId: string, snap: Record<string, unknown> | null) => string;
          };
        }).__tdWorktreeView;
        return wv ? wv.renderOverviewWorktreeStrip(ws.workspaceId, summary.latestWorktreeSnapshot ?? null) : '';
      })()}

      <div class="panel">
        <div class="section-header">
          <h3>版本与取样身份（分别记录，绝不混写）</h3>
          <span class="small muted">快照 #${snap.id} · ${esc(snap.evaluatorVersion)}</span>
        </div>
        <div class="identity-grid">${identitiesHtml}</div>
      </div>

      <div class="panel">
        <div class="section-header">
          <h2>一、项目说了什么</h2>
          <div class="badge-row">${originPill('project_record')}${originPill('rule_derivation')}</div>
        </div>

        <h3>当前阶段</h3>
        <div class="item-card">
          <div class="line">
            <strong>${esc(ov.stage.title)}</strong>
            <div class="badge-row">${originPill(ov.stage.origin)}${statusPill(ov.stage.status, ov.stage.projectWording)}</div>
          </div>
          <p class="small mt-sm">${esc(ov.stage.summary)}</p>
          ${stageRowsHtml}
          ${renderCitationsBlock(ov.stage.citations, snap.id, ws.workspaceId)}
        </div>

        <h3 class="mt-lg">当前生效任务</h3>
        ${tasksHtml}

        <h3 class="mt-lg">下一责任角色</h3>
        <div class="item-card">
          <div class="line">
            <strong>${esc(ov.nextOwnerRole.display)}</strong>
            ${originPill(ov.nextOwnerRole.origin)}
          </div>
          ${renderCitationsBlock(ov.nextOwnerRole.citations, snap.id, ws.workspaceId)}
        </div>

        <h3 class="mt-lg">下一步</h3>
        ${nextStepsHtml}

        <h3 class="mt-lg">停点与禁做项（哪些不能做）</h3>
        ${stopPointsHtml}

        <h3 class="mt-lg">缺口、冲突与范围限定</h3>
        ${gapsHtml}
      </div>

      <div class="panel">
        <div class="section-header">
          <h2>二、本机能核到什么</h2>
          ${originPill('local_observation')}
        </div>
        ${localObsHtml}
      </div>

      <div class="panel">
        <div class="section-header">
          <h2>三、用户选了什么（我的安排）</h2>
          ${originPill('user_selection')}
        </div>
        <div class="disclaimer-box">
          以下个人确认仅保存在本机 SQLite，绑定项目、字段与具体文件摘要；<strong>不等同于项目签署、Agent 已接单、已执行、已发消息或已授权读写</strong>。无关文件变化不重复询问，关键依据变化时仅提示重核对应项。
        </div>
        ${promptsHtml}
        ${
          !ws.revoked
            ? `<form id="customPriorityForm" class="form-grid mt-md">
                <div class="field">
                  <label for="confChoice">新增/更新本机个人安排</label>
                  <select id="confChoice">
                    <option value="custom_priority">标记个人优先事项</option>
                    <option value="adopt">采纳当前建议</option>
                    <option value="defer">暂缓处理</option>
                    <option value="undecided">暂不决定</option>
                  </select>
                </div>
                <div class="field">
                  <label for="confNote">说明备注（仅本机可见）</label>
                  <input id="confNote" type="text" maxlength="500" placeholder="例如：下周优先核对 M3 量化条件">
                </div>
                <div class="field full">
                  <button type="submit" class="btn quiet" ${workerDown || ws.revoked || ws.reauthRequired ? 'disabled' : ''}>保存本机个人安排</button>
                </div>
              </form>`
            : ''
        }
        <h3 class="mt-md">已保存的本机安排（${activeConfs.length}）</h3>
        ${confListHtml}
      </div>
    `;

    el.querySelector('#projSnapSelect')?.addEventListener('change', (ev) => {
      const val = Number((ev.target as HTMLSelectElement).value);
      selectedSnapshotId = val;
      followLatestSnap = val === latestSnap.id;
      projectEvidenceDrawer = null;
      renderProjectOverviewTab(summary, workerDown, deps);
    });

    el.querySelector('#btnCloseProjectEv')?.addEventListener('click', () => {
      projectEvidenceDrawer = null;
      renderProjectOverviewTab(summary, workerDown, deps);
    });

    el.querySelectorAll<HTMLButtonElement>('[data-open-ev-path]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ls = btn.dataset.openEvLs ? Number(btn.dataset.openEvLs) : null;
        const le = btn.dataset.openEvLe ? Number(btn.dataset.openEvLe) : null;
        void deps.openEvidence({
          workspaceId: btn.dataset.openEvWs!,
          snapshotId: Number(btn.dataset.openEvSnap!),
          relativePath: btn.dataset.openEvPath!,
          locator: btn.dataset.openEvLoc || null,
          lineStart: ls,
          lineEnd: le,
        });
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-prompt-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pr = ov.confirmationPrompts[Number(btn.dataset.promptIdx)];
        if (!pr) return;
        void deps.saveConfirmation({
          workspaceId: ws.workspaceId,
          fieldKey: pr.fieldKey,
          targetLabel: pr.title,
          choice: btn.dataset.promptChoice as ProjectConfirmationChoice,
          note: '',
          boundPaths: pr.boundPaths,
          boundSnapshotId: snap.id,
        });
      });
    });

    el.querySelector('#customPriorityForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const choice = (el.querySelector('#confChoice') as HTMLSelectElement).value as ProjectConfirmationChoice;
      const note = (el.querySelector('#confNote') as HTMLInputElement).value.trim();
      clearProjectDrafts(ws.workspaceId, ['confChoice', 'confNote']);
      void deps.saveConfirmation({
        workspaceId: ws.workspaceId,
        fieldKey: 'personal_priority',
        targetLabel: `个人优先级安排（基于 ${ov.stage.title}）`,
        choice,
        note,
        boundPaths: Object.keys(snap.sourceDigests),
        boundSnapshotId: snap.id,
      });
    });

    bindAndRestoreProjectDrafts(el, ws.workspaceId, prevFocus, ['confChoice', 'confNote']);

    el.querySelectorAll<HTMLButtonElement>('[data-revoke-conf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void deps.revokeConfirmation(ws.workspaceId, Number(btn.dataset.revokeConf!));
      });
    });

    el.querySelector('[data-jump-wt-tab]')?.addEventListener('click', () => {
      deps.jumpToWorktrees?.();
    });

    const ovWt = (summary.latestWorktreeSnapshot as { overview?: { viewingWorktreeKey?: string; formalBasisWorktreeKey?: string } } | null)?.overview;
    const viewSel = el.querySelector('#ovViewingTreeSel') as HTMLSelectElement | null;
    const formalSel = el.querySelector('#ovFormalTreeSel') as HTMLSelectElement | null;
    if (viewSel && ovWt?.viewingWorktreeKey) {
      viewSel.value = ovWt.viewingWorktreeKey;
      viewSel.addEventListener('change', () => {
        void deps.switchWorktreeRoles?.({ viewingWorktreeKey: viewSel.value });
      });
    }
    if (formalSel && ovWt?.formalBasisWorktreeKey) {
      formalSel.value = ovWt.formalBasisWorktreeKey;
      formalSel.addEventListener('change', () => {
        void deps.switchWorktreeRoles?.({ formalBasisWorktreeKey: formalSel.value });
      });
    }
  }

  function renderProjectSnapshotsTab(
    summary: { workspace: Record<string, unknown> },
    onSelectDiff: (beforeId: number | null, afterId: number) => Promise<void>,
  ): void {
    const el = document.getElementById('ptab-snapshots')!;
    if (!snapshotsCache.length) {
      el.innerHTML = '<div class="panel"><p class="muted">尚无历史快照。</p></div>';
      return;
    }

    const opts = snapshotsCache
      .map(
        (s) =>
          `<option value="${s.id}">#${s.id} · ${esc(fmtTime(s.createdAt))} · ${esc(s.overview.stage.title)}</option>`,
      )
      .join('');

    const latestSnap = snapshotsCache[snapshotsCache.length - 1];
    const fileRows = latestSnap.overview.versionContext.files
      .map(
        (f) => `<tr>
          <td class="mono">${esc(f.relativePath)}</td>
          <td><span class="pill ${f.readable ? 'green' : f.exists ? 'red' : 'amber'}">${f.readable ? '可读' : f.exists ? '读取失败' : '缺失'}</span></td>
          <td class="mono small">${esc(f.sha256 ? f.sha256.slice(0, 16) + '…' : '—')}</td>
          <td class="small muted">${esc(f.errorMessage ?? (f.sizeBytes !== null ? `${f.sizeBytes} B` : '—'))}</td>
        </tr>`,
      )
      .join('');

    el.innerHTML = `
      <div class="panel">
        <h2>快照对比（共 ${snapshotsCache.length} 份）</h2>
        <div class="form-grid">
          <div class="field">
            <label for="pDiffBefore">基线快照</label>
            <select id="pDiffBefore"><option value="">（无基线）</option>${opts}</select>
          </div>
          <div class="field">
            <label for="pDiffAfter">目标快照</label>
            <select id="pDiffAfter">${opts}</select>
          </div>
        </div>
        ${
          projectDiff
            ? `<ul class="diff-list mt-md">${projectDiff.summaryLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
            : '<p class="muted small mt-sm">选择两个快照查看阶段、提交与文件内容变化。</p>'
        }
      </div>

      <div class="panel">
        <h3>最新快照 #${latestSnap.id} 批准文件摘要</h3>
        <table class="table">
          <thead><tr><th>相对路径</th><th>状态</th><th>SHA-256</th><th>大小 / 错误</th></tr></thead>
          <tbody>${fileRows}</tbody>
        </table>
      </div>
    `;

    const selBefore = el.querySelector('#pDiffBefore') as HTMLSelectElement;
    const selAfter = el.querySelector('#pDiffAfter') as HTMLSelectElement;
    selBefore.value = projectDiffBeforeId !== null ? String(projectDiffBeforeId) : '';
    selAfter.value = projectDiffAfterId !== null ? String(projectDiffAfterId) : String(latestSnap.id);

    const trigger = () => {
      const b = selBefore.value ? Number(selBefore.value) : null;
      const a = Number(selAfter.value);
      projectDiffBeforeId = b;
      projectDiffAfterId = a;
      void onSelectDiff(b, a);
    };
    selBefore.addEventListener('change', trigger);
    selAfter.addEventListener('change', trigger);
  }

  function renderProjectScopeTab(
    summary: { workspace: Record<string, unknown> },
    deps: {
      loadPreview: (workspaceId: string) => Promise<void>;
      saveScope: (payload: {
        workspaceId: string;
        profile: ProjectProfile;
        sourceClass: SourceClass;
        allowedPaths: string[];
        manualMappings: ManualDocMapping[];
        permissions: { allowRetainHistory: boolean; allowGit: boolean };
      }) => Promise<void>;
    },
    workerDown = false,
  ): void {
    const el = document.getElementById('ptab-scope')!;
    const prevFocus = captureProjectFocus(el);
    const ws = summary.workspace as {
      workspaceId: string;
      revoked: boolean;
      reauthRequired: boolean;
      sourceClass: SourceClass;
      projectScope: {
        profile: ProjectProfile;
        allowedPaths: string[];
        manualMappings: ManualDocMapping[];
        permissions: { allowRetainHistory: boolean; allowGit: boolean };
      } | null;
    };

    if (ws.revoked || !ws.projectScope) {
      el.innerHTML = '<div class="panel"><p class="muted">该工作区已撤权或缺少范围配置。</p></div>';
      return;
    }

    const sc = ws.projectScope;
    const candidatePaths = scopeEditPreview
      ? [...new Set([...sc.allowedPaths, ...scopeEditPreview.availableDocs.map((d) => d.relativePath)])].sort()
      : sc.allowedPaths;
    const allowedSet = new Set(sc.allowedPaths);

    const statusMap = sc.manualMappings.find((m) => m.role === 'status');
    const tasksMap = sc.manualMappings.find((m) => m.role === 'tasks');
    const nextMap = sc.manualMappings.find((m) => m.role === 'next_step');
    const stopMap = sc.manualMappings.find((m) => m.role === 'stop_points');

    const pathOptions = candidatePaths.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');

    el.innerHTML = `
      <div class="panel">
        <div class="line">
          <h2>只读范围、分级权限与手动映射</h2>
          <button type="button" id="btnScanCandidates" class="btn quiet" ${ws.reauthRequired ? 'disabled' : ''}>重新列举可选文档</button>
        </div>
        <form id="editScopeForm" class="mt-md">
          <div class="form-grid">
            <div class="field">
              <label for="editProfile">适配模式</label>
              <select id="editProfile">
                <option value="genesis" ${sc.profile === 'genesis' ? 'selected' : ''}>Genesis</option>
                <option value="replaydelta" ${sc.profile === 'replaydelta' ? 'selected' : ''}>ReplayDelta</option>
                <option value="tracedesk" ${sc.profile === 'tracedesk' ? 'selected' : ''}>TraceDesk</option>
                <option value="generic" ${sc.profile === 'generic' ? 'selected' : ''}>通用手动映射</option>
              </select>
            </div>
            <div class="field">
              <label for="editSourceClass">资料属性</label>
              <select id="editSourceClass">
                <option value="real_project" ${ws.sourceClass === 'real_project' ? 'selected' : ''}>真实/公开只读项目</option>
                <option value="synthetic_sample" ${ws.sourceClass === 'synthetic_sample' ? 'selected' : ''}>合成对照样本</option>
              </select>
            </div>
          </div>

          <div class="perm-grid mt-md">
            <label class="perm-box"><input id="editRetain" type="checkbox" ${sc.permissions.allowRetainHistory ? 'checked' : ''}> 允许本机保留历史快照正文</label>
            <label class="perm-box"><input id="editGit" type="checkbox" ${sc.permissions.allowGit ? 'checked' : ''}> 允许只读 Git 元数据（关闭即纯文件快照模式）</label>
          </div>

          <h3 class="mt-md">已批准读取的相对路径（${sc.allowedPaths.length}）</h3>
          <div class="check-list mt-sm">
            ${candidatePaths
              .map(
                (p) => `<label class="check-item"><input type="checkbox" name="editPath" value="${esc(p)}" ${allowedSet.has(p) ? 'checked' : ''}><span class="mono">${esc(p)}</span></label>`,
              )
              .join('')}
          </div>

          <h3 class="mt-md">手动文档与段落映射（用于普通仓库或歧义来源）</h3>
          <div class="form-grid">
            <div class="field"><label>状态文档</label><select id="emStatusDoc"><option value="">（无）</option>${pathOptions}</select></div>
            <div class="field"><label>状态标题</label><input id="emStatusHead" type="text" value="${esc(statusMap?.sectionHeading ?? '')}"></div>
            <div class="field"><label>任务文档</label><select id="emTasksDoc"><option value="">（无）</option>${pathOptions}</select></div>
            <div class="field"><label>任务标题</label><input id="emTasksHead" type="text" value="${esc(tasksMap?.sectionHeading ?? '')}"></div>
            <div class="field"><label>下一步文档</label><select id="emNextDoc"><option value="">（无）</option>${pathOptions}</select></div>
            <div class="field"><label>下一步标题</label><input id="emNextHead" type="text" value="${esc(nextMap?.sectionHeading ?? '')}"></div>
            <div class="field"><label>停点文档</label><select id="emStopDoc"><option value="">（无）</option>${pathOptions}</select></div>
            <div class="field"><label>停点标题</label><input id="emStopHead" type="text" value="${esc(stopMap?.sectionHeading ?? '')}"></div>
          </div>

          <div class="btn-row mt-md">
            <button type="submit" class="btn primary" ${ws.reauthRequired || workerDown ? 'disabled' : ''}>保存范围并重新核对</button>
          </div>
        </form>
      </div>
    `;

    (el.querySelector('#emStatusDoc') as HTMLSelectElement).value = statusMap?.relativePath ?? '';
    (el.querySelector('#emTasksDoc') as HTMLSelectElement).value = tasksMap?.relativePath ?? '';
    (el.querySelector('#emNextDoc') as HTMLSelectElement).value = nextMap?.relativePath ?? '';
    (el.querySelector('#emStopDoc') as HTMLSelectElement).value = stopMap?.relativePath ?? '';

    el.querySelector('#btnScanCandidates')?.addEventListener('click', () => {
      void deps.loadPreview(ws.workspaceId);
    });

    el.querySelector('#editScopeForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const allowedPaths = Array.from(el.querySelectorAll<HTMLInputElement>('input[name="editPath"]:checked')).map(
        (c) => c.value,
      );
      const mappings: ManualDocMapping[] = [];
      const pushMap = (docId: string, headId: string, role: ManualMappingRole) => {
        const doc = (el.querySelector(docId) as HTMLSelectElement).value;
        const head = (el.querySelector(headId) as HTMLInputElement).value.trim() || null;
        if (doc && allowedPaths.includes(doc)) {
          mappings.push({ relativePath: doc, sectionHeading: head, role });
        }
      };
      pushMap('#emStatusDoc', '#emStatusHead', 'status');
      pushMap('#emTasksDoc', '#emTasksHead', 'tasks');
      pushMap('#emNextDoc', '#emNextHead', 'next_step');
      pushMap('#emStopDoc', '#emStopHead', 'stop_points');

      clearProjectDrafts(ws.workspaceId, [
        'editProfile',
        'editSourceClass',
        'editRetain',
        'editGit',
        'emStatusDoc',
        'emStatusHead',
        'emTasksDoc',
        'emTasksHead',
        'emNextDoc',
        'emNextHead',
        'emStopDoc',
        'emStopHead',
      ]);
      void deps.saveScope({
        workspaceId: ws.workspaceId,
        profile: (el.querySelector('#editProfile') as HTMLSelectElement).value as ProjectProfile,
        sourceClass: (el.querySelector('#editSourceClass') as HTMLSelectElement).value as SourceClass,
        allowedPaths,
        manualMappings: mappings,
        permissions: {
          allowRetainHistory: (el.querySelector('#editRetain') as HTMLInputElement).checked,
          allowGit: (el.querySelector('#editGit') as HTMLInputElement).checked,
        },
      });
    });

    bindAndRestoreProjectDrafts(el, ws.workspaceId, prevFocus, [
      'editProfile',
      'editSourceClass',
      'editRetain',
      'editGit',
      'emStatusDoc',
      'emStatusHead',
      'emTasksDoc',
      'emTasksHead',
      'emNextDoc',
      'emNextHead',
      'emStopDoc',
      'emStopHead',
    ]);
  }

  (window as unknown as Record<string, unknown>).__tdProjectView = {
    STATUS_LABELS,
    PROFILE_LABELS,
    getActiveTab: () => activeProjectTab,
    setActiveTab: (t: 'overview' | 'worktrees' | 'snapshots' | 'scope' | 'audit') => {
      activeProjectTab = t;
    },
    resetSelection: () => {
      selectedSnapshotId = null;
      followLatestSnap = true;
      projectDiff = null;
      projectDiffBeforeId = null;
      projectDiffAfterId = null;
      projectEvidenceDrawer = null;
      scopeEditPreview = null;
      dirtyProjectDraftsByWs.clear();
    },
    setSnapshots: (snaps: ProjectSnapshot[], confs: ProjectConfirmationRecord[]) => {
      snapshotsCache = snaps;
      confirmationsCache = confs;
      if (!snaps.length) {
        selectedSnapshotId = null;
        projectDiffBeforeId = null;
        projectDiffAfterId = null;
        projectDiff = null;
      } else {
        const latestId = snaps[snaps.length - 1].id;
        if (followLatestSnap || !selectedSnapshotId || !snaps.some((s) => s.id === selectedSnapshotId)) {
          selectedSnapshotId = latestId;
          followLatestSnap = true;
        }
        if (!projectDiffAfterId || !snaps.some((s) => s.id === projectDiffAfterId)) {
          projectDiffAfterId = latestId;
          projectDiffBeforeId = snaps.length >= 2 ? snaps[snaps.length - 2].id : null;
        }
      }
      return { beforeId: projectDiffBeforeId, afterId: projectDiffAfterId };
    },
    setDiff: (d: ProjectSnapshotDiff | null) => {
      projectDiff = d;
    },
    setEvidenceDrawer: (ev: ProjectEvidenceView | null) => {
      projectEvidenceDrawer = ev;
    },
    setScopeEditPreview: (p: ProjectScopePreview | null) => {
      scopeEditPreview = p;
    },
    renderScopePreviewModal,
    renderProjectOverviewTab,
    renderProjectSnapshotsTab,
    renderProjectScopeTab,
  };
})();
