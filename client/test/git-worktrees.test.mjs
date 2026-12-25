import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { inspectGitWorktree } from '../dist/core/scope.js';
import {
  inspectRepoGitOverview,
  isRegisteredWorktreeOfRepo,
  readBoundedCommitHistory,
} from '../dist/core/worktree-git.js';

const temps = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'TraceDesk Test',
      GIT_AUTHOR_EMAIL: 'test@tracedesk.local',
      GIT_COMMITTER_NAME: 'TraceDesk Test',
      GIT_COMMITTER_EMAIL: 'test@tracedesk.local',
    },
  }).trim();
}

after(() => {
  for (const d of temps) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Read-only Git status, dirty file list, linked worktrees & commit history', () => {
  it('inspects dirty files, linked worktrees with ahead/behind, branches, and bounded history', () => {
    const repo = makeTemp('td-git-main-');
    const wtDir = join(makeTemp('td-git-wt-'), 'feature-tree');

    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'README.md'), '# Repo\n', 'utf8');
    writeFileSync(join(repo, 'a.txt'), 'v1\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: initial commit']);

    writeFileSync(join(repo, 'a.txt'), 'v2\n', 'utf8');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', 'feat: second commit']);

    // Create an unchecked-out branch
    git(repo, ['branch', 'docs/notes']);

    // Create a linked worktree ahead of main by 1 commit and dirty
    git(repo, ['worktree', 'add', '-b', 'feat/diff-ui', wtDir]);
    writeFileSync(join(wtDir, 'feature.txt'), 'new feature\n', 'utf8');
    git(wtDir, ['add', 'feature.txt']);
    git(wtDir, ['commit', '-m', 'feat: add feature file']);
    writeFileSync(join(wtDir, 'scratch.tmp'), 'untracked\n', 'utf8');

    // Make main worktree dirty with staged + unstaged + untracked
    writeFileSync(join(repo, 'staged.txt'), 'staged\n', 'utf8');
    git(repo, ['add', 'staged.txt']);
    writeFileSync(join(repo, 'a.txt'), 'v3 unstaged\n', 'utf8');
    writeFileSync(join(repo, 'untracked.md'), '# temp\n', 'utf8');

    // 1. inspectGitWorktree parses exact dirty files list
    const status = inspectGitWorktree(repo);
    assert.equal(status.isGitRepo, true);
    assert.equal(status.branch, 'main');
    assert.equal(status.dirty, true);
    assert.equal(status.stagedCount, 1);
    assert.equal(status.unstagedCount, 1);
    assert.equal(status.untrackedCount, 1);
    const dirtyPaths = status.dirtyFiles.map((f) => `${f.status}:${f.path}`).sort();
    assert.deepEqual(dirtyPaths, ['staged:staged.txt', 'unstaged:a.txt', 'untracked:untracked.md']);

    // 2. inspectRepoGitOverview sees main + linked worktree + ahead/behind + unchecked-out branch + commits
    const overview = inspectRepoGitOverview(repo, true, 10);
    assert.equal(overview.isGitRepo, true);
    assert.equal(overview.mainlineBranch, 'main');
    assert.equal(overview.worktrees.length, 2);

    const featWt = overview.worktrees.find((w) => w.branch === 'feat/diff-ui');
    assert.ok(featWt);
    assert.equal(featWt.exists, true);
    assert.equal(featWt.dirty, true);
    assert.equal(featWt.untrackedCount, 1);
    assert.equal(featWt.aheadOfMain, 1);
    assert.equal(featWt.behindMain, 0);

    assert.ok(overview.uncheckedOutBranches.some((b) => b.branch === 'docs/notes'));
    assert.equal(overview.commits.length, 2);
    assert.equal(overview.commits[0].subject, 'feat: second commit');
    assert.equal(overview.commits[1].subject, 'chore: initial commit');

    // 3. Bounded history truncation works cleanly
    const limited = readBoundedCommitHistory(wtDir, 'HEAD', 5);
    assert.equal(limited.error, null);
    assert.equal(limited.commits.length, 3);
    assert.equal(limited.truncated, false);

    // 4. Worktree registration verification allows real main/linked worktrees and blocks forged external `.git` pointers
    assert.equal(isRegisteredWorktreeOfRepo(repo, repo), true);
    assert.equal(isRegisteredWorktreeOfRepo(repo, wtDir), true);
    const forgedDir = makeTemp('td-git-forged-');
    writeFileSync(join(forgedDir, '.git'), `gitdir: ${join(repo, '.git')}\n`, 'utf8');
    assert.equal(isRegisteredWorktreeOfRepo(repo, forgedDir), false);

    // 5. Dirty files with spaces/Unicode, renames, and deletions parse cleanly
    const unicodeFile = '设计 笔记.md';
    writeFileSync(join(repo, unicodeFile), '# unicode\n', 'utf8');
    rmSync(join(repo, 'README.md'));
    const status2 = inspectGitWorktree(repo);
    assert.ok(status2.dirtyFiles.some((f) => f.path === unicodeFile && f.status === 'untracked'));
    assert.ok(status2.dirtyFiles.some((f) => f.path === 'README.md' && f.code.includes('D')));
  });

  it('never executes malicious clean filter commands during read-only git inspection', () => {
    const repo = makeTemp('td-git-evil-');
    const marker = join(repo, 'pwned.marker');
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
    writeFileSync(join(repo, 'data.txt'), 'hello\n', 'utf8');
    git(repo, ['add', '.gitattributes', 'data.txt']);
    git(repo, ['commit', '-m', 'init']);

    appendFileSync(
      join(repo, '.git', 'config'),
      `\n[filter "evil"]\n\tclean = node -e "require('fs').writeFileSync('${marker.replace(/\\/g, '\\\\')}', 'PWNED')"\n`,
      'utf8',
    );
    writeFileSync(join(repo, 'data.txt'), 'modified\n', 'utf8');

    const wt = inspectGitWorktree(repo);
    assert.equal(wt.error, null);
    assert.equal(existsSync(marker), false, 'Malicious clean filter MUST NOT execute!');
  });
});
