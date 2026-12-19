// Only the built-in G-18 examples. All other conditions are fixed across runs.
// The short labels stand in for verified identities. There is no file importer.
const exampleReview = (() => {
  const queue = { id: 'Q-18', build: 'G18', rule: 'Q', exit: 0, neverStarted: true, final: 'A' };
  const running = { build: 'G18', rule: 'R', exit: 0, started: true, cancelled: true };
  const partial = { ...running, id: 'R-42', ack: 42 };
  const complete = { ...running, id: 'R-250', ack: 250, drained: true, final: 'A' };
  const old = { ...complete, id: 'R-37', build: 'G17', ack: 37 };
  const failed = { ...complete, id: 'R-251', ack: 251, exit: 1 };
  const skipped = { id: 'R-00', build: 'G18', rule: 'R', exit: 0, skipped: true };

  // Independent variations on the initial handoff, not successive imports.
  const choices = [
    ['初始交接', []],
    ['必测跳过', [skipped]],
    ['日志截断', [partial]],
    ['补齐记录', [complete]],
    ['先败后过', [failed, complete]],
    ['重复导入', [complete, { ...complete }]],
  ];

  function inspect(run) {
    const missing = [];
    const failed = [];
    const met = [];
    function check(name, observed, passed) {
      if (!observed) missing.push(name);
      else (passed ? met : failed).push(name);
    }
    if (run.skipped) {
      missing.push('必测项未执行');
    } else if (run.rule === 'Q') {
      check('B 未进入运行态', typeof run.neverStarted === 'boolean', run.neverStarted);
      check('界面保留 A', run.final != null, run.final === 'A');
    } else {
      // "started" means the start was observed before the cancellation request.
      const triggered = run.started === true && run.cancelled === true;
      check('开始后取消', triggered, triggered);
      check('停止确认 ≤ 250 ms', triggered && Number.isFinite(run.ack) && run.ack >= 0, run.ack <= 250);
      check('队列排空', triggered && run.drained === true, true);
      check('排空后仍为 A', triggered && run.drained === true && run.final != null, run.final === 'A');
    }
    const status = failed.length ? '失败' : missing.length ? '未验' : '有依据';
    return { ...run, met, failed, missing, status };
  }

  function summarize(input, rule) {
    // The fixtures have a single source, one batch per ID and flat fields.
    // Compare the fixture contents before filtering by rule or build.
    const groups = new Map();
    for (const run of input) {
      if (!groups.has(run.id)) groups.set(run.id, new Map());
      const content = JSON.stringify(run, Object.keys(run).sort());
      groups.get(run.id).set(content, run);
    }
    const runs = [];
    const disputed = [];
    for (const versions of groups.values()) {
      const records = [...versions.values()];
      if (!records.some(r => r.rule === rule)) continue;
      if (records.length > 1) disputed.push(...records);
      else runs.push(inspect(records[0]));
    }
    const current = runs.filter(r => r.build === 'G18');
    const failed = current.flatMap(r => r.failed);
    const conflict = current.some(r => r.met.some(name => failed.includes(name)));
    const supported = current.some(r => r.status === '有依据');
    const status = disputed.length ? '身份待核' : conflict ? '冲突'
      : failed.length ? '失败' : supported ? '有依据' : '未验';
    return { rule, runs, disputed, current, status };
  }

  function handoff(r) {
    const scope = '【合成示例】G-18 第 2 轮 · 候选 G18 · cancel-v1 · R 运行中取消';
    const stop = '返回运行标识、实际产物、逐项观察及原件位置。缺记录标未验，停在修改之前。';
    const steps = '在受控队列和时钟下保留 A，确认 B 已开始再取消。记录请求至停止确认的耗时（≤ 250 ms），排空队列后核对仍显示 A。';
    if (r.status === '有依据') return '';
    if (r.status === '冲突') {
      return [scope, '对照 R-251 和 R-250 的时钟、取消请求及确认事件，保留两次原始记录。核对同条件下为何出现 251 ms 与 250 ms 两种结果，再复验 R。', steps, stop].join('\n');
    }
    const reason = r.current[0]?.skipped ? '确认 R 未被过滤或跳过。'
      : r.current.length ? '先查找 R-42 同次运行已登记的尾段。若未采集或摘要不符，保留旧件，另用新编号完整重跑 R。'
      : '请核对实际加载的 G18 产物，只补验 R。';
    return [scope, reason, steps, stop].join('\n');
  }

  function scenario(index) {
    const [name, extra] = choices[index];
    const input = [queue, old, ...extra];
    const q = summarize(input, 'Q');
    const r = summarize(input, 'R');
    const count = q.runs.length + r.runs.length;
    return { name, count, copies: input.length - count, Q: q, R: r, request: handoff(r) };
  }

  return { choices, scenario, inspect, summarize };
})();

if (typeof module !== 'undefined') module.exports = exampleReview;
