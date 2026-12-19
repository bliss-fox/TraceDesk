// Synthetic illustration for timing.md. One loop, scan k=1, one command.
// No project file access, solver, replay engine or model. The links are hand-authored.
const test = require('node:test');
const assert = require('node:assert/strict');

const { affected, observation, review, initial, repaired, delayed } = require('./workbench/timing.js');

test('T1 · 终态和能量对照相同，提前一拍仍违反时序', () => {
  const onTime = repaired.at(-1);
  const early = delayed.at(-1);
  assert.equal(early.finalState, onTime.finalState);
  assert.equal(early.energyWithinBudget, onTime.energyWithinBudget);
  assert.equal(review([onTime])['closed-loop'].status, 'supported');
  assert.equal(review([early])['closed-loop'].status, 'violation');
});

test('T2 · 新候选缺原始闭环的执行器观察，旧结果和缩减例不能填补', () => {
  const previous = observation('old', 'closed-loop', 17, { candidate: 'C1' });
  const result = review([...initial, previous]);
  assert.deepEqual(Object.values(result).map(x => x.status), ['supported', 'unverified', 'supported']);
  assert.deepEqual(result['closed-loop'].missing, ['r2']);
  assert.equal(review(repaired)['closed-loop'].status, 'supported');
});

test('T3 · 迟到反证与导入次序无关，保留截断记录', () => {
  const result = review(delayed);
  assert.deepEqual(result, review([...delayed].reverse()));
  assert.deepEqual(result['closed-loop'], {
    status: 'conflict', supports: ['r4'], violations: ['r5'], missing: ['r2'], incomparable: [],
  });
});

test('T4 · 实际外部输入重排时暂停归因，仍可发现单侧时序违规', () => {
  const changed = { ...delayed.at(-1), sameExternalInputs: false };
  assert.equal(review([changed])['closed-loop'].status, 'realign');
  const result = review([...repaired, changed])['closed-loop'];
  assert.deepEqual(result.incomparable, ['r5']);
  assert.deepEqual(result.violations, ['r5']);
  assert.deepEqual(result.supports, ['r4']);
  assert.equal(result.status, 'supported');
});

test('T5 · 旧判据或命令未对齐时，记录不能支持本轮', () => {
  for (const override of [{ rule: 'delay-v0' }, { matchedCommand: false }]) {
    assert.equal(review([{ ...initial[0], ...override }]).reduced.status, 'unverified');
  }
});

test('T6 · 已确认的关联、已排除的关联、未建模的变化分别处理', () => {
  const reference = { loop: 'drive', scan: 1, command: 'A', step: 17 };
  const early = { ...reference, step: 16 };
  const key = e => [e.loop, e.scan, e.command];
  assert.notDeepEqual([...key(reference), reference.step], [...key(early), early.step]);
  assert.deepEqual(key(reference), key(early));
  assert.equal(early.step - reference.step, -1);
  assert.deepEqual(affected('alignment-key'), ['delay-v1']);
  assert.deepEqual(affected('report-colour'), []);
  assert.equal(affected('new-module'), null);
});
