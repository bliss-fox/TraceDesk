// All fields shown below are local, built-in examples. Routes select fixed IDs only.
const main = document.getElementById('main');
const snapshots = [1, 2, 3].map(buildReport);
const note = ['缺少执行器观察', '补入 r4', '收到迟到反证 r5'];
const level = { unverified: 'amber', supported: 'green', conflict: 'red' };
const label = { reduced: '缩减反例', 'closed-loop': '原始闭环', control: '正常对照' };
const active = on => on ? 'aria-current="page"' : '';
const state = r => `<span class="pill ${level[r.loop.status]}">${r.status}</span>`;
const next = r => `<div class="next"><div><h3>下一步</h3><p>${r.action}</p></div>
  <button id="save" class="quiet">导出摘要 ↓</button></div>`;
const idLine = r => `<div class="eyebrow">GENESIS　×　REPLAYDELTA　 /　${r.name}</div>`;
const change = `<div class="diff"><div><span>原匹配键</span><code>loop, scan, command</code></div>
  <div><span>拟议变更</span><code>loop, scan, command<mark>, effective_step</mark></code></div></div>`;

function stale(r) {
  return r.number < snapshots.length
    ? `<a class="stale" href="#desk/3">正在回看 S${r.number}。S3 已收到同条件反证，请先复核最新记录。　查看 S3 →</a>`
    : '';
}

function brief(r) {
  return `<article class="brief">
    <div class="pageHeading"><div>${idLine(r)}<h1>这项改动会漏掉什么？</h1></div>
      <a class="link" href="#desk/${r.number}">进入复核页 ↗</a></div>
    ${stale(r)}
    <section class="panel">
      <div class="line"><h2>方案摘要</h2><span class="muted">Agent 回复示意</span></div>
      <p class="proposal">${r.proposal.title}</p>${change}
      <div class="cause"><b>建议修改方案</b><p>${r.proposal.risk}${r.proposal.recommendation}</p></div>
      <div class="line"><h2>关联判断 · 闭环时序</h2>${state(r)}</div>
      <p>第 16 步发令，按规则应在第 17 步生效。${r.summary}</p>
      <div class="route"><span>匹配键</span> → <span>命令对齐</span> → <span>生效步差异</span></div>
      <a class="primary" href="#desk/${r.number}">查看证据和历史快照　→</a>
    </section>
    ${next(r)}
    <p class="footnote">两项判断分开处理。匹配键的设计风险不等于已经找到仿真程序的缺陷。</p>
  </article>`;
}

function history(r) {
  return `<section class="panel history"><h2>复核历史</h2>
    ${snapshots.map((item,i) => `<a ${active(item === r)} href="#desk/${item.number}">
      <b>S${item.number}</b><span>${note[i]}<small>${item.status} · ${item.records.length} 份记录</small></span></a>`).join('')}
    <p>查看旧快照保留当时判断。回到最新快照可核对新增反证。</p></section>`;
}

function evidence(r, selected) {
  return `<section class="panel evidence">
    <div class="line"><h2>Genesis · 执行器观察</h2>${state(r)}</div>
    <p>规则要求第 16 步扫描发令，区间 [16, 17) 仍用旧转矩。比较同一命令实际开始生效的步号。</p>
    <div class="chart">
      <div class="axis"><span>运行 / 场景</span><b>16 <small>发令</small></b><b>17 <small>预期</small></b><span>观察</span></div>
      ${r.records.map(row => {
        const kind = row.step === 17 ? 'green' : row.step === 16 ? 'red' : 'amber';
        const status = row.step === 17 ? '按时' : row.step === 16 ? '提前一步' : '缺记录';
        return `<a class="event ${kind}" ${active(row === selected)} href="#desk/${r.number}/${row.id}">
          <span><b>${row.id}</b> ${label[row.scenario]}</span>
          ${[16,17].map(step => `<span class="cell">${row.step === step ? '<strong>●</strong>' : '·'}</span>`).join('')}
          <span class="reading">${status}</span></a>`;
      }).join('')}
    </div>
    <div class="inspect"><div class="line"><b>${selected.id}　/　${label[selected.scenario]}</b><span>合成原始字段</span></div>
      <code>loop = drive　 scan = 1　 command = A<br>issued_step = 16　 effective_step = ${selected.step ?? '未记录'}</code>
    </div>
    <p class="explain">${selected.step === null ? '只有发令记录，无法用周期末状态推断实际生效步。' :
      selected.step === 16 ? '本例预设 r5 和 r4 的外部输入和命令身份相同。r5 提前一步，违反时序。两份记录的终态一致，冲突原因未定。' :
      selected.scenario === 'closed-loop' ? 'r4 支持这次运行满足时序。单次通过无法排除其他同条件下的失败。' :
      '这份材料只支持对应场景，不能填补原始闭环中的缺项。'}</p>
  </section>`;
}

