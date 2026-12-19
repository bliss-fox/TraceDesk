// Hand-authored fixtures for the timing study. No import of project or agent data.
const rule = {
  id: 'delay-v1',
  expectedStep: 17,
  cases: ['reduced', 'closed-loop', 'control'],
  dependsOn: ['command-buffer', 'activation-recorder', 'alignment-key'],
};
const approvedScope = { 'report-colour': [] };

function affected(change) {
  if (rule.dependsOn.includes(change)) return [rule.id];
  return Object.hasOwn(approvedScope, change) ? approvedScope[change] : null;
}

function observation(id, scenario, step, overrides = {}) {
  return {
    id, scenario, step, candidate: 'C2', rule: rule.id, matchedCommand: true,
    sameExternalInputs: true, finalState: 'idle', energyWithinBudget: true,
    ...overrides,
  };
}

function review(records) {
  // Each record is already identified and belongs to a single known source.
  // Within each scenario the rule, configuration and observation scope are fixed.
  const current = records.filter(r => r.candidate === 'C2' && r.rule === rule.id);
  return Object.fromEntries(rule.cases.map(name => {
    const rows = current.filter(r => r.scenario === name);
    const supports = [], violations = [], missing = [], incomparable = [];
    for (const row of rows) {
      if (!row.sameExternalInputs) incomparable.push(row.id);
      if (!row.matchedCommand || !Number.isSafeInteger(row.step) || row.step < 0) {
        missing.push(row.id);
      } else if (row.step !== rule.expectedStep) {
        // A local rule violation may be observable even if versions cannot be compared.
        violations.push(row.id);
      } else if (row.sameExternalInputs) {
        supports.push(row.id);
      }
    }
    const comparableFailure = violations.some(id => !incomparable.includes(id));
    const status = comparableFailure ? (supports.length ? 'conflict' : 'violation')
      : supports.length ? 'supported' : incomparable.length ? 'realign' : 'unverified';
    return [name, { status, supports: supports.sort(), violations: violations.sort(),
      missing: missing.sort(), incomparable: incomparable.sort() }];
  }));
}

const initial = [
  observation('r1', 'reduced', 17),
  observation('r2', 'closed-loop', null),
  observation('r3', 'control', 17),
];
const repaired = [...initial, observation('r4', 'closed-loop', 17)];
const delayed = [...repaired, observation('r5', 'closed-loop', 16)];

const timingSnapshots = [initial, repaired, delayed];

function snapshot(number) {
  if (!Number.isInteger(number) || number < 1 || number > timingSnapshots.length) {
    throw new RangeError('Unknown snapshot');
  }
  const records = timingSnapshots[number - 1];
  const cases = review(records);
  const loop = cases['closed-loop'];
  const status = { unverified: '缺少生效步', supported: '有时序依据', conflict: '同条件冲突' }[loop.status];
  return { number, records, cases, loop, status };
}

const timingStudy = { affected, observation, review, initial, repaired, delayed, snapshot };
if (typeof module !== 'undefined') module.exports = timingStudy;
