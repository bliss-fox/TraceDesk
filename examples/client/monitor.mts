// Research harness for the two directories created by fixture.mts only.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decode, evaluate, merge, type Finding, type Frame, type Run } from './domain.mts';

export const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
type Snapshot = { id: number; fingerprint: string; frame: Frame; result: Finding };
export type Check = {
  via: 'start' | 'watch' | 'timer' | 'manual'; state: 'readable' | 'unknown';
  added: boolean; last: Snapshot | null;
};

function readScope(root: string) {
  function read(project: string, name: string) {
    const dir = join(root, project), file = join(dir, name);
    const parent = lstatSync(dir), entry = lstatSync(file);
    if (!parent.isDirectory() || !entry.isFile() || entry.size > 1024 * 1024) {
      throw Error('outside the small fixture');
    }
    return readFileSync(file);
  }
  const target = digest(read('Genesis', 'artifact.bin'));
  const manifest = read('Genesis', 'runs.json');
  const matcher = read('ReplayDelta', 'matcher.json');
  return {
    fingerprint: digest([target, digest(manifest), digest(matcher), 'lab-v1'].join('/')),
    frame: decode(target, manifest.toString('utf8'), matcher.toString('utf8')),
  };
}

export class Monitor {
  private root: string;
  private db: DatabaseSync;
  private watchers: FSWatcher[] = [];
  private interval?: NodeJS.Timeout;
  private pending?: NodeJS.Timeout;
  private closed = false;

  constructor(root: string) {
    this.root = root;
    this.db = new DatabaseSync(join(root, 'lab.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reviews(
        id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, target TEXT NOT NULL,
        via TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP,
        frame TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations(body TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS checks(
        id INTEGER PRIMARY KEY, via TEXT NOT NULL, state TEXT NOT NULL,
        checked TEXT DEFAULT CURRENT_TIMESTAMP, last_review INTEGER
      );
    `);
  }

  history(): Snapshot[] {
    return this.db.prepare('SELECT id,fingerprint,frame,result FROM reviews ORDER BY id').all()
      .map(r => ({ id: Number(r.id), fingerprint: String(r.fingerprint),
        frame: JSON.parse(String(r.frame)), result: JSON.parse(String(r.result)) }));
  }

  audit() {
    return this.db.prepare('SELECT * FROM checks ORDER BY id').all();
  }

  scan(via: Check['via'] = 'manual'): Check {
    let batch: ReturnType<typeof readScope> | undefined;
    try {
      const a = readScope(this.root), b = readScope(this.root);
      if (a.fingerprint === b.fingerprint) batch = b;
    } catch (error) {
      // A gap is not an empty list. Database and evaluation errors must still propagate.
      if (!(error instanceof Error)) throw error;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const reviews = this.history();
      let last = reviews.at(-1) ?? null;
      const state = batch ? 'readable' : 'unknown';
      let added = false;
      if (batch && batch.fingerprint !== last?.fingerprint) {
        const { frame, fingerprint } = batch;
        const prior = reviews.some(r => r.frame.target === frame.target && r.result.historicalConflict);
        const known: Run[] = this.db.prepare('SELECT body FROM observations').all()
          .map(row => JSON.parse(String(row.body)));
        const result = evaluate(frame, known, prior);
        const insert = this.db.prepare('INSERT OR IGNORE INTO observations VALUES (?)');
        for (const row of merge([], frame.runs)) insert.run(JSON.stringify(row));
        const { lastInsertRowid } = this.db.prepare(
          'INSERT INTO reviews(fingerprint,target,via,frame,result) VALUES(?,?,?,?,?)'
        ).run(fingerprint, frame.target, via, JSON.stringify(frame), JSON.stringify(result));
        last = { id: Number(lastInsertRowid), fingerprint, frame, result };
        added = true;
      }
      this.db.prepare('INSERT INTO checks(via,state,last_review) VALUES(?,?,?)')
        .run(via, state, last?.id ?? null);
      this.db.exec('COMMIT');
      return { state, via, added, last };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  start(onCheck: (event: Check) => void, periodMs = 2000, notifications = true) {
    if (this.interval || this.closed) throw Error('monitor already started or closed');
    const dirty = () => {
      if (this.pending || this.closed) return;
      this.pending = setTimeout(() => {
        this.pending = undefined;
        onCheck(this.scan('watch'));
      }, 35);
    };
    if (notifications) for (const dir of ['Genesis', 'ReplayDelta']) {
      try {
        const watcher = watch(join(this.root, dir), dirty);
        watcher.on('error', () => { watcher.close(); dirty(); });
        this.watchers.push(watcher);
      } catch { /* The timer also covers missing directories and unavailable watchers. */ }
    }
    this.interval = setInterval(() => onCheck(this.scan('timer')), periodMs);
    onCheck(this.scan('start'));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.pending);
    clearInterval(this.interval);
    for (const watcher of this.watchers) watcher.close();
    this.db.close();
  }
}
