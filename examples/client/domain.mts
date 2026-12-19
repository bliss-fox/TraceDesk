// One synthetic closed-loop case. Source, batch and project are fixed in this lab.
// No imported commands or agent output. These functions have no filesystem access.
export type Run = {
  id: string; loaded: string; rule: string; input: string; clock: string;
  command: string; issued: number; kind: string; step: number | null; complete: boolean;
};
export type Frame = { target: string; runs: Run[]; key: 'command' | 'command+step' };
export type Finding = {
  timing: 'supported' | 'violation' | 'conflict' | 'unverified';
  comparison: 'aligned' | 'recompute' | 'unverified';
  holds: string[]; fails: string[]; gaps: string[]; missing: string[];
  collisions: string[]; historicalConflict: boolean;
  localViolations: string[]; historicalFailures: string[];
  deltas: { id: string; steps: number }[];
  action: string;
};

export function decode(target: string, manifest: string, matcher: string): Frame {
  const m = JSON.parse(manifest);
  const k = JSON.parse(matcher);
  if (m?.schema !== 1 || m?.closed !== true || !Array.isArray(m.runs) ||
      k?.schema !== 1 || !['command', 'command+step'].includes(k.key)) {
    throw Error('unknown or incomplete export');
  }
  for (const r of m.runs) {
    if (typeof r?.id !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(r.id) ||
        typeof r.loaded !== 'string' || !/^[a-f0-9]{64}$/.test(r.loaded) ||
        ![r.rule,r.input,r.clock,r.command,r.kind].every(v => typeof v === 'string') ||
        typeof r.complete !== 'boolean' || !Number.isSafeInteger(r.issued) ||
        !(r.step === null || (Number.isSafeInteger(r.step) && r.step >= 0))) {
      throw Error('invalid observation');
    }
  }
  return { target, runs: m.runs, key: k.key };
}

function observationGap(r: Run) {
  return r.rule !== 'delay-v1' ? 'rule' : r.clock !== 'physics-250us' ? 'clock' :
    r.command !== 'drive/1/A' || r.issued !== 16 ? 'identity-or-trigger' :
    r.kind !== 'actuator.first-use' ? 'event-kind' : r.step === null ? 'step' : '';
}

// Identical repeated exports collapse. A reused ID with a changed body stays disputed.
export function merge(known: Run[], incoming: Run[]): Run[] {
  return [...new Map([...known, ...incoming].map(r => [JSON.stringify(r), r])).values()];
}

export function evaluate(frame: Frame, history: Run[], historicalConflict: boolean): Finding {
  const all = merge(history, frame.runs);
  const current = merge([], frame.runs);
  const ids = new Set<string>(), ambiguous = new Set<string>();
  for (const r of all) {
    if (ids.has(r.id)) ambiguous.add(r.id);
    ids.add(r.id);
  }
  const relevant = all.filter(r => r.loaded === frame.target);
  const present = new Set(current.map(r => r.id));
  const comparable = relevant.filter(r => !observationGap(r) && r.input === 'fixed-A' && !ambiguous.has(r.id));
  const historicalFailures = comparable.filter(r => r.step !== 17).map(r => r.id).sort();
  const everSupported = comparable.some(r => r.step === 17 && r.complete);
  const missing = comparable.filter(r => !present.has(r.id)).map(r => r.id).sort();
  const localViolations: string[] = [];
  const collisions = [...new Set(relevant.map(r => r.id).filter(id => ambiguous.has(id)))].sort();
  const holds: string[] = [], fails: string[] = [], gaps: string[] = [];
  const deltas: Finding['deltas'] = [];
  for (const r of current) {
    if (r.loaded !== frame.target || ambiguous.has(r.id)) continue;
    // The trusted adapter in this fixture labels the first *actual* use, never a planned time.
    const reason = observationGap(r);
    if (reason || r.step === null) {
      gaps.push(r.id + '/' + reason);
      continue;
    }
    if (!r.complete) gaps.push(r.id + '/truncated');
    if (r.input !== 'fixed-A') {
      gaps.push(r.id + '/input');
      if (r.step !== 17) localViolations.push(r.id);
      continue;
    }
    if (r.step !== 17) fails.push(r.id);
    else if (r.complete) holds.push(r.id);
    // One frozen reference event with the same command identity at step 17.
    if (frame.key === 'command') deltas.push({ id: r.id, steps: r.step - 17 });
  }
  holds.sort(); fails.sort(); gaps.sort(); deltas.sort((a,b) => a.id.localeCompare(b.id, 'en'));
  const timing = fails.length ? (holds.length ? 'conflict' : 'violation')
    : holds.length ? 'supported' : 'unverified';
  const comparison = frame.key !== 'command' ? 'recompute' : deltas.length ? 'aligned' : 'unverified';
  const disputed = historicalConflict || (everSupported && historicalFailures.length > 0);
  const action = collisions.length ? '隔离同编号异文，核实来源' :
    missing.length ? '恢复缺失原件，保留历史争议与缺口' :
    disputed ? '保留反证，复查运行条件与记录器' :
    fails.length ? '核查实际生效步偏差' :
    localViolations.length ? '保留单侧违规，先对齐输入再比较' :
    timing === 'unverified' ? '补齐当前产物的实际生效证据' :
    comparison === 'recompute' ? '保留单侧观察，按命令身份重算比较' :
    '仅此时序有依据，等待负责人决定';
  return { timing, comparison, holds, fails, gaps, missing, collisions,
    historicalConflict: disputed, localViolations: localViolations.sort(), historicalFailures, deltas, action };
}
