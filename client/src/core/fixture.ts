import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { sha256 } from './scope.js';
import type { MatcherKey, Run } from './types.js';

export function sampleRun(id: string, step: number | null, patch: Partial<Run> = {}): Run {
  return {
    id,
    loaded: sha256('demo-C2'),
    rule: 'delay-v1',
    input: 'fixed-A',
    clock: 'physics-250us',
    command: 'drive/1/A',
    issued: 16,
    kind: 'actuator.first-use',
    step,
    complete: true,
    ...patch,
  };
}

export type SyntheticFixture = {
  root: string;
  binary: string;
  evidence: string;
  matcher: string;
  publishRuns: (...runs: Run[]) => void;
  publishKey: (key: MatcherKey) => void;
  writeBinary: (content: string | Buffer) => void;
  dispose: () => void;
};

export function createSyntheticFixture(prefix = 'tracedesk-p1-lab-'): SyntheticFixture {
  const base = tmpdir();
  const root = mkdtempSync(join(base, prefix));
  mkdirSync(join(root, 'Genesis'), { recursive: true });
  mkdirSync(join(root, 'ReplayDelta'), { recursive: true });
  const binary = join(root, 'Genesis', 'artifact.bin');
  const evidence = join(root, 'Genesis', 'runs.json');
  const matcher = join(root, 'ReplayDelta', 'matcher.json');

  function atomicPublish(file: string, value: unknown): void {
    const part = `${file}.${process.pid}.${Date.now()}.part`;
    writeFileSync(part, JSON.stringify(value, null, 2));
    renameSync(part, file);
  }

  const publishRuns = (...runs: Run[]) => atomicPublish(evidence, { schema: 1, closed: true, runs });
  const publishKey = (key: MatcherKey) => atomicPublish(matcher, { schema: 1, key });
  const writeBinary = (content: string | Buffer) => writeFileSync(binary, content);

  writeBinary('demo-C2');
  publishRuns(sampleRun('r4', 17));
  publishKey('command');

  return {
    root,
    binary,
    evidence,
    matcher,
    publishRuns,
    publishKey,
    writeBinary,
    dispose() {
      if (dirname(root) === base && basename(root).startsWith(prefix)) {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  };
}
