const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { buildReport, impactOf } = require('./report.js');
const cli = join(__dirname, 'brief.cjs');

test('W1 · 三份摘要分别保留缺项、时序依据与冲突', () => {
  const [first, then, now] = [1, 2, 3].map(buildReport);
  assert.deepEqual([first.status, then.status, now.status], ['缺少生效步', '有时序依据', '同条件冲突']);
  assert.deepEqual(first.events.map(row => row.id), ['r2']);
  assert.doesNotMatch(first.markdown, /r4|r5/);
  assert.match(then.markdown, /r4 第 17 步生效/);
  assert.doesNotMatch(then.markdown, /r5/);
  assert.match(now.markdown, /r5 违反时序，与 r4 冲突，原因未定/);
  assert.deepEqual(now.loop.missing, ['r2']);
  assert.equal(then.markdown, buildReport(2).markdown);
});

test('W2 · 命令行与页面导出共用摘要，明确快照和判断范围', () => {
  for (const number of [1, 2, 3]) {
    const out = execFileSync(process.execPath, [cli, String(number)], {encoding:'utf8'});
    assert.equal(out, buildReport(number).markdown + '\n');
    assert.ok(out.includes('index.html#desk/' + number));
    assert.match(out, /提案尚未用于 C2/);
    assert.match(out, /静态快照/);
    assert.match(out, /负责人尚未裁决/);
  }
});

test('W3 · 不存在的快照不能输出其他版本的交付摘要', () => {
  for (const number of [0, 2.5, 4, '1', NaN]) assert.throws(() => buildReport(number), RangeError);
  const bad = spawnSync(process.execPath, [cli, '4']);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout.length, 0);
});

test('W4 · 同一批观察下区分重算、补采、重验和两类无命中', () => {
  const before = buildReport(3).markdown;
  assert.match(impactOf('alignment-key')[1][1], /重算/);
  assert.match(impactOf('activation-recorder')[2][1], /补采/);
  assert.match(impactOf('command-buffer')[2][1], /重验/);
  assert.equal(impactOf('report-colour')[0][0], '已排除时序影响');
  assert.equal(impactOf('new-module')[0][0], '影响未知');
  assert.equal(buildReport(3).markdown, before);
});

test('W5 · 本地页面只展示指定快照，未知定位不能静默返回最新快照', () => {
  const { readFileSync } = require('node:fs');
  const vm = require('node:vm');
  const main = {};
  const tab = { setAttribute() {} };
  const page = vm.createContext({
    location: { hash: '' }, window: { addEventListener() {} },
    document: { getElementById: id => id === 'main' ? main : tab },
  });
  for (const file of ['timing.js', 'report.js', 'desk.js']) {
    vm.runInContext(readFileSync(join(__dirname, file), 'utf8'), page, {filename: file});
  }
  assert.match(main.innerHTML, /同条件冲突/);
  function open(hash) {
    page.location.hash = hash;
    vm.runInContext('render()', page);
    return main.innerHTML;
  }
  assert.match(open('#desk/1/r5'), /S1 中没有 r5/);
  assert.match(open('#brief/2'), /正在回看 S2/);
  assert.match(open('#desk/3/r4'), /effective_step = 17/);
  assert.match(open('#desk/3/r5'), /effective_step = 16/);
  for (const hash of ['#desk/4', '#desk/1/r9', '#brief/2/r5']) {
    assert.match(open(hash), /找不到指定快照或运行/);
    assert.doesNotMatch(main.innerHTML, /导出摘要/);
  }
});
