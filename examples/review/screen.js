// The page only displays built-in examples. No external data or user HTML.
const el = id => document.getElementById(id);
const names = { Q: '排队中取消', R: '运行中取消' };
const colors = { 未验: 'amber', 失败: 'red', 有依据: 'green', 冲突: 'red' };
const badge = (text, color) => `<span class="badge ${color}">${text}</span>`;
let review;

function showSummary() {
  const r = review.R;
  const current = r.current[0];
  const [title, reason] = r.status === '冲突'
    ? ['两次停止确认的结果冲突', 'R-251 超时，R-250 刚好达标。重跑没有消除第一次的失败。']
    : r.status === '有依据'
      ? ['Q 和 R 各有本版依据', (review.copies ? '重复导入的 R-250 只计一次。' : 'R-250 在时限内确认停止，排空后仍显示 A。') + '两项分批记录，整轮尚未裁决。']
      : current?.skipped
        ? ['退出码为 0，R 仍未执行', '汇总保留了跳过标记。需在 G18 上实际触发运行中取消。']
        : current
          ? ['确认耗时达标，终态仍未验', 'R-42 在停止确认后截断。还缺队列处理结束标记和结束后的界面结果。']
          : ['G18 还缺运行中取消的记录', '排队中取消已覆盖。R 的 37 ms 来自 G17，只能作历史对照。'];
  el('summary').className = colors[r.status];
  el('summary').innerHTML = `<div><h2>${title}</h2><p>${reason}</p></div>
    <div class="metric"><b>${r.status === '有依据' ? 2 : 1} / 2</b><span>有一致依据的条款</span></div>`;
}

function events(run) {
  if (run.skipped) return ['R.skipped'];
  if (run.rule === 'Q') return ['B.cancel_requested  phase=queued', 'B.entered_running=false', 'queue.drained', 'ui.visible=A'];
  const lines = ['B.started', 'B.cancel_requested', `B.stop_ack  elapsed=${run.ack}ms`];
  if (run.drained) lines.push('queue.drained', `ui.visible=${run.final}`);
  return lines;
}

function showRun(run) {
  for (const button of el('runs').children) button.setAttribute('aria-pressed', button.value === run.id);
  const historical = run.build !== 'G18';
  const checks = [...run.met.map(x => badge('✓ ' + x, 'green')),
    ...run.failed.map(x => badge('违反 · ' + x, 'red')),
    ...run.missing.map(x => badge('缺 · ' + x, 'amber'))];
  el('evidence').innerHTML = `<div class="bar">
      <h2>${run.id}　<span>${names[run.rule]}</span></h2>
      ${badge(historical ? '历史通过' : run.status, historical ? 'blue' : colors[run.status])}
    </div>
    <p class="meta">构建 ${run.build}　/　退出码 ${run.exit}　/　${historical ? '与当前候选不符' : '当前候选'}</p>
    <div class="log"><div class="filename">${run.id}.log <span>合成观察</span></div>
    <ol>${events(run).map(line => `<li>${line}</li>`).join('')}</ol></div>
    <div class="checks">${checks.join('')}</div>`;
}

function showRule(rule) {
  for (const button of el('rules').children) button.setAttribute('aria-pressed', button.value === rule);
  const runs = review[rule].runs.slice().reverse();
  el('count').textContent = `${rule} · ${runs.length} 条`;
  el('runs').replaceChildren();
  for (const run of runs) {
    const button = document.createElement('button');
    button.value = run.id;
    const result = run.skipped ? '跳过' : run.build !== 'G18' ? '历史通过' : run.status;
    button.innerHTML = `<span><b>${run.id}</b><small>${run.build} · ${run.ack ? run.ack + ' ms' : '退出码 ' + run.exit}</small></span>
      ${badge(result, run.build === 'G18' ? colors[run.status] : 'blue')}`;
    button.onclick = () => showRun(run);
    el('runs').append(button);
  }
  showRun(runs[0]);
}

function showScenario(index) {
  review = exampleReview.scenario(index);
  for (const button of el('choices').children) button.setAttribute('aria-pressed', button.value === String(index));
  showSummary();
  el('rules').replaceChildren();
  for (const item of [review.Q, review.R]) {
    const button = document.createElement('button');
    button.value = item.rule;
    button.innerHTML = `<span><b>${item.rule}</b>　${names[item.rule]}</span>${badge(item.status, colors[item.status])}`;
    button.onclick = () => showRule(item.rule);
    el('rules').append(button);
  }
  showRule('R');
  const clear = !review.request;
  el('action').textContent = clear ? '本轮复核范围' : '交给验收窗口 · R';
  el('request').textContent = review.request || '单项记录已齐。Q 和 R 来自不同批次，未获准合并。按现有规则确认整轮仍需同一批次覆盖 Q 和 R，再交负责人裁决。';
  el('download').hidden = clear;
}

exampleReview.choices.forEach(([name], index) => {
  const button = document.createElement('button');
  button.value = index;
  button.textContent = name;
  button.onclick = () => showScenario(index);
  el('choices').append(button);
});

el('download').onclick = () => {
  const file = new Blob([review.request + '\n'], { type: 'text/markdown;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = 'G-18-R-' + review.name + '.md';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
showScenario(0);
