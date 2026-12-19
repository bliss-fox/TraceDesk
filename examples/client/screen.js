// Read the bundled demonstration only. This page never imports user files.
const via = { start:'启动核对', watch:'文件通知', timer:'定时核对', manual:'主动核对' };
function badge(e) {
  const r = e.last.result;
  if (e.state === 'unknown') return ['amber', '当前状态未知'];
  if (r.missing.length) return ['red','历史争议未解'];
  if (r.historicalConflict) return ['red','同条件冲突'];
  if (r.comparison === 'recompute') return ['amber','需重算比较'];
  if (r.timing === 'unverified') return ['amber','当前产物未验'];
  return ['green','时序有依据'];
}
function render() {
  const id = location.hash.slice(1) || '6';
  const current = checks[Number(id) - 1];
  const timeline = document.getElementById('timeline');
  timeline.innerHTML = checks.map((e,i) =>
    `<a href="#${i+1}" ${e===current ? 'aria-current="step"' : ''}>
    <b class="${badge(e)[0]}">0${i+1}</b><span>${e.title}
    <small>${via[e.via]} · ${e.added ? '快照' : '保留快照'} #${e.last.id}</small></span></a>`).join('');
  const detail = document.getElementById('detail');
  if (!current) { detail.textContent = '未找到这一步，请从工程变化中选择。'; return; }
  const { last, title, state } = current;
  const r = last.result, f = last.frame;
  const [color, status] = badge(current);
  const unknown = state === 'unknown';
  const note = unknown ? '清单不完整，无法确认当前状态。下方仅为最近一次可读记录。' :
    r.missing.length ? 'r4 仍在清单。r5 原件已不在当前清单，先前记录的反证仍有待解释。' :
    r.gaps.includes('r6/event-kind') ? 'r6 标的是预计生效时间。数值同为 17，仍须补采执行器首次使用时间。' :
    r.timing === 'unverified' ? '当前产物的内容摘要已经变化。旧记录只说明上一份产物的行为。' :
    r.historicalConflict ? '预设相同输入。r4 在第 17 步生效，r5 在第 16 步生效。原因待查。' :
    r.comparison === 'recompute' ? '生效步被加入配对条件，提前的命令可能被拆成缺失和新增。单次执行器观察仍有用。' :
    '第 16 步发令，实际在第 17 步生效。仅支持本案例的时序条款。';
  const timing = {supported:'有单次依据', conflict:'两份观察冲突', unverified:'缺当前证据'}[r.timing];
  const compare = {aligned:'可按命令对齐',recompute:'需更换匹配键',unverified:'缺少可比事件'}[r.comparison];
  detail.innerHTML = `<section class="panel summary">
    <div class="line"><span class="eyebrow">CHECK 0${Number(id)}　 /　${via[current.via]}</span><span class="pill ${color}">${status}</span></div>
    <h2>${title}</h2><p>${note}</p></section>
    <div class="cols">
      <section class="panel"><div class="eyebrow">01　GENESIS　 /　${unknown?'历史':''}行为</div>
        <strong>${timing}</strong><p>运行时记录的产物摘要须匹配，且记录器确实看到执行器首次使用命令。</p></section>
      <section class="panel"><div class="eyebrow">02　REPLAYDELTA　 /　${unknown?'历史':''}比较</div>
        <strong>${compare}</strong><p>以同一回路、扫描序号和命令 ID 配对，单独比较实际生效步。</p></section>
    </div>
    <section class="panel proof">
      <div class="line"><h3>${unknown?'上次可读':'当时'}快照 #${last.id} · ${f.runs.length} 条记录</h3>
        <span class="muted">产物 SHA-256　<code>${f.target.slice(0,12)}…</code></span></div>
      ${f.runs.map(row => `<div class="entry"><b>${row.id}</b><span>${row.kind === 'scheduled'?'计划生效':'实际生效'} · 第 ${row.step} 步</span>
        <span class="muted">${row.loaded!==f.target ? '旧产物' : row.kind==='scheduled'?'待补采':row.step===17?'按时':'提前一步'}</span></div>`).join('')}
      ${r.missing.length ? '<div class="entry"><b>r5</b><span>原件不在本次清单</span><a class="link" href="#4">回看反证 ↗</a></div>':''}
      <p>匹配键　<code>${f.key}</code>　·　${r.deltas.length ? '相对预期的步差　' + r.deltas.map(x=>x.id+' / '+x.steps).join('，') : '没有可展示的步差'}</p>
    </section>
    <div class="next"><div><h3>下一步</h3><p>${unknown?'等待完整清单，重新核对后再决定':r.action}</p></div>
    <span class="muted">未签署</span></div>`;
}
window.addEventListener('hashchange',render);
render();
