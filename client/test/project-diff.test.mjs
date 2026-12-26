import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildProjectHandoffBrief } from '../dist/core/handoff-export.js';
import { parseMarkdownDocument } from '../dist/core/markdown.js';
import { analyzeProjectBatch, buildSnapshotDiff } from '../dist/core/project-analyzer.js';
import { previewProjectScope, readProjectScopeDoubleCheck } from '../dist/core/project-scope.js';
import { computeUnifiedLineDiff } from '../dist/core/text-diff.js';

const sharedJsPath = fileURLToPath(new URL('../dist/renderer/shared.js', import.meta.url));
const { askConfirm, askPromptText, wireDialogCloseButtons } = await import(
  `data:text/javascript;base64,${readFileSync(sharedJsPath).toString('base64')}`,
);

const temps = [];
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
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

describe('Universal Markdown discovery, analysis, line diff & handoff export', () => {
  it('discovers docs across root, docs/, adr/, plans/ and extracts real Markdown headings', () => {
    const root = makeTemp('td-proj-scan-');
    mkdirSync(join(root, 'docs', 'specs'), { recursive: true });
    mkdirSync(join(root, 'docs', 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'adr'), { recursive: true });
    mkdirSync(join(root, 'plans'), { recursive: true });

    writeFileSync(
      join(root, 'README.md'),
      '# Sample App\n\nIntro paragraph.\n\n## Status\n\nActive dev.\n\n## TODO\n\n- [x] Init repo\n- [ ] Ship v1\n',
      'utf8',
    );
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.0\n\nInitial release.\n', 'utf8');
    writeFileSync(join(root, 'docs', 'specs', 'api.md'), '# API Spec\n\n## Endpoints\n', 'utf8');
    writeFileSync(join(root, 'docs', 'node_modules', 'ignored.md'), '# Ignored\n', 'utf8');
    writeFileSync(join(root, 'adr', '001-sqlite.md'), '# ADR-001 SQLite\n\n## Context\n\nLocal first.\n', 'utf8');
    writeFileSync(join(root, 'plans', 'milestone.md'), '# Milestone 1\n\n## Next Steps\n\n- [ ] Build UI\n', 'utf8');

    const preview = previewProjectScope(root);
    const paths = preview.availableDocs.map((d) => d.relativePath);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('CHANGELOG.md'));
    assert.ok(paths.includes('docs/specs/api.md'));
    assert.equal(paths.includes('docs/node_modules/ignored.md'), false);
    assert.ok(paths.includes('adr/001-sqlite.md'));
    assert.ok(paths.includes('plans/milestone.md'));

    const readmeDoc = preview.availableDocs.find((d) => d.relativePath === 'README.md');
    assert.ok(readmeDoc);
    assert.deepEqual(
      readmeDoc.headings.map((h) => h.title),
      ['Sample App', 'Status', 'TODO'],
    );
  });

  it('parses Markdown checkboxes, mapped sections, and flags unclosed code fences as half-write', () => {
    const root = makeTemp('td-proj-parse-');
    writeFileSync(
      join(root, 'README.md'),
      [
        '# Demo Project',
        '',
        'A concise description.',
        '',
        '## Current Status',
        '- Core engine ready',
        '- [x] Write parser',
        '- [ ] Write diff viewer',
        '',
        '## Custom Risks',
        '- Watch out for Windows file locks',
      ].join('\n'),
      'utf8',
    );

    const scope = {
      allowedPaths: ['README.md'],
      manualMappings: [{ relativePath: 'README.md', sectionHeading: 'Custom Risks', role: 'stop_points' }],
      allowGit: false,
      allowRetainHistory: true,
    };

    const read = readProjectScopeDoubleCheck(root, root, scope);
    assert.equal(read.ok, true);
    const overview = analyzeProjectBatch(read.batch, 'Demo');
    assert.equal(overview.checklistTotal, 2);
    assert.equal(overview.checklistDone, 1);
    assert.equal(overview.checklists[1].checked, false);
    assert.equal(overview.checklists[1].text, 'Write diff viewer');

    // Manual mapping + auto-detected status section
    assert.ok(overview.mappedSections.some((m) => m.role === 'stop_points' && !m.autoDetected && m.sectionTitle === 'Custom Risks'));
    assert.ok(overview.mappedSections.some((m) => m.role === 'status' && m.autoDetected && m.sectionTitle === 'Current Status'));

    // Unclosed code fence must abort double-read cleanly (half-write protection)
    writeFileSync(join(root, 'README.md'), '# Broken\n\n```ts\nconst x = 1;\n', 'utf8');
    const badRead = readProjectScopeDoubleCheck(root, root, scope);
    assert.equal(badRead.ok, false);
    assert.match(badRead.reason, /half_write_unclosed_fence/);

    // Direct parser test for checkbox fields
    const parsed = parseMarkdownDocument('- [x] Done item\n- [ ] Open item\n- Plain bullet\n');
    assert.equal(parsed.sections[0].bullets[0].checkbox, 'checked');
    assert.equal(parsed.sections[0].bullets[1].checkbox, 'unchecked');
    assert.equal(parsed.sections[0].bullets[2].checkbox, null);
  });

  it('computes accurate line-by-line unified diff hunks and handles edge cases', () => {
    // Identical
    const same = computeUnifiedLineDiff('a\nb\nc\n', 'a\nb\nc\n');
    assert.equal(same.addedLines, 0);
    assert.equal(same.removedLines, 0);
    assert.equal(same.hunks.length, 0);

    // Empty inputs
    const empty = computeUnifiedLineDiff('', '');
    assert.equal(empty.hunks.length, 0);

    // Real modification with context
    const before = ['line 1', 'line 2', 'line 3', 'old line 4', 'line 5', 'line 6'].join('\n');
    const after = ['line 1', 'line 2', 'line 3', 'new line 4', 'added line 4b', 'line 5', 'line 6'].join('\n');
    const diff = computeUnifiedLineDiff(before, after, 1);
    assert.equal(diff.addedLines, 2);
    assert.equal(diff.removedLines, 1);
    assert.equal(diff.hunks.length, 1);
    const types = diff.hunks[0].lines.map((l) => l.type);
    assert.deepEqual(types, ['context', 'del', 'add', 'add', 'context']);
    assert.equal(diff.hunks[0].lines[1].oldLine, 4);
    assert.equal(diff.hunks[0].lines[2].newLine, 4);
    assert.equal(diff.hunks[0].lines[3].newLine, 5);

    // Oversized file truncation guard
    const hugeA = Array.from({ length: 2600 }, (_, i) => `row-${i}`).join('\n');
    const hugeB = Array.from({ length: 2600 }, (_, i) => (i === 10 ? 'changed-10' : `row-${i}`)).join('\n');
    const hugeDiff = computeUnifiedLineDiff(hugeA, hugeB);
    assert.equal(hugeDiff.truncated, true);
    assert.equal(hugeDiff.addedLines, 1);
    assert.equal(hugeDiff.removedLines, 1);

    // CRLF-only SHA change surfaces a clear explanation note instead of blank card
    const crlfDiff = buildSnapshotDiff({
      beforeSnapshot: {
        id: 1,
        workspaceId: 'ws-1',
        authGeneration: 1,
        fingerprint: 'a',
        via: 'start',
        evaluatorVersion: 'v1',
        createdAt: '2026-01-01T00:00:00Z',
        worktree: { isGitRepo: false, gitAvailable: true, worktreeRoot: null, gitDir: null, head: null, branch: null, detached: false, upstreamRef: null, aheadCount: null, behindCount: null, dirty: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictedCount: 0, dirtyFiles: [], dirtyFilesTruncated: false, statusDigest: 'none', error: null },
        overview: { projectName: 'X', analyzedAt: '2026-01-01T00:00:00Z', trackedFiles: [], docs: [], checklists: [], mappedSections: [], gaps: [], checklistTotal: 0, checklistDone: 0, hasErrors: false },
        sourceDigests: { 'README.md': 'sha-lf' },
      },
      afterSnapshot: {
        id: 2,
        workspaceId: 'ws-1',
        authGeneration: 1,
        fingerprint: 'b',
        via: 'manual',
        evaluatorVersion: 'v1',
        createdAt: '2026-01-01T00:01:00Z',
        worktree: { isGitRepo: false, gitAvailable: true, worktreeRoot: null, gitDir: null, head: null, branch: null, detached: false, upstreamRef: null, aheadCount: null, behindCount: null, dirty: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictedCount: 0, dirtyFiles: [], dirtyFilesTruncated: false, statusDigest: 'none', error: null },
        overview: { projectName: 'X', analyzedAt: '2026-01-01T00:01:00Z', trackedFiles: [], docs: [], checklists: [], mappedSections: [], gaps: [], checklistTotal: 0, checklistDone: 0, hasErrors: false },
        sourceDigests: { 'README.md': 'sha-crlf' },
      },
      beforeBlobs: { 'README.md': 'a\nb\n' },
      afterBlobs: { 'README.md': 'a\r\nb\r\n' },
    });
    assert.equal(crlfDiff.modifiedCount, 1);
    assert.equal(crlfDiff.files[0].hunks.length, 0);
    assert.match(crlfDiff.files[0].note ?? '', /换行符/);
  });

  it('renderer confirm & prompt dialogs preserve returnValue after wireDialogCloseButtons', async () => {
    class MockEl extends EventTarget {
      constructor(id = '') {
        super();
        this.id = id;
        this.textContent = '';
        this.innerHTML = '';
        this.className = '';
        this.value = '';
        this.open = false;
        this.returnValue = '';
      }
      focus() {}
      select() {}
      closest() { return null; }
      showModal() { this.open = true; }
      close(val = '') {
        this.open = false;
        this.returnValue = val;
        this.dispatchEvent(new Event('close'));
      }
    }

    const confirmDialog = new MockEl('confirmDialog');
    const promptDialog = new MockEl('promptDialog');
    const promptInput = new MockEl('promptInput');
    const promptCancelBtn = new MockEl('promptCancelBtn');
    const byId = new Map([
      ['confirmDialog', confirmDialog],
      ['confirmTitle', new MockEl('confirmTitle')],
      ['confirmBody', new MockEl('confirmBody')],
      ['confirmOkBtn', new MockEl('confirmOkBtn')],
      ['confirmCancelBtn', new MockEl('confirmCancelBtn')],
      ['promptDialog', promptDialog],
      ['promptTitle', new MockEl('promptTitle')],
      ['promptLabel', new MockEl('promptLabel')],
      ['promptInput', promptInput],
      ['promptCancelBtn', promptCancelBtn],
    ]);

    const prevDocument = globalThis.document;
    globalThis.document = {
      getElementById: (id) => byId.get(id) ?? null,
      querySelectorAll: (sel) => (sel === 'dialog' ? [confirmDialog, promptDialog] : []),
    };

    try {
      wireDialogCloseButtons();

      const confirmPromise = askConfirm({ title: '移出项目', message: '确认移出？' });
      confirmDialog.close('confirm');
      assert.equal(await confirmPromise, true, 'askConfirm must return true when confirmed');

      const cancelPromise = askConfirm({ title: '移出项目', message: '确认移出？' });
      cancelPromise.catch(() => {});
      confirmDialog.close('cancel');
      assert.equal(await cancelPromise, false, 'askConfirm must return false when canceled');

      const promptPromise = askPromptText({ title: '重命名', label: '名称', initialValue: 'Old' });
      promptInput.value = '  New Name  ';
      promptDialog.close('ok');
      assert.equal(await promptPromise, 'New Name', 'askPromptText must return trimmed value when submitted');

      const promptCancelPromise = askPromptText({ title: '重命名', label: '名称', initialValue: 'Old' });
      promptCancelBtn.dispatchEvent(new Event('click'));
      assert.equal(await promptCancelPromise, null, 'askPromptText must return null when canceled');
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  });

  it('generates structured Handoff Brief Markdown highlighting revisit decisions & unresolved fails', () => {
    const md = buildProjectHandoffBrief({
      workspace: {
        workspaceId: 'ws-1',
        label: 'Alpha',
        rootPath: 'E:\\Alpha',
        realRootPath: 'E:\\Alpha',
        authGeneration: 1,
        pinned: true,
        paused: false,
        notificationsEnabled: true,
        pollIntervalMs: null,
        projectScope: { allowedPaths: ['README.md'], manualMappings: [], allowGit: true, allowRetainHistory: true },
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        lastSignalAt: null,
        lastSuccessCheckAt: '2026-01-01T00:00:00Z',
        lastSnapshotAt: '2026-01-01T00:00:00Z',
        lastCheckState: 'readable',
        lastCheckReason: null,
        lastWorktree: {
          isGitRepo: true,
          gitAvailable: true,
          worktreeRoot: 'E:\\Alpha',
          gitDir: 'E:\\Alpha\\.git',
          head: '1234567890abcdef1234567890abcdef12345678',
          branch: 'main',
          detached: false,
          upstreamRef: 'origin/main',
          aheadCount: 1,
          behindCount: 0,
          dirty: true,
          stagedCount: 0,
          unstagedCount: 1,
          untrackedCount: 0,
          conflictedCount: 0,
          dirtyFiles: [{ path: 'src/core.ts', code: ' M', status: 'unstaged' }],
          dirtyFilesTruncated: false,
          statusDigest: 'abc',
          error: null,
        },
      },
      latestSnapshot: null,
      recentDiff: null,
      commits: [
        {
          oid: '1234567890abcdef1234567890abcdef12345678',
          shortOid: '1234567',
          parents: [],
          authoredAt: '2026-01-01T00:00:00Z',
          authorName: 'Dev',
          subject: 'feat: initial core',
        },
      ],
      tasks: [
        {
          taskId: 't1',
          workspaceId: 'ws-1',
          title: 'Fix edge case',
          description: 'Handle empty input',
          status: 'blocked',
          priority: 'high',
          branchName: 'main',
          commitOid: '1234567',
          sourceFile: null,
          sourceLine: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      decisions: [
        {
          decisionId: 'd1',
          workspaceId: 'ws-1',
          title: 'Use SQLite DELETE mode',
          rationale: 'Avoid WAL sidecar issues on backup copy',
          alternativesRejected: 'WAL mode without checkpointing',
          constraints: 'Single writer only',
          status: 'needs_revisit',
          linkedFiles: ['src/core.ts'],
          linkedCommit: '1234567',
          baselineDigests: { 'src/core.ts': 'old' },
          revisitReason: '关联文件已变更：src/core.ts',
          revisitSnapshotId: 2,
          changedLinkedFiles: ['src/core.ts'],
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      runs: [
        {
          runId: 'r1',
          workspaceId: 'ws-1',
          title: 'Symlink escape check',
          verdict: 'fail',
          command: 'npm test',
          commitOid: '1234567',
          branchName: 'main',
          artifactRef: 'local',
          outputExcerpt: 'AssertionError: symlink allowed',
          conclusion: 'Blocked release',
          isCounterexample: true,
          relatedDecisionId: 'd1',
          resolvedByRunId: null,
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      worktrees: [
        {
          adminId: 'main',
          path: 'E:/alpha',
          exists: true,
          isMain: true,
          isCurrent: true,
          branch: 'main',
          headOid: '1234567890abcdef',
          shortHead: '1234567',
          detached: false,
          locked: false,
          dirty: true,
          stagedCount: 0,
          unstagedCount: 1,
          untrackedCount: 0,
          aheadOfMain: 0,
          behindMain: 0,
          note: null,
        },
        {
          adminId: 'wt-exp',
          path: 'E:/alpha-exp',
          exists: true,
          isMain: false,
          isCurrent: false,
          branch: 'feat/exp',
          headOid: 'fedcba9876543210',
          shortHead: 'fedcba9',
          detached: false,
          locked: false,
          dirty: false,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          aheadOfMain: 2,
          behindMain: 0,
          note: null,
        },
      ],
    });

    assert.match(md, /# Alpha — 工程交接简报/);
    assert.match(md, /`src\/core\.ts`/);
    assert.match(md, /\[阻塞\]\*\* Fix edge case/);
    assert.match(md, /关联文件已变更，建议重审的决策/);
    assert.match(md, /Use SQLite DELETE mode/);
    assert.match(md, /WAL mode without checkpointing/);
    assert.match(md, /未解决的失败反证/);
    assert.match(md, /Symlink escape check/);
    assert.match(md, /## 关联 Git Worktrees/);
    assert.match(md, /`feat\/exp`/);
    assert.match(md, /`1234567` feat: initial core/);
  });

  it('G & B fixtures: buildSnapshotDiff separates removed/excluded/unreadable/ambiguous and handoff rejects invalid follow-up links', () => {
    const emptyWt = {
      isGitRepo: false,
      gitAvailable: false,
      worktreeRoot: null,
      gitDir: null,
      head: null,
      branch: null,
      detached: false,
      upstreamRef: null,
      aheadCount: null,
      behindCount: null,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      dirtyFiles: [],
      dirtyFilesTruncated: false,
      statusDigest: 'none',
      error: null,
    };

    const beforeSnap = {
      id: 1,
      workspaceId: 'ws-1',
      authGeneration: 1,
      fingerprint: 'fp1',
      via: 'start',
      evaluatorVersion: 'v1-universal',
      createdAt: '2026-01-01T00:00:00Z',
      worktree: emptyWt,
      overview: {
        projectName: 'Fix',
        analyzedAt: '2026-01-01T00:00:00Z',
        trackedFiles: [
          { relativePath: 'oversize.md', exists: true, readable: true, sha256: 'h1', sizeBytes: 524288, errorCode: null, errorMessage: null },
          { relativePath: 'excluded.md', exists: true, readable: true, sha256: 'h2', sizeBytes: 10, errorCode: null, errorMessage: null },
          { relativePath: 'deleted.md', exists: true, readable: true, sha256: 'h3', sizeBytes: 10, errorCode: null, errorMessage: null },
        ],
        docs: [],
        checklists: [],
        mappedSections: [],
        gaps: [],
        checklistTotal: 0,
        checklistDone: 0,
        hasErrors: false,
      },
      sourceDigests: { 'oversize.md': 'h1', 'excluded.md': 'h2', 'deleted.md': 'h3' },
    };

    const afterSnap = {
      ...beforeSnap,
      id: 2,
      fingerprint: 'fp2',
      overview: {
        ...beforeSnap.overview,
        trackedFiles: [
          { relativePath: 'oversize.md', exists: true, readable: false, sha256: null, sizeBytes: 524289, errorCode: 'file_too_large', errorMessage: 'file_too_large' },
          { relativePath: 'deleted.md', exists: false, readable: false, sha256: null, sizeBytes: null, errorCode: 'file_missing', errorMessage: 'missing' },
        ],
      },
      sourceDigests: { 'oversize.md': null, 'deleted.md': null },
    };

    const diff = buildSnapshotDiff({
      beforeSnapshot: beforeSnap,
      afterSnapshot: afterSnap,
      beforeBlobs: { 'deleted.md': '# gone\n' },
      afterBlobs: {},
    });
    assert.equal(diff.removedCount, 1);
    assert.equal(diff.unreadableCount, 1);
    assert.equal(diff.excludedCount, 1);
    assert.equal(diff.ambiguousCount, 0);
    assert.equal(diff.files.find((f) => f.relativePath === 'deleted.md').changeType, 'removed');
    assert.equal(diff.files.find((f) => f.relativePath === 'oversize.md').changeType, 'unreadable');
    assert.equal(diff.files.find((f) => f.relativePath === 'excluded.md').changeType, 'excluded');

    // Ambiguous legacy snapshot lacking trackedFiles metadata must NOT count as removed
    const ambiguousAfter = {
      ...beforeSnap,
      id: 3,
      overview: { ...beforeSnap.overview, trackedFiles: [] },
      sourceDigests: { 'oversize.md': null },
    };
    const ambDiff = buildSnapshotDiff({
      beforeSnapshot: beforeSnap,
      afterSnapshot: ambiguousAfter,
      beforeBlobs: {},
      afterBlobs: {},
    });
    assert.equal(ambDiff.removedCount, 0);
    assert.equal(ambDiff.ambiguousCount, 3);

    // Handoff brief must ignore dangling / non-pass / cross-workspace resolvedByRunId
    const brief = buildProjectHandoffBrief({
      workspace: {
        workspaceId: 'ws-1',
        label: 'Fix',
        rootPath: 'E:\\fix',
        realRootPath: 'E:\\fix',
        authGeneration: 1,
        pinned: false,
        paused: false,
        notificationsEnabled: true,
        pollIntervalMs: null,
        projectScope: { allowedPaths: ['deleted.md'], manualMappings: [], allowGit: false, allowRetainHistory: true },
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        lastSignalAt: null,
        lastSuccessCheckAt: null,
        lastSnapshotAt: null,
        lastCheckState: 'readable',
        lastCheckReason: null,
        lastWorktree: null,
      },
      latestSnapshot: afterSnap,
      recentDiff: diff,
      commits: [],
      tasks: [],
      decisions: [],
      runs: [
        {
          runId: 'r-fail-dangling',
          workspaceId: 'ws-1',
          title: 'Dangling ref fail',
          verdict: 'fail',
          command: 'npm test',
          commitOid: null,
          branchName: null,
          artifactRef: '',
          outputExcerpt: '',
          conclusion: 'Must remain unresolved',
          isCounterexample: true,
          relatedDecisionId: null,
          resolvedByRunId: 'deleted-pass-id',
          createdAt: '2026-01-01T00:00:00Z',
        },
        {
          runId: 'r-partial',
          workspaceId: 'ws-1',
          title: 'Partial run',
          verdict: 'partial',
          command: '',
          commitOid: null,
          branchName: null,
          artifactRef: '',
          outputExcerpt: '',
          conclusion: '',
          isCounterexample: false,
          relatedDecisionId: null,
          resolvedByRunId: null,
          createdAt: '2026-01-02T00:00:00Z',
        },
        {
          runId: 'r-fail-partial',
          workspaceId: 'ws-1',
          title: 'Linked to partial',
          verdict: 'fail',
          command: '',
          commitOid: null,
          branchName: null,
          artifactRef: '',
          outputExcerpt: '',
          conclusion: 'Partial cannot resolve fail',
          isCounterexample: true,
          relatedDecisionId: null,
          resolvedByRunId: 'r-partial',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    assert.match(brief, /移出范围 1/);
    assert.match(brief, /不可读 1/);
    assert.match(brief, /Dangling ref fail/);
    assert.match(brief, /Linked to partial/);
    assert.doesNotMatch(brief, /已有后续通过验证/);
  });
});
