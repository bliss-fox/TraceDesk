// One synthetic record feeds the agent handoff and independent review views.
const study = typeof module !== 'undefined' ? require('./timing.js') : timingStudy;

const proposal = {
  id: 'C2',
  rule: 'delay-v1',
  title: '下轮拟把实际生效步加入命令匹配键',
  risk: '提案尚未用于 C2。同一条命令提前生效时，比较器会把它拆成一条缺失和一条新增，掩盖提前了几步。',
  recommendation: '保留回路、扫描序号和命令 ID 作为匹配键。对齐后再比较生效步。',
};

const nextSteps = {
  unverified: '查找 r2 的执行器生效事件。若原始闭环未采集该事件，仅补跑这一例。',
  supported: '保留 r4 对原始闭环的时序依据。用提前一拍的反例检查新匹配键。',
  conflict: '先核对 r4 和 r5 的实际输入、命令身份和记录器。保留两份观察，暂停沿用旧判断。',
};

// These routes are authored for delay-v1 only. A missing link stays unknown.
const changes = {
  'alignment-key': ['ReplayDelta · 命令匹配键', '下轮提案尚未用于 C2。生效步入键可能把同一命令拆成缺失与新增。',
    '跨版本 · 差异报告', '若用过拟议的键，仅重算受影响的比较。保留原始执行器观察。',
    '以回路、扫描序号和命令 ID 对齐。每侧仍可单独核对生效步。'],
  'activation-recorder': ['Genesis · 生效记录器', '若改成只记发令步，系统将无法证明何时开始使用新转矩。',
    'ReplayDelta · 缺失字段', '标出缺失的生效事件。保留旧版本的完整观察，不能用终态代填。',
    '先找执行器原件，缺失时再补采受影响场景。'],
  'command-buffer': ['Genesis · 命令缓冲区', '若待生效命令提前进入当前槽，执行器可能早一步切换。',
    'ReplayDelta · 生效步比较', '新候选另开一轮。对齐命令身份，查实际生效步及最早差异。',
    '新产物需重验缩减例、原始闭环和正常对照。'],
  'report-colour': ['ReplayDelta · 报告配色', '已确认仅影响静态报告显示。本例不要求为此重跑时序。'],
  'new-module': ['未登记的新模块', '请负责人核实与执行、记录、比较的关系。暂不推断时序是否受影响。'],
};

function impactOf(key) {
  const hits = study.affected(key);
  const [title, reason, next, check, action] = changes[key];
  if (hits === null) return [['影响未知', reason]];
  if (!hits.length) return [['已排除时序影响', reason]];
  return [[title, reason], [next, check], ['Genesis · ' + hits[0], action]];
}

function buildReport(number) {
  const data = study.snapshot(number);
  const events = data.records.filter(r => r.scenario === 'closed-loop');
  const observations = events.map(r => r.id + (r.step == null ? ' 仅有发令记录' : ' 第 ' + r.step + ' 步生效'));
  const summary = observations.join('，') + '。' +
    (data.loop.status === 'conflict' ? 'r5 违反时序，与 r4 冲突，原因未定。' : '');
  const action = nextSteps[data.loop.status];
  const name = 'C2 · delay-v1 · S' + number;
  const markdown = [
    '# TraceDesk · ' + name + '（合成示例）',
    '## 方案评审 · ' + proposal.title,
    proposal.risk, proposal.recommendation,
    '只有使用该键生成的差异报告需要重算。原始执行器观察仍可独立检查。',
    '## Genesis 闭环时序 · ' + data.status,
    '示例规定第 16 步发令，第 17 步生效。' + summary,
    action,
    '仅供材料复核，未运行真实项目。负责人尚未裁决。',
    '这是静态快照。决定前请核对当前记录，后续反证不会自动写入此文件。',
    '配套示例定位　`examples/workbench/index.html#desk/' + number + '`',
  ].join('\n\n');
  return { ...data, name, events, summary, action, markdown, proposal };
}

if (typeof module !== 'undefined') module.exports = { buildReport, impactOf, changes };
