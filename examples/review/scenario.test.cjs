const test = require('node:test');
const assert = require('node:assert/strict');
const { scenario, inspect, summarize } = require('./scenario.js');
const complete = scenario(3).R.current[0];
const [failed, passed] = scenario(4).R.current;
const partial = scenario(2).R.current[0];

test('01 · 旧产物作历史对照，只有 R 需要补验', () => {
  const initial = scenario(0);
  assert.equal(initial.Q.status, '有依据');
  assert.equal(initial.R.status, '未验');
  assert.equal(initial.R.runs[0].status, '有依据');
  assert.equal(initial.R.runs[0].ack, 37);
  assert.match(initial.request, /G18.*R 运行中取消/);
  assert.doesNotMatch(initial.request, /Q|G17/);
});

test('02 · 退出码 0 不覆盖跳过', () => {
  const r = scenario(1).R;
  assert.equal(r.current[0].exit, 0);
  assert.equal(r.status, '未验');
  assert.deepEqual(r.current[0].missing, ['必测项未执行']);
});

test('03 · 停止瞬间看到 A 不能证明排空后的结果', () => {
  const result = inspect({ ...partial, final: 'A' });
  assert.equal(result.status, '未验');
  assert.deepEqual(result.missing, ['队列排空', '排空后仍为 A']);
  assert.ok(result.met.includes('停止确认 ≤ 250 ms'));
  assert.match(scenario(2).request, /同次运行/);
});

test('04 · 正好 250 ms，排空后仍显示 A', () => {
  assert.equal(complete.ack, 250);
  assert.equal(complete.status, '有依据');
  assert.equal(scenario(3).request, '');
  assert.equal(inspect({ ...complete, final: 'B' }).status, '失败');
});

test('05 · 超时和缺证可同时存在', () => {
  const result = inspect({ ...failed, drained: false });
  assert.deepEqual(result.failed, ['停止确认 ≤ 250 ms']);
  assert.equal(result.missing.length, 2);
  assert.equal(result.status, '失败');
});

test('06 · 冲突与退出码、记录顺序无关，保留反证', () => {
  assert.equal(scenario(4).R.status, '冲突');
  assert.equal(summarize([passed, failed], 'R').status, '冲突');
  assert.equal(summarize([partial, { ...failed, drained: false }], 'R').status, '冲突');
  assert.match(scenario(4).request, /R-251 和 R-250/);
});

test('07 · 副本只计一次，另一运行同输出另计', () => {
  assert.equal(scenario(5).count, scenario(3).count);
  assert.equal(scenario(5).copies, 1);
  assert.equal(summarize([passed, { ...passed, id: 'another' }], 'R').runs.length, 2);
});

test('08 · 不能拼接两次残缺观察', () => {
  const tail = { ...passed, started: false, cancelled: false, ack: null };
  assert.equal(summarize([partial, tail], 'R').status, '未验');
});

test('09 · 同一标识对应不同内容时隔离双方', () => {
  const altered = { ...failed, id: passed.id };
  for (const input of [[altered, passed], [passed, altered]]) {
    const r = summarize(input, 'R');
    assert.equal(r.status, '身份待核');
    assert.deepEqual(r.disputed, input);
    assert.equal(r.current.length, 0);
  }
});