let explored = 'alignment-key';
function impactPath() {
  return impactOf(explored).map(([title, detail]) =>
    `<div class="step"><b>${title}</b><p>${detail}</p></div>`).join('');
}

function desk(r, selected, missing) {
  return `<div class="pageHeading"><div>${idLine(r)}<h1>控制命令何时生效？</h1></div>
    <a class="link" href="#brief/${r.number}">查看同版交付摘要 ↗</a></div>
    ${stale(r)}
    ${missing ? `<a class="stale" href="#desk/3/${missing}">S${r.number} 中没有 ${missing}。下方为当时的 ${selected.id}。　去 S3 查看 ${missing} →</a>` : ''}
    <div class="workspace">
      <aside>
        ${history(r)}
        <section class="panel scope"><h2>复核范围</h2>
          <p>候选 <b>C2</b> · 规则 <b>delay-v1</b></p>
          <p>仅核对时序。做功、能量与项目放行需另行判断。</p>
          <p class="muted">负责人尚未裁决</p>
        </section>
      </aside>
      <div class="results">
        ${evidence(r,selected)}
        ${next(r)}
      </div>
      <section class="panel impact"><h2>影响路径</h2>
        <label for="explore">试换一处改动</label>
        <select id="explore">${Object.entries(changes).map(([key,[name]]) =>
          `<option value="${key}" ${key === explored ? 'selected' : ''}>${name}</option>`).join('')}</select>
        <div id="path" aria-live="polite">${impactPath()}</div>
        <div class="boundary"><b>结论边界</b><p>切换只推演人工设定的关联，不改变 C2 观察或导出的原提案。终态相同无法证明时序正确。</p></div>
      </section>
    </div>`;
}

function render() {
  const route = (location.hash || '#brief/3').match(/^#(brief|desk)\/([123])(?:\/(r[1-5]))?$/);
  if (!route || (route[1] === 'brief' && route[3])) {
    document.title = 'TraceDesk · 无效定位';
    main.innerHTML = '<p class="stale">找不到指定快照或运行。<a class="link" href="#desk/3">选择示例 S3 →</a></p>';
    for (const name of ['brief', 'desk']) {
      const tab = document.getElementById(name + 'Tab');
      tab.href = '#' + name + '/3';
      tab.setAttribute('aria-current', 'false');
    }
    return;
  }
  const [, view, number, id] = route;
  const r = snapshots[Number(number) - 1];
  const selected = r.records.find(row => row.id === id);
  for (const name of ['brief','desk']) {
    const tab = document.getElementById(name + 'Tab');
    tab.href = '#' + name + '/' + number;
    tab.setAttribute('aria-current', view === name ? 'page' : 'false');
  }
  const focus = document.activeElement?.getAttribute('href');
  main.innerHTML = view === 'desk' ? desk(r, selected || r.events.at(-1), selected ? null : id) : brief(r);
  const explore = document.getElementById('explore');
  if (explore) explore.onchange = () => {
    explored = explore.value;
    document.getElementById('path').innerHTML = impactPath();
  };
  document.title = 'TraceDesk · ' + r.name;
  document.getElementById('save').onclick = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([r.markdown + '\n'], {type:'text/markdown;charset=utf-8'}));
    link.download = 'C2-S' + r.number + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  if (focus === location.hash) {
    const row = [...main.querySelectorAll('.event, .history a')].find(a => a.getAttribute('href') === focus);
    if (row) row.focus({preventScroll:true});
    else window.scrollTo(0,0);
  }
}
window.addEventListener('hashchange',render);
render();
