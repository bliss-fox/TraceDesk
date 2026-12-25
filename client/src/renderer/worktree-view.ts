(() => {
  type EpistemicLevel =
    | 'machine_measured'
    | 'project_record'
    | 'user_specified'
    | 'revocable_suggestion'
    | 'unknown'
    | 'conflict';
  type WorkflowMode =
    | 'main_single_writer'
    | 'short_task_branch'
    | 'direct_doc_edit'
    | 'special_agreement'
    | 'unspecified';
  type TaskBindingAction =
    | 'bind_commit_only'
    | 'track_round_here'
    | 'new_local_task'
    | 'discussion_only'
    | 'defer_binding'
    | 'split_task'
    | 'correct_binding'
    | 'undo_binding';

  const EPISTEMIC_LABELS: Record<EpistemicLevel, [string, string]> = {
    machine_measured: ['机器实测', 'green'],
    project_record: ['项目记录', 'blue'],
    user_specified: ['本人指定', 'amber'],
    revocable_suggestion: ['可撤销建议', 'purple'],
    unknown: ['未知', 'gray'],
    conflict: ['冲突', 'red'],
  };

  const WORKFLOW_LABELS: Record<WorkflowMode, string> = {
    main_single_writer: '主仓单写 (main)',
    short_task_branch: '短期任务分支',
    direct_doc_edit: '独立说明直改',
    special_agreement: '专项另约',
    unspecified: '未指定',
  };

  const ACTION_LABELS: Record<TaskBindingAction, string> = {
    bind_commit_only: '只关联某次提交',
    track_round_here: '从这里跟踪本轮',
    new_local_task: '新建本地任务',
    discussion_only: '只作讨论',
    defer_binding: '暂不关联',
    split_task: '拆分任务',
    correct_binding: '纠正关联',
    undo_binding: '撤销关联',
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

  function epiPill(level: EpistemicLevel): string {
    const [label, tone] = EPISTEMIC_LABELS[level] ?? [level, 'gray'];
    return `<span class="pill ${tone}">${esc(label)}</span>`;
  }

  let wtConfigCache: Record<string, unknown> | null = null;
  let wtSnapshotsCache: Record<string, unknown>[] = [];
  let wtRegistryPreview: Record<string, unknown> | null = null;
  let reverseLookupCache: Record<string, unknown> | null = null;
  let commitCompareCache: Record<string, unknown> | null = null;

  /**
   * Compact 30-second summary strip rendered right inside P2.1-A's Project Overview!
   */
  function renderOverviewWorktreeStrip(
    wsId: string,
    latestWtSnap: Record<string, unknown> | null,
  ): string {
    const snap = latestWtSnap ?? (wtSnapshotsCache.length ? wtSnapshotsCache[wtSnapshotsCache.length - 1] : null);
    if (!snap) {
      return `<div class="panel wt-strip">
        <div class="line">
          <div>
            <span class="eyebrow">P2.1-B · 工作树与交付</span>
            <h3>尚未建立工作树与交付快照</h3>
            <p class="small muted">打开「工作树与交付」标签页预览同仓登记、授权实施树或核对交付清单（默认离线且不探测未授权兄弟目录）。</p>
          </div>
          <button type="button" class="btn quiet" data-jump-wt-tab="${esc(wsId)}">打开工作树与交付 →</button>
        </div>
      </div>`;
    }

    const ov = snap.overview as Record<string, any>;
    const ps = ov.primarySummary;
    const axes = ov.statusAxes;
    const authTrees = (ov.worktrees as any[]).filter((w) => w.authorizationState === 'authorized');

    const treeOpts = authTrees
      .map((w) => `<option value="${esc(w.worktreeKey)}">${esc(w.alias)}</option>`)
      .join('');

    return `<div class="panel wt-strip">
      <div class="line">
        <div>
          <span class="eyebrow">P2.1-B · 工作树与交付 30 秒速览</span>
          <h3>${esc(ps.recommendedVerifyPackage.label)}</h3>
        </div>
        <div class="badge-row">
          <span class="pill blue">${esc(WORKFLOW_LABELS[ov.workflowMode as WorkflowMode] ?? ov.workflowMode)}</span>
          <button type="button" class="btn quiet" data-jump-wt-tab="${esc(wsId)}">展开完整工作树与交付 →</button>
        </div>
      </div>

      ${ps.formalWriterConflict ? `<div class="callout danger mt-sm">${esc(ps.formalWriterConflict)}</div>` : ''}

      <div class="wt-quick-grid mt-sm">
        <div class="identity-card">
          <div class="id-label">当前查看位置 / 正式写入位置</div>
          <div class="id-val">${esc(ps.viewingLocationLabel)}</div>
          <div class="id-note">正式写入：${esc(ps.formalWriterLabel)}</div>
        </div>
        <div class="identity-card">
          <div class="id-label">相对主线 (${esc(ov.mainlineRef)}) 与未提交风险</div>
          <div class="id-val">${esc(ps.relativeToMainlineSummary)}</div>
          <div class="id-note">${esc(ps.uncommittedSummary)}</div>
        </div>
        <div class="identity-card">
          <div class="id-label">独立复验目标与交付依据</div>
          <div class="id-val">${esc(ps.recommendedVerifyCodeOid ? ps.recommendedVerifyCodeOid.slice(0, 12) : '未指定提交')} · ${esc(ps.recommendedVerifyPackage.worktreeAlias ?? '无匹配包树')}</div>
          <div class="id-note">${esc(ps.recommendedVerifyPackage.basis)}</div>
        </div>
        <div class="identity-card">
          <div class="id-label">最小缺口 (${ps.minimalGaps.length})</div>
          <div class="id-val">${esc(ps.minimalGaps[0] ?? '无阻断缺口')}</div>
          <div class="id-note">${esc(ps.nextUserDecisions[0] ?? '')}</div>
        </div>
      </div>

      <div class="axes-strip mt-sm">
        <span class="pill ${axes.ownerDecision.status === 'accepted' || axes.ownerDecision.status === 'accepted_limited' ? 'green' : axes.ownerDecision.status === 'rejected' ? 'red' : 'amber'}">负责人：${esc(axes.ownerDecision.status)}</span>
        <span class="pill ${axes.mainlineInclusion.status === 'included_in_main' ? 'green' : axes.mainlineInclusion.status === 'unknown' ? 'gray' : 'amber'}">主线：${esc(axes.mainlineInclusion.status)}</span>
        <span class="pill ${axes.remoteVerification.status === 'verified_by_receipt' ? 'green' : 'gray'}">远端：${esc(axes.remoteVerification.status)}</span>
        <span class="pill ${axes.releaseStatus.status === 'published_recorded' ? 'green' : 'gray'}">发布：${esc(axes.releaseStatus.status)}</span>
        <span class="pill ${axes.recoverableBackup.status === 'uncommitted_no_backup' ? 'red' : axes.recoverableBackup.status === 'verified_local_backup' ? 'green' : 'amber'}">可恢复：${esc(axes.recoverableBackup.status)}</span>
      </div>

      ${
        authTrees.length > 1
          ? `<div class="form-grid mt-sm">
              <div class="field">
                <label for="ovViewingTreeSel">当前查看位置</label>
                <select id="ovViewingTreeSel">${treeOpts}</select>
              </div>
              <div class="field">
                <label for="ovFormalTreeSel">正式依据位置</label>
                <select id="ovFormalTreeSel">${treeOpts}</select>
              </div>
            </div>`
          : ''
      }
    </div>`;
  }

  const dirtyDraftsByWs = new Map<string, Map<string, string | boolean>>();

  function getWsDrafts(wsId: string): Map<string, string | boolean> {
    let m = dirtyDraftsByWs.get(wsId);
    if (!m) {
      m = new Map<string, string | boolean>();
      dirtyDraftsByWs.set(wsId, m);
    }
    return m;
  }

  function clearFormDrafts(wsId: string, ids: string[]): void {
    const m = dirtyDraftsByWs.get(wsId);
    if (!m) return;
    for (const id of ids) m.delete(id);
  }

  function captureActiveFocus(container: HTMLElement): { id: string; start: number | null; end: number | null } | null {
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
    wsId: string,
    prevFocus: { id: string; start: number | null; end: number | null } | null,
  ): void {
    const drafts = getWsDrafts(wsId);
    container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      'input[id], select[id], textarea[id]',
    ).forEach((ctrl) => {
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
    });
    if (prevFocus) {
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

  /**
   * Full P2.1-B "工作树与交付" tab renderer.
   */
  function renderWorktreesTab(
    summary: Record<string, any>,
    workerDown: boolean,
    deps: Record<string, (...args: any[]) => any>,
  ): void {
    const el = document.getElementById('ptab-worktrees')!;
    const prevFocus = captureActiveFocus(el);
    const ws = summary.workspace;
    const wsId = ws.workspaceId as string;

    if (ws.revoked && !ws.retainSanitized) {
      el.innerHTML = `<div class="panel"><h2>该项目已完全撤权</h2><p class="muted">所有工作树配置、关联、交付摘要与快照均已清除并擦除。</p></div>`;
      return;
    }

    const latestSnap =
      wtSnapshotsCache.length > 0
        ? wtSnapshotsCache[wtSnapshotsCache.length - 1]
        : summary.latestWorktreeSnapshot;
    const ov = (latestSnap?.overview ?? null) as Record<string, any> | null;
    const cfg = (wtConfigCache ?? {}) as Record<string, any>;

    const authWorktrees: any[] = ov ? (ov.worktrees as any[]).filter((w) => w.authorizationState !== 'registry_only') : [];
    const secondaryWorktrees: any[] = ov ? (ov.worktrees as any[]).filter((w) => w.authorizationState === 'registry_only') : [];
    const primaryAuthTrees = authWorktrees.filter((w) => w.authorizationState === 'authorized');

    const wtSelectOpts = authWorktrees
      .map((w) => `<option value="${esc(w.worktreeKey)}">${esc(w.alias)} (${esc(w.headOid ? w.headOid.slice(0, 7) : 'no-git')})</option>`)
      .join('');

    const renderDeliveryTable = (items: any[], emptyMsg: string): string => {
      if (!items.length) return `<p class="small muted mt-sm">${esc(emptyMsg)}</p>`;
      return `<table class="table">
        <thead>
          <tr>
            <th>来源声明（包型 / 路径 / 预期 SHA-256）</th>
            <th>磁盘匹配（按已授权树分列）</th>
            <th>加载记录</th>
            <th>复核结论与缺项</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((d) => {
              const statusTone =
                d.reviewStatus === 'verified'
                  ? 'green'
                  : d.reviewStatus === 'mismatch'
                    ? 'red'
                    : d.reviewStatus === 'missing_in_authorized_trees'
                      ? 'amber'
                      : 'gray';
              const checksHtml = (d.diskChecks as any[])
                .map((c) => {
                  const ct =
                    c.status === 'matched'
                      ? 'green'
                      : c.status === 'hash_mismatch'
                        ? 'red'
                        : c.status === 'missing_at_path'
                          ? 'amber'
                          : 'gray';
                  return `<div class="small"><span class="pill ${ct}">${esc(c.worktreeAlias)} · ${esc(c.status)}</span>${
                    c.actualSha256 ? ` <span class="mono muted">${esc(c.actualSha256.slice(0, 12))}…</span>` : ''
                  }<div class="muted">${esc(c.reason ?? '')}</div></div>`;
                })
                .join('');
              return `<tr>
                <td>
                  <strong>${esc(d.artifact.label)}</strong>${d.artifact.historicalRetained ? ' <span class="pill gray">历史保留原包</span>' : ''}
                  <div class="mono small">${esc(d.artifact.relativePath)}</div>
                  <div class="small muted">来源：${esc(d.sourceOrigin)} · 预期：${esc(d.artifact.expectedSha256 ? d.artifact.expectedSha256.slice(0, 16) + '…' : '未声明')}</div>
                </td>
                <td>${checksHtml}<div class="small muted mt-sm">${esc(d.coverageNote)}</div></td>
                <td>
                  <span class="pill ${d.loadedRecordStatus === 'verified' ? 'green' : d.loadedRecordStatus === 'mismatch' ? 'red' : d.loadedRecordStatus === 'matched' ? 'amber' : 'gray'}">${esc(d.loadedRecordStatus)}</span>
                  <div class="small muted mt-sm">${esc(d.loadedRecordDetail)}</div>
                </td>
                <td>
                  <span class="pill ${statusTone}">${esc(d.reviewStatus)}</span>
                  ${d.gaps.length ? `<ul class="diff-list small">${d.gaps.map((g: string) => `<li>${esc(g)}</li>`).join('')}</ul>` : '<div class="small muted mt-sm">该项核对充分。</div>'}
                </td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>`;
    };

    const disabled = Boolean(ws.revoked || ws.reauthRequired || workerDown);
    const previewHtml = wtRegistryPreview
      ? `<div class="item-card mt-md">
          <div class="line">
            <strong>同仓 Git 共同管理目录预览（零探测未授权兄弟目录）</strong>
            <span class="mono small muted">实例 ID: ${esc((wtRegistryPreview.repoInstanceId as string | null)?.slice(0, 12) ?? '非 Git')}</span>
          </div>
          <p class="small muted mt-sm">检测到项目工作流：<strong>${esc(WORKFLOW_LABELS[wtRegistryPreview.detectedWorkflowMode as WorkflowMode] ?? wtRegistryPreview.detectedWorkflowMode)}</strong> — ${esc(wtRegistryPreview.detectedWorkflowReason)}</p>
          ${wtRegistryPreview.fallbackManualPickReason ? `<div class="callout mt-sm">${esc(wtRegistryPreview.fallbackManualPickReason)}</div>` : ''}
          ${
            (wtRegistryPreview.entries as any[]).length
              ? `<table class="table">
                  <thead><tr><th>登记工作树与完整路径</th><th>登记分支 / 提交</th><th>状态</th><th>操作</th></tr></thead>
                  <tbody>
                    ${(wtRegistryPreview.entries as any[])
                      .map(
                        (e) => `<tr>
                          <td><strong>${esc(e.suggestedAlias)}</strong><div class="mono small muted">${esc(e.adminId)}</div><div class="mono small muted break-all">${esc(e.registeredPath)}</div></td>
                          <td class="mono small">${esc(e.headBranch ?? (e.detached ? 'DETACHED' : 'unborn'))} @ ${esc(e.headOid ? e.headOid.slice(0, 10) : '—')}</td>
                          <td class="small muted">${esc(e.registryNote)}</td>
                          <td>${
                            e.alreadyAuthorized
                              ? '<span class="pill green">已授权</span>'
                              : `<button type="button" class="btn quiet" data-auth-reg-admin="${esc(e.adminId)}" data-auth-reg-alias="${esc(e.suggestedAlias)}" ${disabled ? 'disabled' : ''}>单独授权此树</button>`
                          }</td>
                        </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>`
              : ''
          }
          <ul class="diff-list small muted mt-sm">${(wtRegistryPreview.privacyBoundaryNotes as string[]).map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
        </div>`
      : '';

    const reverseHtml = reverseLookupCache
      ? `<div class="item-card mt-md">
          <div class="line">
            <strong>文件反查结果：${esc(reverseLookupCache.relativePath)}（${esc(reverseLookupCache.worktreeAlias)}）</strong>
            <span class="mono small">${esc(reverseLookupCache.actualSha256 ? 'SHA-256: ' + String(reverseLookupCache.actualSha256).slice(0, 16) + '…' : String(reverseLookupCache.reason ?? '不可读'))}</span>
          </div>
          ${
            (reverseLookupCache.matches as any[]).length
              ? `<table class="table">
                  <thead><tr><th>命中来源 / 候选</th><th>包型与角色</th><th>历史运行</th><th>决定与远端回执</th></tr></thead>
                  <tbody>${(reverseLookupCache.matches as any[])
                    .map(
                      (m) => `<tr>
                        <td><strong>${esc(m.candidateLabel)}</strong><div class="mono small muted">${esc(m.source)}</div></td>
                        <td><span class="pill blue">${esc(m.packageType)}</span> <span class="small muted">${esc(m.role)}${m.pathMatches ? '' : '（路径不同但内容一致）'}</span></td>
                        <td class="small">${esc(m.runsSummary)}</td>
                        <td class="small">${esc(m.decisionSummary)}<div class="muted">${esc(m.receiptSummary)}</div></td>
                      </tr>`,
                    )
                    .join('')}</tbody>
                </table>`
              : `<p class="small muted mt-sm">${esc(reverseLookupCache.unmatchedNote ?? '未命中已授权清单。')}</p>`
          }
          ${
            (reverseLookupCache.samePathHashCollisions as any[]).length
              ? `<div class="callout danger mt-sm">同名异文冲突：${(reverseLookupCache.samePathHashCollisions as any[])
                  .map((c) => `${esc(c.candidateLabel)} 预期 ${esc(String(c.expectedSha256 ?? '').slice(0, 12))} ≠ 实测 ${esc(String(c.actualSha256 ?? '').slice(0, 12))}`)
                  .join('；')}</div>`
              : ''
          }
        </div>`
      : '';

    const latestCodeCandidate = (task: any) => {
      const candidate = ov?.candidates.find((c: any) => c.taskId === task.taskId && c.roundLabel === task.roundLabel);
      return candidate
        ? `<div class="small mt-sm">本轮最新候选　${esc(candidate.candidateLabel)} · ${esc(candidate.revisionLabel)}
             <div class="mono">${esc(candidate.frozenCodeCommit ?? '未记录提交')}</div></div>`
        : '';
    };
    const freezeTasks = (ov?.tasks ?? []).filter((task: any) => !task.archived && task.status !== 'discussion_only');

    el.innerHTML = `
      ${
        ov
          ? `<div class="panel summary">
              <div class="line">
                <span class="eyebrow">P2.1-B · 工作树、研发任务与交付版本 · 快照 #${latestSnap.id} (${esc(fmtTime(ov.sampledAt))})</span>
                <div class="badge-row">
                  <span class="pill blue">${esc(WORKFLOW_LABELS[ov.workflowMode as WorkflowMode] ?? ov.workflowMode)}</span>
                  <button type="button" id="btnReconcileWt" class="btn ghost-dark" ${disabled ? 'disabled' : ''}>立即重查工作树与交付</button>
                </div>
              </div>
              <h2>${esc(ov.primarySummary.recommendedVerifyPackage.label)}</h2>
              <p>${esc(ov.primarySummary.recommendedVerifyPackage.basis)}</p>
              <div class="wt-quick-grid mt-md">
                <div class="wt-dark-box">
                  <div class="small">1. 查看位置 & 正式写入位置</div>
                  <strong>${esc(ov.primarySummary.viewingLocationLabel)}</strong>
                  <div class="small">写入：${esc(ov.primarySummary.formalWriterLabel)}</div>
                  <div class="small">${esc(ov.primarySummary.uncommittedSummary)}</div>
                </div>
                <div class="wt-dark-box">
                  <div class="small">2. 交付与分支进展（交付时 vs 现在）</div>
                  <strong>${esc(ov.primarySummary.latestDeliverySummary)}</strong>
                  <div class="small">相对主线 (${esc(ov.mainlineRef)})：${esc(ov.primarySummary.relativeToMainlineSummary)}</div>
                  <div class="small">建议复验代码：${esc(ov.primarySummary.recommendedVerifyCodeOid ?? '未指定')}</div>
                </div>
              </div>
            </div>

            ${ov.primarySummary.formalWriterConflict ? `<div class="callout danger"><strong>写入者冲突：</strong>${esc(ov.primarySummary.formalWriterConflict)}</div>` : ''}

            <div class="panel">
              <h3>六维交付依据（严格分列，不自动代签或推荐清理）</h3>
              <div class="identity-grid">
                <div class="identity-card"><div class="line"><span class="id-label">版本比较</span>${epiPill(ov.statusAxes.versionComparison.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.versionComparison.status)}</div><div class="id-note">${esc(ov.statusAxes.versionComparison.detail)}</div></div>
                <div class="identity-card"><div class="line"><span class="id-label">负责人决定</span>${epiPill(ov.statusAxes.ownerDecision.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.ownerDecision.status)}</div><div class="id-note">${esc(ov.statusAxes.ownerDecision.detail)}</div></div>
                <div class="identity-card"><div class="line"><span class="id-label">本地主线包含</span>${epiPill(ov.statusAxes.mainlineInclusion.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.mainlineInclusion.status)}</div><div class="id-note">${esc(ov.statusAxes.mainlineInclusion.detail)}</div></div>
                <div class="identity-card"><div class="line"><span class="id-label">远端核实回执</span>${epiPill(ov.statusAxes.remoteVerification.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.remoteVerification.status)}</div><div class="id-note">${esc(ov.statusAxes.remoteVerification.detail)}</div></div>
                <div class="identity-card"><div class="line"><span class="id-label">发布状态</span>${epiPill(ov.statusAxes.releaseStatus.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.releaseStatus.status)}</div><div class="id-note">${esc(ov.statusAxes.releaseStatus.detail)}</div></div>
                <div class="identity-card"><div class="line"><span class="id-label">原件可恢复依据</span>${epiPill(ov.statusAxes.recoverableBackup.epistemic)}</div><div class="id-val">${esc(ov.statusAxes.recoverableBackup.status)}</div><div class="id-note">${esc(ov.statusAxes.recoverableBackup.detail)}</div></div>
              </div>
              ${
                ov.gaps.length
                  ? `<h3 class="mt-md">最小缺口与待确认事项（${ov.gaps.length}）</h3>
                    ${(ov.gaps as any[])
                      .map(
                        (g) => `<div class="item-card ${g.severity === 'blocker' ? 'blocker' : g.severity === 'warn' ? 'warn' : ''}">
                          <div class="line"><strong>${esc(g.title)}</strong>${epiPill(g.epistemic)}</div>
                          <p class="small mt-sm">${esc(g.reason)}</p>
                          <div class="small muted mt-sm">最小动作：${esc(g.minimalAction)}</div>
                        </div>`,
                      )
                      .join('')}`
                  : ''
              }
            </div>`
          : `<div class="panel"><h2>工作树与交付</h2><p class="muted">点击下方按钮预览登记或核对工作树与交付清单。</p></div>`
      }

      <div class="panel">
        <div class="line">
          <h2>一、工作树权限预览、多位置授权与主线对照</h2>
          <div class="btn-row no-mt">
            <button type="button" id="btnPreviewWtReg" class="btn quiet" ${disabled ? 'disabled' : ''}>预览同仓登记（零探测兄弟目录）</button>
            <button type="button" id="btnPickSiblingWt" class="btn quiet" ${disabled ? 'disabled' : ''}>手动选择目录添加…</button>
          </div>
        </div>

        <form id="wtConfigForm" class="mt-md">
          <div class="perm-grid">
            <label class="perm-box"><input id="cfgAllowReg" type="checkbox" ${cfg.allowWorktreeRegistry ? 'checked' : ''}> 允许读取同仓工作树登记（只读共同 Git 管理目录，不探测未授权目录）</label>
            <label class="perm-box"><input id="cfgAllowHist" type="checkbox" ${cfg.allowWorktreeHistory ? 'checked' : ''}> 允许有限提交历史（上限 ${esc(cfg.historyLimit ?? 80)} 条）</label>
            <label class="perm-box"><input id="cfgAllowDeliv" type="checkbox" ${cfg.allowDeliveryFiles ? 'checked' : ''}> 允许核对指定交付文件与清单 SHA-256</label>
            <div class="perm-box">
              <label for="cfgMainline">主线参照：</label>
              <input id="cfgMainline" type="text" value="${esc(cfg.mainlineRef ?? 'main')}" maxlength="120">
            </div>
          </div>
          <div class="form-grid mt-sm">
            <div class="field">
              <label for="cfgWorkflow">项目工作流模式（来自项目约定或显式选择）</label>
              <select id="cfgWorkflow">
                <option value="unspecified" ${(cfg.workflowMode ?? 'unspecified') === 'unspecified' ? 'selected' : ''}>未指定（按已批准文档约定自动识别）</option>
                <option value="short_task_branch" ${cfg.workflowMode === 'short_task_branch' ? 'selected' : ''}>短期任务分支（如 TraceDesk AGENTS.md）</option>
                <option value="main_single_writer" ${cfg.workflowMode === 'main_single_writer' ? 'selected' : ''}>主仓 main 直接单写（如 Genesis）</option>
                <option value="direct_doc_edit" ${cfg.workflowMode === 'direct_doc_edit' ? 'selected' : ''}>独立说明直改</option>
                <option value="special_agreement" ${cfg.workflowMode === 'special_agreement' ? 'selected' : ''}>专项另约</option>
              </select>
            </div>
            <div class="field">
              <label for="cfgManifests">指定交付清单相对路径（逗号分隔，如 docs/delivery-manifest.json）</label>
              <input id="cfgManifests" type="text" value="${esc((cfg.deliveryManifestPaths ?? []).join(', '))}">
            </div>
          </div>
          <div class="btn-row">
            <button type="submit" class="btn primary" ${disabled ? 'disabled' : ''}>保存工作树权限与清单并重查</button>
          </div>
        </form>

        ${previewHtml}

        <h3 class="mt-lg">已授权工作树（${authWorktrees.length}）</h3>
        ${
          authWorktrees.length
            ? `<table class="table">
                <thead><tr><th>位置别名 / 角色</th><th>分支与完整提交</th><th>工作副本（暂存 / 未暂存 / 未跟踪 / 冲突）</th><th>相对主线</th><th>操作</th></tr></thead>
                <tbody>
                  ${authWorktrees
                    .map(
                      (w) => `<tr>
                        <td><strong>${esc(w.alias)}</strong> <span class="pill ${w.authorizationState === 'authorized' ? 'green' : 'red'}">${esc(w.authorizationState)}</span><div class="small muted">${w.sameRepoInstance ? '同仓库实例' : '独立实例/非Git'} · ${esc(fmtTime(w.sampledAt))}</div></td>
                        <td class="mono small">${esc(w.branch ?? (w.detached ? 'DETACHED' : 'non-git'))}<br>${esc(w.headOid ?? '—')}</td>
                        <td class="small">${
                          w.workingCopy.known
                            ? `${w.workingCopy.clean ? '<span class="pill green">干净</span>' : '<span class="pill amber">含未提交改动</span>'} 暂存 ${w.workingCopy.stagedCount} / 未暂存 ${w.workingCopy.unstagedCount} / 未跟踪 ${w.workingCopy.untrackedCount} / 冲突 ${w.workingCopy.conflictedCount}`
                            : `<span class="pill gray">未知</span> ${esc(w.workingCopy.note)}`
                        }</td>
                        <td class="small">${esc(w.vsMainline?.directionSummary ?? '—')}<div class="muted">${esc(w.vsMainline?.note ?? '')}</div></td>
                        <td>${
                          w.worktreeKey === 'primary'
                            ? '<span class="small muted">主位置</span>'
                            : w.authorizationState === 'reauth_required'
                              ? `<button type="button" class="btn primary" data-reauth-wt="${esc(w.worktreeKey)}" ${disabled ? 'disabled' : ''}>重新授权…</button>`
                              : `<button type="button" class="btn danger" data-revoke-wt="${esc(w.worktreeKey)}" ${disabled ? 'disabled' : ''}>撤权此树</button>`
                        }</td>
                      </tr>`,
                    )
                    .join('')}
                </tbody>
              </table>`
            : '<p class="small muted mt-sm">尚未核对已授权工作树。</p>'
        }

        ${
          secondaryWorktrees.length || (ov?.uncheckedOutBranches?.length ?? 0) > 0
            ? `<details class="evidence-details mt-md">
                <summary>其余位置与未检出分支（默认折叠：${secondaryWorktrees.length} 棵仅登记未授权树 · ${ov?.uncheckedOutBranches?.length ?? 0} 个未检出本地分支）</summary>
                ${
                  secondaryWorktrees.length
                    ? `<table class="table"><thead><tr><th>仅登记树（未探测磁盘）</th><th>登记分支 / 提交</th><th>相对主线</th></tr></thead><tbody>${secondaryWorktrees
                        .map(
                          (w) => `<tr><td>${esc(w.alias)}</td><td class="mono small">${esc(w.branch ?? 'detached')} @ ${esc(w.headOid ?? '—')}</td><td class="small">${esc(w.vsMainline?.directionSummary ?? '—')}</td></tr>`,
                        )
                        .join('')}</tbody></table>`
                    : ''
                }
                ${
                  (ov?.uncheckedOutBranches?.length ?? 0) > 0
                    ? `<p class="small muted mt-sm">未检出分支：${(ov!.uncheckedOutBranches as any[]).map((b) => `${esc(b.branch)}@${esc(b.oid?.slice(0, 7) ?? '?')}`).join('，')}</p>`
                    : ''
                }
              </details>`
            : ''
        }

        ${
          ov?.cluesOnly?.length
            ? `<details class="evidence-details mt-sm"><summary>仅作线索（不作为正式写入权或独立性依据，${ov.cluesOnly.length} 条）</summary>${(ov.cluesOnly as any[]).map((c) => `<div class="citation-row"><strong>${esc(c.text)}</strong> — <span class="muted">${esc(c.note)}</span></div>`).join('')}</details>`
            : ''
        }
      </div>

      <div class="panel">
        <h2>二、研发任务、换手、关联操作与脱敏定位信息</h2>
        <div class="cols mt-sm">
          <div>
            <h3>当前任务（${ov?.tasks?.length ?? 0}）</h3>
            ${
              ov?.tasks?.length
                ? (ov.tasks as any[])
                    .map(
                      (t) => `<div class="item-card">
                        <div class="line"><strong>${esc(t.projectTaskKey)} · ${esc(t.title)}</strong><span class="pill blue">${esc(t.status)} · ${esc(t.roundLabel)}</span></div>
                        <p class="small mt-sm">${esc(t.deliveryGoal)}</p>
                        ${latestCodeCandidate(t)}
                        <div class="small muted mt-sm">正式写入：${esc(t.formalWriterWorktreeKey ?? '未指定')}${t.formalWriterTool ? ` (${esc(t.formalWriterTool)})` : ''}${t.formalWriterStopped ? ' · 已停写' : ''}</div>
                        <div class="btn-row">
                          <button type="button" class="btn quiet" data-stop-writer="${esc(t.taskId)}" ${disabled || t.formalWriterStopped ? 'disabled' : ''}>停写当前写入者</button>
                        </div>
                      </div>`,
                    )
                    .join('')
                : '<p class="small muted mt-sm">尚未新建本地研发任务（不强迫为已归档或现场操作阶段虚构开发任务）。</p>'
            }
            <form id="newTaskForm" class="form-grid mt-md">
              <div class="field"><label>项目任务号</label><input id="ntKey" type="text" placeholder="如 P2.1-B" required maxlength="80"></div>
              <div class="field"><label>轮次</label><input id="ntRound" type="text" value="round-1" maxlength="64"></div>
              <div class="field full"><label>独立交付目标</label><input id="ntGoal" type="text" placeholder="描述本轮独立可验收目标" required maxlength="400"></div>
              <div class="field"><label>正式写入位置</label><select id="ntWriter"><option value="">（暂不指定）</option>${wtSelectOpts}</select></div>
              <div class="field"><label>工具线索（可选）</label><input id="ntTool" type="text" placeholder="如 Codex / Antigravity" maxlength="80"></div>
              <div class="field full"><button type="submit" class="btn quiet" ${disabled ? 'disabled' : ''}>新建本地任务</button></div>
            </form>
          </div>

          <div>
            <h3>关联操作</h3>
            <form id="bindingForm" class="form-grid mt-sm">
              <div class="field">
                <label>关联动作</label>
                <select id="bdAction">
                  ${Object.entries(ACTION_LABELS)
                    .map(([k, v]) => `<option value="${k}">${esc(v)}</option>`)
                    .join('')}
                </select>
              </div>
              <div class="field"><label>工作树位置</label><select id="bdTree"><option value="">（无）</option>${wtSelectOpts}</select></div>
              <div class="field"><label>提交号（可选）</label><input id="bdCommit" type="text" placeholder="完整 40 位或短提交号" maxlength="40"></div>
              <div class="field"><label>关联任务（可选）</label><select id="bdTask"><option value="">（无）</option>${(ov?.tasks ?? []).map((t: any) => `<option value="${esc(t.taskId)}">${esc(t.projectTaskKey)} · ${esc(t.title)}</option>`).join('')}</select></div>
              <div class="field full"><label>说明备注</label><input id="bdNote" type="text" placeholder="记录关联理由或纠正说明" maxlength="400"></div>
              <div class="field full"><button type="submit" class="btn quiet" ${disabled ? 'disabled' : ''}>保存关联记录</button></div>
            </form>

            ${
              ov?.bindings?.filter((b: any) => b.active).length
                ? `<div class="mt-md">${(ov.bindings as any[])
                    .filter((b) => b.active)
                    .slice(0, 6)
                    .map(
                      (b) => `<div class="citation-row line">
                        <span class="small"><strong>${esc(ACTION_LABELS[b.action as TaskBindingAction] ?? b.action)}</strong> ${b.worktreeKey ? `· ${esc(b.worktreeKey)}` : ''} ${b.commitOid ? `· ${esc(b.commitOid.slice(0, 10))}` : ''} ${b.note ? `· ${esc(b.note)}` : ''}</span>
                        <button type="button" class="link-btn" data-undo-bind="${b.id}" ${disabled ? 'disabled' : ''}>撤销</button>
                      </div>`,
                    )
                    .join('')}</div>`
                : ''
            }

            <h3 class="mt-lg">冻结代码候选</h3>
            <p class="small muted">仅记录本地任务本轮的提交，不含未提交改动。冻结后优先使用该候选，不从其他清单沿用交付包、运行或负责人裁决。</p>
            ${freezeTasks.length ? `
              <form id="freezeCandidateForm" class="form-grid mt-sm">
                <div class="field full"><label for="fcTask">任务与轮次</label>
                  <select id="fcTask" required><option value="">请选择本地任务</option>${freezeTasks.map((t: any) =>
                    `<option value="${esc(t.taskId)}">${esc(t.projectTaskKey)} · ${esc(t.title)} · ${esc(t.roundLabel)}</option>`).join('')}</select>
                </div>
                <div class="field"><label for="fcLabel">候选名称</label><input id="fcLabel" required maxlength="120" placeholder="候选 #1"></div>
                <div class="field"><label for="fcRevision">修订</label><input id="fcRevision" required maxlength="64" placeholder="rev 1"></div>
                <div class="field full"><label for="fcCommit">代码提交号（完整 40 位）</label>
                  <input id="fcCommit" required pattern="[0-9a-fA-F]{40}" spellcheck="false" placeholder="粘贴完整 Git 提交号">
                </div>
                <div class="field full"><button type="submit" class="btn primary" ${disabled ? 'disabled' : ''}>冻结代码候选</button></div>
              </form>` : '<p class="small muted mt-sm">请先新建或选择可交付的本地任务。</p>'}

            <h3 class="mt-lg">可预览的脱敏定位信息（默认无私人路径、无正文、不代发）</h3>
            <pre class="code-box" id="handoffLocatorBox">${esc(ov?.handoffLocator?.previewText ?? '尚无定位摘要')}</pre>
          </div>
        </div>
      </div>

      <div class="panel">
        <h2>三、交付核对（正式包与测试包分列）、文件反查与远端回执</h2>
        <h3>测试包（test_build · ${ov?.deliveryByPackageType?.testBuild?.length ?? 0} 项）</h3>
        ${renderDeliveryTable(ov?.deliveryByPackageType?.testBuild ?? [], '当前清单未声明测试包条目。')}

        <h3 class="mt-lg">正式包（release · ${ov?.deliveryByPackageType?.release?.length ?? 0} 项）</h3>
        ${renderDeliveryTable(ov?.deliveryByPackageType?.release ?? [], '当前清单未声明正式包条目。')}

        ${
          (ov?.deliveryByPackageType?.other?.length ?? 0) > 0
            ? `<h3 class="mt-lg">其他交付文件（${ov!.deliveryByPackageType.other.length} 项）</h3>${renderDeliveryTable(ov!.deliveryByPackageType.other, '')}`
            : ''
        }

        <div class="cols mt-lg">
          <div>
            <h3>按完整 SHA-256 反查已授权清单</h3>
            <form id="reverseLookupForm" class="form-grid mt-sm">
              <div class="field"><label>已授权工作树</label><select id="rlTree">${primaryAuthTrees.map((w) => `<option value="${esc(w.worktreeKey)}">${esc(w.alias)}</option>`).join('')}</select></div>
              <div class="field"><label>文件相对路径</label><input id="rlPath" type="text" placeholder="如 client/out/.../app.asar" maxlength="260"></div>
              <div class="field full btn-row no-mt">
                <button type="submit" class="btn quiet" ${disabled ? 'disabled' : ''}>按路径计算并反查</button>
                <button type="button" id="btnPickReverseFile" class="btn quiet" ${disabled ? 'disabled' : ''}>选择文件反查…</button>
              </div>
            </form>
            ${reverseHtml}
          </div>

          <div>
            <h3>远端核实回执（离线录入，不联网）</h3>
            <form id="receiptForm" class="form-grid mt-sm">
              <div class="field"><label>来源说明</label><input id="rcSource" type="text" value="git ls-remote origin" maxlength="120"></div>
              <div class="field"><label>目标引用</label><input id="rcRef" type="text" value="refs/heads/main" maxlength="120"></div>
              <div class="field full"><label>完整 40 位提交号</label><input id="rcOid" type="text" placeholder="40 位十六进制提交号" maxlength="40" required></div>
              <div class="field full"><button type="submit" class="btn quiet" ${disabled ? 'disabled' : ''}>记录离线远端核实回执</button></div>
            </form>
            ${
              Array.isArray(cfg.remoteReceipts) && cfg.remoteReceipts.length
                ? `<div class="mt-sm">${(cfg.remoteReceipts as any[])
                    .map(
                      (rc) => `<div class="citation-row line">
                        <span class="small mono">${esc(rc.remoteName ?? 'origin')} ${esc(rc.targetRef)} @ ${esc(String(rc.fullOid ?? '').slice(0, 10))} (${esc(rc.source ?? 'manual')})</span>
                        <button type="button" class="link-btn" data-del-receipt="${esc(rc.id)}" ${disabled ? 'disabled' : ''}>删除</button>
                      </div>`,
                    )
                    .join('')}</div>`
                : ''
            }
            <div class="mt-md small muted">
              运行统计：唯一运行 ${ov?.runsSummary?.uniqueRunCount ?? 0} · 转交出处 ${ov?.runsSummary?.totalForwardCount ?? 0} · 同身份异文冲突 ${ov?.runsSummary?.conflictCount ?? 0} · 缺标识 ${ov?.runsSummary?.missingIdentityCount ?? 0} · 未许可跨树 ${ov?.runsSummary?.unpermittedCrossTreeCount ?? 0}
            </div>
          </div>
        </div>
      </div>
    `;

    // Bind events cleanly
    el.querySelector('#btnReconcileWt')?.addEventListener('click', () => void deps.reconcileWorktrees(wsId));
    el.querySelector('#btnPreviewWtReg')?.addEventListener('click', () => void deps.previewRegistry(wsId));
    el.querySelector('#btnPickSiblingWt')?.addEventListener('click', () => void deps.pickSibling(wsId));

    el.querySelectorAll<HTMLButtonElement>('[data-auth-reg-admin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void deps.authorizeRegistryEntry(wsId, btn.dataset.authRegAdmin!, btn.dataset.authRegAlias || '');
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-revoke-wt]').forEach((btn) => {
      btn.addEventListener('click', () => void deps.revokeSibling(wsId, btn.dataset.revokeWt!));
    });
    el.querySelectorAll<HTMLButtonElement>('[data-reauth-wt]').forEach((btn) => {
      btn.addEventListener('click', () => void deps.reauthSibling(wsId, btn.dataset.reauthWt!));
    });
    el.querySelectorAll<HTMLButtonElement>('[data-stop-writer]').forEach((btn) => {
      btn.addEventListener('click', () => void deps.stopWriter(wsId, btn.dataset.stopWriter!));
    });
    el.querySelectorAll<HTMLButtonElement>('[data-undo-bind]').forEach((btn) => {
      btn.addEventListener('click', () => void deps.undoBinding(wsId, Number(btn.dataset.undoBind!)));
    });
    el.querySelectorAll<HTMLButtonElement>('[data-del-receipt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = btn.dataset.delReceipt;
        const prevReceipts = Array.isArray(cfg.remoteReceipts) ? cfg.remoteReceipts : [];
        void deps.saveConfig({
          workspaceId: wsId,
          remoteReceipts: prevReceipts.filter((r: any) => r.id !== rid),
        });
      });
    });

    el.querySelector('#wtConfigForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const manifestsRaw = (el.querySelector('#cfgManifests') as HTMLInputElement).value;
      const manifests = manifestsRaw
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      clearFormDrafts(wsId, ['cfgAllowReg', 'cfgAllowHist', 'cfgAllowDeliv', 'cfgMainline', 'cfgWorkflow', 'cfgManifests']);
      void deps.saveConfig({
        workspaceId: wsId,
        allowWorktreeRegistry: (el.querySelector('#cfgAllowReg') as HTMLInputElement).checked,
        allowWorktreeHistory: (el.querySelector('#cfgAllowHist') as HTMLInputElement).checked,
        allowDeliveryFiles: (el.querySelector('#cfgAllowDeliv') as HTMLInputElement).checked,
        mainlineRef: (el.querySelector('#cfgMainline') as HTMLInputElement).value.trim() || 'main',
        workflowMode: (el.querySelector('#cfgWorkflow') as HTMLSelectElement).value as WorkflowMode,
        deliveryManifestPaths: manifests,
      });
    });

    el.querySelector('#newTaskForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const projectTaskKey = (el.querySelector('#ntKey') as HTMLInputElement).value.trim();
      const roundLabel = (el.querySelector('#ntRound') as HTMLInputElement).value.trim() || 'round-1';
      const deliveryGoal = (el.querySelector('#ntGoal') as HTMLInputElement).value.trim();
      const formalWriterWorktreeKey = (el.querySelector('#ntWriter') as HTMLSelectElement).value || null;
      const formalWriterTool = (el.querySelector('#ntTool') as HTMLInputElement).value.trim() || null;
      if (!projectTaskKey || !deliveryGoal) return;
      clearFormDrafts(wsId, ['ntKey', 'ntRound', 'ntGoal', 'ntWriter', 'ntTool']);
      void deps.createTask({
        workspaceId: wsId,
        projectTaskKey,
        title: projectTaskKey,
        deliveryGoal,
        roundLabel,
        formalWriterWorktreeKey,
        formalWriterTool,
      });
    });

    el.querySelector('#bindingForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      clearFormDrafts(wsId, ['bdAction', 'bdTree', 'bdCommit', 'bdTask', 'bdNote']);
      void deps.saveBinding({
        workspaceId: wsId,
        action: (el.querySelector('#bdAction') as HTMLSelectElement).value as TaskBindingAction,
        worktreeKey: (el.querySelector('#bdTree') as HTMLSelectElement).value || null,
        commitOid: (el.querySelector('#bdCommit') as HTMLInputElement).value.trim() || null,
        taskId: (el.querySelector('#bdTask') as HTMLSelectElement).value || null,
        note: (el.querySelector('#bdNote') as HTMLInputElement).value.trim(),
      });
    });

    el.querySelector('#freezeCandidateForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const taskId = (el.querySelector('#fcTask') as HTMLSelectElement).value;
      const task = freezeTasks.find((t: any) => t.taskId === taskId);
      const candidateLabel = (el.querySelector('#fcLabel') as HTMLInputElement).value.trim();
      const revisionLabel = (el.querySelector('#fcRevision') as HTMLInputElement).value.trim();
      const frozenCodeCommit = (el.querySelector('#fcCommit') as HTMLInputElement).value.trim();
      if (disabled || !task || !candidateLabel || !revisionLabel || !/^[0-9a-f]{40}$/i.test(frozenCodeCommit)) {
        if (!/^[0-9a-f]{40}$/i.test(frozenCodeCommit)) {
          deps.onValidationError?.('冻结代码候选的提交号必须为完整 40 位十六进制 SHA-1。');
        }
        return;
      }
      clearFormDrafts(wsId, ['fcTask', 'fcLabel', 'fcRevision', 'fcCommit']);
      void deps.freezeCandidate({
        workspaceId: wsId, taskId, roundLabel: task.roundLabel, candidateLabel, revisionLabel,
        frozenCodeCommit, workingCopyScope: '仅冻结提交，未包含工作区改动',
      });
    });

    el.querySelector('#reverseLookupForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const worktreeKey = (el.querySelector('#rlTree') as HTMLSelectElement).value;
      const relativePath = (el.querySelector('#rlPath') as HTMLInputElement).value.trim();
      if (!worktreeKey || !relativePath) return;
      clearFormDrafts(wsId, ['rlTree', 'rlPath']);
      void deps.reverseLookup(wsId, worktreeKey, relativePath);
    });

    el.querySelector('#btnPickReverseFile')?.addEventListener('click', () => {
      const worktreeKey = (el.querySelector('#rlTree') as HTMLSelectElement)?.value;
      if (!worktreeKey) return;
      void deps.pickReverseLookup(wsId, worktreeKey);
    });

    el.querySelector('#receiptForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const source = (el.querySelector('#rcSource') as HTMLInputElement).value.trim() || 'manual';
      const targetRef = (el.querySelector('#rcRef') as HTMLInputElement).value.trim() || 'refs/heads/main';
      const fullOid = (el.querySelector('#rcOid') as HTMLInputElement).value.trim();
      if (!/^[0-9a-f]{40}$/i.test(fullOid)) {
        deps.onValidationError?.('远端核实回执的提交号必须为完整 40 位十六进制 SHA-1，已拒绝保存。');
        return;
      }
      const prevReceipts = Array.isArray(cfg.remoteReceipts) ? cfg.remoteReceipts : [];
      if (prevReceipts.length >= 32) {
        deps.onValidationError?.('远端核实回执已达 32 条上限，请先删除旧回执后再添加。');
        return;
      }
      clearFormDrafts(wsId, ['rcSource', 'rcRef', 'rcOid']);
      void deps.saveConfig({
        workspaceId: wsId,
        remoteReceipts: [
          ...prevReceipts,
          {
            id: `rcpt-${Date.now()}`,
            source,
            remoteName: 'origin',
            targetRef,
            fullOid: fullOid.toLowerCase(),
            verifiedAt: new Date().toISOString(),
            note: '用户手动录入离线远端核实回执',
          },
        ],
      });
    });

    bindAndRestoreDrafts(el, wsId, prevFocus);
  }

  (window as unknown as Record<string, unknown>).__tdWorktreeView = {
    reset: () => {
      wtConfigCache = null;
      wtSnapshotsCache = [];
      wtRegistryPreview = null;
      reverseLookupCache = null;
      commitCompareCache = null;
      dirtyDraftsByWs.clear();
    },
    setData: (cfg: Record<string, unknown> | null, snaps: Record<string, unknown>[]) => {
      if (wtConfigCache?.workspaceId !== cfg?.workspaceId || wtConfigCache?.updatedAt !== cfg?.updatedAt ||
          wtSnapshotsCache.at(-1)?.id !== snaps.at(-1)?.id) reverseLookupCache = null;
      wtConfigCache = cfg;
      wtSnapshotsCache = snaps;
    },
    setRegistryPreview: (p: Record<string, unknown> | null) => {
      wtRegistryPreview = p;
    },
    setReverseLookup: (r: Record<string, unknown> | null) => {
      reverseLookupCache = r;
    },
    setCommitCompare: (c: Record<string, unknown> | null) => {
      commitCompareCache = c;
    },
    getCommitCompare: () => commitCompareCache,
    renderOverviewWorktreeStrip,
    renderWorktreesTab,
  };
})();
