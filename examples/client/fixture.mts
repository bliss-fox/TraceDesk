import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { digest } from './monitor.mts';
import type { Run } from './domain.mts';

export function sample(id: string, step: number, patch: Partial<Run> = {}): Run {
  return { id, loaded: digest('demo-C2'), rule: 'delay-v1', input: 'fixed-A',
    clock: 'physics-250us', command: 'drive/1/A', issued: 16,
    kind: 'actuator.first-use', step, complete: true, ...patch };
}

export function fixture() {
  const base = tmpdir(), root = mkdtempSync(join(base, 'tracedesk-lab-'));
  mkdirSync(join(root, 'Genesis'));
  mkdirSync(join(root, 'ReplayDelta'));
  const binary = join(root, 'Genesis', 'artifact.bin');
  const evidence = join(root, 'Genesis', 'runs.json');
  const matcher = join(root, 'ReplayDelta', 'matcher.json');
  function publish(file: string, value: unknown) {
    writeFileSync(file + '.part', JSON.stringify(value));
    renameSync(file + '.part', file);
  }
  const runs = (...runs: Run[]) => publish(evidence, {schema: 1, closed: true, runs});
  const key = (key: string) => publish(matcher, {schema: 1, key});
  writeFileSync(binary, 'demo-C2');
  runs(sample('r4', 17));
  key('command');
  return { root, binary, evidence, matcher, runs, key,
    dispose() {
      if (dirname(root) === base && basename(root).startsWith('tracedesk-lab-')) {
        rmSync(root, { recursive: true, maxRetries: 3 });
      }
    } };
}
