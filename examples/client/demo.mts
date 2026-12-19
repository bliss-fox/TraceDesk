// Run with Node 24. No project paths, agent, installation or permanent service.
import { writeFileSync } from 'node:fs';
import { fixture, sample } from './fixture.mts';
import { Monitor, type Check } from './monitor.mts';

const lab = fixture();
const r4 = sample('r4', 17), r5 = sample('r5', 16);
const events: (Check & { title: string })[] = [];
function record(title: string, check: Check) {
  events.push({ title, ...check });
}

async function change(title: string, notifications: boolean, publish: () => void) {
  const m = new Monitor(lab.root);
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('no reconciliation')), 8000);
      m.start(check => {
        if (check.via === 'start') {
          if (!events.length) record('首次核对实际产物与 r4', check);
          publish();
        } else if (check.added) {
          record(title, check);
          resolve();
        }
      }, notifications ? 1500 : 150, notifications);
    });
  } finally {
    clearTimeout(timer);
    m.close();
  }
}

try {
  await change('比较器将生效步加入匹配键', true, () => lab.key('command+step'));
  await change('关闭通知，定时发现匹配键已修复', false, () => lab.key('command'));
  // Both monitor and database connection are closed when the late record arrives.
  lab.runs(r4, r5);
  const resumed = new Monitor(lab.root);
  try {
    record('停止期间收到 r5，重开补查', resumed.scan('start'));
    writeFileSync(lab.evidence, '{"schema":1,');
    record('清单只写了一半', resumed.scan());
    lab.runs(r4);
    record('清单回退，r5 已不可见', resumed.scan());
    lab.runs(r4, r5);
    record('找回原件，旧冲突仍在', resumed.scan());
    writeFileSync(lab.binary, 'demo-C3');
    record('同名文件换成新产物', resumed.scan());
    lab.runs(r4, r5, sample('r6', 17, { loaded: resumed.history().at(-1)!.frame.target, kind: 'scheduled' }));
    record('新产物只有预计生效步', resumed.scan());
  } finally {
    resumed.close();
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(events, null, 2));
  } else {
    console.log('TraceDesk · 合成示例 / 无 Agent / 单回路时序');
    for (const e of events) {
      const review = e.last!;
      const result = e.state === 'unknown' ? '当前未知，仅保留历史' : review.result.action;
      console.log('[' + e.via + ' / ' + (e.added ? '新增' : '沿用历史') + ' #' + review.id + '] ' + e.title + ' → ' + result);
    }
  }
} finally {
  lab.dispose();
}
