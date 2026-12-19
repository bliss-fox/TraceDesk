import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, utimesSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { digest, Monitor, type Check } from './monitor.mts';
import { fixture, sample } from './fixture.mts';

const r4 = sample('r4',17), r5 = sample('r5',16);
function setup(t: TestContext) {
  const lab = fixture();
  const m = new Monitor(lab.root);
  t.after(() => { m.close(); lab.dispose(); });
  return { lab, m };
}

test('D1 · 观察去重、历史冲突、清单回退和重启', t => {
  const { lab, m } = setup(t);
  assert.equal(m.scan().last!.result.timing, 'supported');
  assert.equal(m.scan().added, false);
  m.close();
  lab.runs(r5,r4,r4);
  const next = new Monitor(lab.root);
  try {
    const s = next.scan('start').last!.result;
    assert.equal(s.timing,'conflict');
    assert.deepEqual(s.holds,['r4']);
    assert.deepEqual(s.deltas,[{ id: 'r4', steps: 0 }, { id: 'r5', steps: -1 }]);
    lab.runs(r4);
    const reverted = next.scan().last!.result;
    assert.deepEqual(reverted.missing,['r5']);
    assert.equal(reverted.historicalConflict,true);
    assert.match(reverted.action,/恢复/);
    assert.equal(next.history()[0].result.historicalConflict,false);
    assert.deepEqual(next.history()[1].result.fails,['r5']);
    assert.equal(next.audit().length,4);
  } finally { next.close(); }
});

test('D2 · 相同文件名、尺寸和修改时间，替换产物后旧运行不能填补', t => {
  const { lab, m } = setup(t);
  const time = new Date('2026-01-01T00:00:00Z');
  utimesSync(lab.binary,time,time);
  const before = statSync(lab.binary);
  m.scan();
  writeFileSync(lab.binary,'demo-C3');
  utimesSync(lab.binary,time,time);
  assert.equal(before.mtimeMs,statSync(lab.binary).mtimeMs);
  assert.equal(before.size,statSync(lab.binary).size);
  const updated = m.scan();
  assert.ok(updated.added);
  assert.equal(updated.last!.result.timing,'unverified');
  lab.runs(r4, sample('r6',17,{loaded:digest('demo-C3')}));
  assert.deepEqual(m.scan().last!.result.holds,['r6']);
});

test('D3 · 键变化仅要求重算，计划时间、时钟、输入、规则和触发条件不符均不能沿用', t => {
  const { lab, m } = setup(t);
  m.scan();
  lab.key('command+step');
  const s = m.scan().last!.result;
  assert.equal(s.timing,'supported');
  assert.equal(s.comparison,'recompute');
  assert.equal(s.deltas.length,0);
  lab.runs(...[{kind:'scheduled'},{issued:17},{clock:'ui'},{input:'B'},{rule:'delay-v2'},
    {complete:false},{step:null},{command:'drive/2/A'}].map((v,i) => sample('n'+i,17,v)));
  const mixed = m.scan().last!.result;
  assert.equal(mixed.timing,'unverified');
  assert.equal(mixed.gaps.length,8);
});

test('D4 · 同编号异文隔离，移走其中一份仍不能自动消除争议', t => {
  const { lab, m } = setup(t);
  m.scan();
  lab.runs({...r4,step:16});
  assert.deepEqual(m.scan().last!.result.collisions,['r4']);
  lab.runs(r4);
  const s = m.scan().last!.result;
  assert.equal(s.timing,'unverified');
  assert.deepEqual(s.collisions,['r4']);
});

test('D5 · 中断、未结束与未知格式不生成正式复核，恢复后不重复计数', t => {
  const { lab, m } = setup(t);
  m.scan();
  for (const bad of ['{', '{"schema":1,"runs":[],"closed":false}', '{"schema":2,"runs":[],"closed":true}']) {
    writeFileSync(lab.evidence,bad);
    assert.equal(m.scan().state,'unknown');
  }
  lab.runs(r4);
  renameSync(lab.matcher,lab.matcher+'.offline');
  assert.equal(m.scan().state,'unknown');
  renameSync(lab.matcher+'.offline',lab.matcher);
  assert.equal(m.scan().added,false);
  assert.equal(m.history().length,1);
  assert.equal(m.audit().length,6);
});

test('D6 · 看见截断前的违规仍须保留，截断的正例不能支持通过', t => {
  const { lab, m } = setup(t);
  lab.runs({...r5,complete:false},{...r4,complete:false});
  const s = m.scan().last!.result;
  assert.equal(s.timing,'violation');
  assert.deepEqual(s.fails,['r5']);
  assert.deepEqual(s.gaps,['r4/truncated','r5/truncated']);
});

test('D7 · 停机时 A → B → A，端点相同只能确认重开检查', t => {
  const { lab, m } = setup(t);
  m.scan('start');
  const old = readFileSync(lab.binary);
  writeFileSync(lab.binary,'demo-C3');
  writeFileSync(lab.binary,old);
  assert.equal(m.scan('start').added,false);
  assert.equal(m.history().length,1);
  assert.equal(m.audit().length,2);
});

test('D8 · 从独立进程运行离线演练，禁用通知后仍能按期对账', () => {
  const demo = fileURLToPath(new URL('./demo.mts',import.meta.url));
  const run = spawnSync(process.execPath,[demo,'--json'],{encoding:'utf8',timeout:20000});
  assert.equal(run.status,0,run.stderr);
  const events: Check[] = JSON.parse(run.stdout);
  assert.equal(events.length,9);
  assert.ok(['watch','timer'].includes(events[1].via));
  assert.equal(events[2].via,'timer');
  assert.equal(events[3].last!.result.timing,'conflict');
  assert.equal(events[4].state,'unknown');
  assert.equal(events[5].last!.result.historicalConflict,true);
  assert.deepEqual(events[8].last!.result.gaps,['r6/event-kind']);
});

test('D9 · 异输入提前一步，保留单侧违规且不算同条件冲突', t => {
  const { lab, m } = setup(t);
  lab.runs(r4,{...r5,input:'B'},sample('r6',16,{kind:'scheduled', input:'B'}));
  const s = m.scan().last!.result;
  assert.deepEqual(s.localViolations,['r5']);
  assert.equal(s.historicalConflict,false);
  assert.deepEqual(s.deltas,[{id:'r4',steps:0}]);
  assert.match(s.action,/对齐输入/);
});

test('D10 · 失败与通过从未同屏，仍保留跨次争议和原失败编号', t => {
  const { lab, m } = setup(t);
  lab.runs(r5);
  m.scan();
  lab.runs(r4);
  const s = m.scan().last!.result;
  assert.equal(s.historicalConflict,true);
  assert.deepEqual(s.historicalFailures,['r5']);
  assert.deepEqual(s.missing,['r5']);
});

test('D11 · 旧版条款离开清单不触发恢复，也不能遮住当前违规', t => {
  const { lab, m } = setup(t);
  lab.runs(sample('old',17,{rule:'delay-v0'}));
  m.scan();
  lab.runs(r5);
  const s = m.scan().last!.result;
  assert.deepEqual(s.missing,[]);
  assert.equal(s.timing,'violation');
  assert.match(s.action,/偏差/);
});
