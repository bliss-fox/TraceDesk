import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * Minimal, dependency-free DOM harness for testing compiled renderer modules (`app.js`,
 * `inspect-modals.js`, `settings-modal.js`) under delayed/out-of-order IPC timing.
 */
class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  syncFromString(cls) {
    this.set = new Set(String(cls || '').split(/\s+/).filter(Boolean));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) {
    return this.set.has(name);
  }
  toString() {
    return [...this.set].join(' ');
  }
}

class FakeElement {
  constructor(tagName, id = '', attrs = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.attrs = { ...attrs };
    this.dataset = {};
    this.classList = new FakeClassList(this);
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.checked = false;
    this.tabIndex = 0;
    this._innerHTML = '';
    this._textContent = '';
    this.returnValue = '';

    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'id') this.id = v;
      else if (k === 'class') this.classList.syncFromString(v);
      else if (k === 'value') this.value = v;
      else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }
  }

  get className() {
    return this.classList.toString();
  }
  set className(v) {
    this.classList.syncFromString(v);
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.children = [];
    this._innerHTML = '';
    this._textContent = String(v ?? '');
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(html) {
    this._innerHTML = String(html ?? '');
    this._textContent = this._innerHTML.replace(/<[^>]+>/g, '');
    this.children = [];
    parseSimpleHtmlInto(this, this._innerHTML);
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'id') this.id = String(v);
    else if (k === 'class') this.classList.syncFromString(v);
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  addEventListener(type, fn, opts) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
  }
  dispatchEvent(evt) {
    const list = [...(this.listeners.get(evt.type) ?? [])];
    for (const entry of list) {
      if (entry.once) {
        this.listeners.set(
          evt.type,
          (this.listeners.get(evt.type) ?? []).filter((e) => e !== entry),
        );
      }
      entry.fn(evt);
    }
  }
  click() {
    this.dispatchEvent({ type: 'click', target: this, preventDefault() {} });
  }
  focus() {}
  select() {}
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close(val) {
    if (val !== undefined) this.returnValue = String(val);
    this.open = false;
    this.dispatchEvent({ type: 'close', target: this });
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSimpleSelector(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (parts.some((p) => matchesCompoundSelector(ch, p))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el, sel) {
  let rem = sel.trim();
  if (!rem) return false;
  if (rem.includes(':not(.hidden)')) {
    if (el.classList.contains('hidden')) return false;
    rem = rem.replace(':not(.hidden)', '');
  }
  if (rem.includes(':checked')) {
    if (!el.checked) return false;
    rem = rem.replace(':checked', '');
  }
  const attrMatches = [...rem.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const key = m[1];
    const expected = m[2];
    const actual = key in el.attrs ? el.attrs[key] : null;
    if (expected === undefined) {
      if (actual === null) return false;
    } else if (actual !== expected) {
      return false;
    }
    rem = rem.replace(m[0], '');
  }
  const idMatch = rem.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rem = rem.replace(idMatch[0], '');
  }
  const clsMatches = [...rem.matchAll(/\.([A-Za-z0-9_-]+)/g)];
  for (const m of clsMatches) {
    if (!el.classList.contains(m[1])) return false;
    rem = rem.replace(m[0], '');
  }
  const tag = rem.trim();
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  return true;
}

function matchesCompoundSelector(el, sel) {
  const tokens = sel.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
  if (tokens.length === 1) return true;
  let anc = el.parentNode;
  let idx = tokens.length - 2;
  while (anc && idx >= 0) {
    if (matchesSimpleSelector(anc, tokens[idx])) idx--;
    anc = anc.parentNode;
  }
  return idx < 0;
}

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'path']);
function parseSimpleHtmlInto(root, html) {
  const stack = [root];
  const tokenRe = /<\/?([A-Za-z0-9-]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(html))) {
    if (m[3] !== undefined) {
      const top = stack[stack.length - 1];
      top._textContent += m[3];
      continue;
    }
    const isClose = m[0].startsWith('</');
    const tag = m[1].toLowerCase();
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = {};
    const attrStr = m[2] || '';
    const attrRe = /([A-Za-z0-9_:-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr))) {
      attrs[am[1]] = am[2] ?? '';
    }
    const el = new FakeElement(tag, attrs.id || '', attrs);
    if ('checked' in attrs) el.checked = true;
    if ('hidden' in attrs) el.hidden = true;
    stack[stack.length - 1].appendChild(el);
    if (!VOID_TAGS.has(tag) && !attrStr.trim().endsWith('/')) {
      stack.push(el);
    }
  }
  // Initialize <select> values from selected <option>
  const initSelects = (node) => {
    if (node.tagName === 'SELECT') {
      const opts = node.querySelectorAll('option');
      const sel = opts.find((o) => 'selected' in o.attrs) ?? opts[0];
      if (sel) node.value = sel.attrs.value ?? sel.textContent;
    }
    for (const ch of node.children) initSelects(ch);
  };
  initSelects(root);
}

function createFakeDomEnvironment() {
  const body = new FakeElement('body');
  body.innerHTML = `
    <span id="workerBadge"></span>
    <button id="btnBrandHome"></button>
    <button id="btnNavDashboard"></button>
    <span id="totalProjectsPill">0</span>
    <button id="btnGlobalSearch"></button>
    <button id="btnAddProject"></button>
    <button id="btnOpenSettings"></button>
    <div id="globalBanner" class="banner hidden"></div>
    <input id="sidebarSearch" type="search">
    <div id="workspaceList"></div>
    <section id="dashboardView"></section>
    <section id="projectView" class="hidden">
      <div id="projectHeader"></div>
      <div id="projectTablist">
        <button id="ptab-btn-overview" role="tab" data-tab="overview" aria-selected="true"></button>
        <button id="ptab-btn-diff" role="tab" data-tab="diff" aria-selected="false"></button>
        <button id="ptab-btn-tasks" role="tab" data-tab="tasks" aria-selected="false"></button>
        <button id="ptab-btn-memory" role="tab" data-tab="memory" aria-selected="false"></button>
        <button id="ptab-btn-scope" role="tab" data-tab="scope" aria-selected="false"></button>
      </div>
      <div id="panel-overview"></div>
      <div id="panel-diff" hidden></div>
      <div id="panel-tasks" hidden></div>
      <div id="panel-memory" hidden></div>
      <div id="panel-scope" hidden></div>
    </section>
    <dialog id="searchDialog"><div id="searchBody"></div></dialog>
    <dialog id="evidenceDialog"><h1 id="evidenceTitle"></h1><div id="evidenceBody"></div></dialog>
    <dialog id="gitDiffDialog"><h1 id="gitDiffTitle"></h1><div id="gitDiffBody"></div></dialog>
    <dialog id="confirmDialog"><h1 id="confirmTitle"></h1><div id="confirmBody"></div><button id="confirmCancelBtn"></button><button id="confirmOkBtn"></button></dialog>
    <dialog id="promptDialog"><h1 id="promptTitle"></h1><form id="promptForm"><label id="promptLabel"></label><input id="promptInput"><button id="promptCancelBtn"></button></form></dialog>
  `;

  const winListeners = new Map();
  const fakeWindow = {
    __TRACEDESC_NO_AUTOBOOT__: true,
    setTimeout,
    clearTimeout,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const fakeDocument = {
    documentElement: { dataset: {}, removeAttribute() {} },
    activeElement: null,
    getElementById(id) {
      return body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  return { fakeWindow, fakeDocument, body };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSummary(id, label) {
  const snap = {
    id: 1,
    workspaceId: id,
    authGeneration: 1,
    fingerprint: `fp-${id}`,
    via: 'start',
    evaluatorVersion: 'v1-universal',
    createdAt: '2026-01-01T00:00:00Z',
    worktree: {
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
    },
    overview: {
      projectName: label,
      analyzedAt: '2026-01-01T00:00:00Z',
      trackedFiles: [],
      docs: [{ relativePath: 'README.md', title: label, lineCount: 5, sizeBytes: 40, sha256: 'abc', headings: [], checklistTotal: 0, checklistDone: 0, excerpt: 'hi' }],
      checklists: [],
      mappedSections: [],
      gaps: [],
      checklistTotal: 0,
      checklistDone: 0,
      hasErrors: false,
    },
    sourceDigests: { 'README.md': 'abc' },
  };
  return {
    workspace: {
      workspaceId: id,
      label,
      rootPath: `E:\\${id}`,
      realRootPath: `E:\\${id}`,
      authGeneration: 1,
      pinned: false,
      paused: false,
      notificationsEnabled: true,
      pollIntervalMs: null,
      projectScope: { allowedPaths: ['README.md'], manualMappings: [], allowGit: false, allowRetainHistory: true },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastSignalAt: null,
      lastSuccessCheckAt: '2026-01-01T00:00:00Z',
      lastSnapshotAt: '2026-01-01T00:00:00Z',
      lastCheckState: 'readable',
      lastCheckReason: null,
      lastWorktree: null,
    },
    latestSnapshot: snap,
    snapshotCount: 2,
    openTaskCount: 0,
    inProgressTaskCount: 0,
    blockedTaskCount: 0,
    totalTaskCount: 0,
    activeDecisionCount: 0,
    revisitDecisionCount: 0,
    unresolvedFailCount: 0,
    totalRunCount: 0,
    latestRun: null,
    legacyArchivedCandidateCount: 0,
    legacyArchivedRunCount: 0,
    legacyArchivedFailCount: 0,
    legacyArchivedBlockedCount: 0,
    legacyArchivedUnverifiedCount: 0,
    needsAttention: false,
  };
}

function makeDiffResult(label, filePath = 'README.md') {
  return {
    beforeSnapshotId: 1,
    afterSnapshotId: 2,
    comparingWithLive: false,
    beforeLabel: `快照 #1 (${label})`,
    afterLabel: `快照 #2 (${label})`,
    beforeHead: null,
    afterHead: null,
    beforeBranch: null,
    afterBranch: null,
    addedCount: 0,
    modifiedCount: 1,
    removedCount: 0,
    excludedCount: 0,
    unreadableCount: 0,
    ambiguousCount: 0,
    files: [
      {
        relativePath: filePath,
        changeType: 'modified',
        beforeSha256: 'aaa',
        afterSha256: 'bbb',
        addedLines: 1,
        removedLines: 0,
        truncated: false,
        note: null,
        hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 2, lines: [{ type: 'add', oldLine: null, newLine: 2, text: label }] }],
      },
    ],
  };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

describe('Renderer async isolation guards (D), evidence modal (F), and search scope UI (H)', () => {
  it('D1: delayed comparison in A released after switching to B tasks tab cannot hijack task creation', async () => {
    createFakeDomEnvironment();
    const { createWorkbenchController } = await import('../dist/renderer/app.js');

    const sumA = makeSummary('ws-A', 'Project A');
    const sumB = makeSummary('ws-B', 'Project B');
    const diffPendingA = deferred();
    const createdTasks = [];

    const mockApi = {
      getState: async () => ({
        runtime: {
          appVersion: '1.3.0',
          electronVersion: '45.8.2',
          nodeVersion: '24.20.0',
          chromeVersion: null,
          sqliteVersion: '3.49.0',
          journalMode: 'delete',
          dbSizeBytes: 1024,
          schemaVersion: 5,
          mainPid: 1,
          workerPid: 2,
          workerState: 'ready',
          workerRestartCount: 0,
          workerLastError: null,
          windowOpen: true,
          backup: { verified: false, lastVerifiedAt: null, lastBackupPath: null, lastManifestPath: null, lastBackupSha256: null },
          preferences: { defaultPollIntervalMs: 60000, desktopNotificationsEnabled: true, theme: 'system' },
        },
        workspaces: [sumA, sumB],
        attentionFeed: [],
      }),
      onStateUpdated: () => () => {},
      onNavigate: () => () => {},
      listSnapshots: async (wsId) => [
        { ...makeSummary(wsId, wsId).latestSnapshot, id: 1 },
        { ...makeSummary(wsId, wsId).latestSnapshot, id: 2 },
      ],
      listChecks: async () => [],
      listTasks: async () => [],
      listDecisions: async () => [],
      listRuns: async () => [],
      listRunLinkRepairs: async () => [],
      listLegacyArchive: async () => ({ candidates: [], runs: [] }),
      getRepoGitOverview: async () => ({
        isGitRepo: false,
        gitAuthorized: false,
        mainlineBranch: null,
        worktrees: [],
        uncheckedOutBranches: [],
        commits: [],
        commitsTruncated: false,
        shallow: false,
        error: null,
      }),
      diffSnapshots: async (input) => {
        if (input.workspaceId === 'ws-A') return diffPendingA.promise;
        return makeDiffResult('B');
      },
      createTask: async (input) => {
        createdTasks.push(input);
        return { taskId: 't-new', ...input, description: '', status: 'open', priority: 'normal', branchName: null, commitOid: null, sourceFile: null, sourceLine: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
      },
    };

    const ctrl = createWorkbenchController({ api: mockApi });
    await ctrl.bootstrap();

    // Select A and start delayed comparison on diff tab
    await ctrl.selectWorkspace('ws-A');
    const diffTabPromise = ctrl.selectTab('diff');
    await flush();

    // Switch to B and open B's tasks tab while A's comparison is still in flight
    await ctrl.selectWorkspace('ws-B');
    await ctrl.selectTab('tasks');
    await flush();

    // Now release A's delayed comparison response!
    diffPendingA.resolve(makeDiffResult('STALE-A'));
    await diffTabPromise;
    await flush();

    // Submit a new task in B's tasks panel
    const taskTitle = document.getElementById('taskTitle');
    assert.ok(taskTitle, 'B tasks form must still be rendered');
    taskTitle.value = 'Task meant strictly for B';
    const taskForm = document.getElementById('createTaskForm');
    taskForm.dispatchEvent({ type: 'submit', target: taskForm, preventDefault() {} });
    await flush();

    assert.equal(createdTasks.length, 1);
    assert.equal(createdTasks[0].workspaceId, 'ws-B', 'Task MUST only enter B, never A');
    assert.equal(createdTasks[0].title, 'Task meant strictly for B');
  });

  it('D2: A -> B -> A switch drops earlier A response AND reversed requests within A keep only the newest response', async () => {
    createFakeDomEnvironment();
    const { createWorkbenchController } = await import('../dist/renderer/app.js');

    const sumA = makeSummary('ws-A', 'Project A');
    const sumB = makeSummary('ws-B', 'Project B');
    const diffQueueA = [deferred(), deferred(), deferred()];
    let diffCallA = 0;

    const mockApi = {
      getState: async () => ({
        runtime: {
          appVersion: '1.3.0',
          electronVersion: '45.8.2',
          nodeVersion: '24.20.0',
          chromeVersion: null,
          sqliteVersion: '3.49.0',
          journalMode: 'delete',
          dbSizeBytes: 1024,
          schemaVersion: 5,
          mainPid: 1,
          workerPid: 2,
          workerState: 'ready',
          workerRestartCount: 0,
          workerLastError: null,
          windowOpen: true,
          backup: { verified: false, lastVerifiedAt: null, lastBackupPath: null, lastManifestPath: null, lastBackupSha256: null },
          preferences: { defaultPollIntervalMs: 60000, desktopNotificationsEnabled: true, theme: 'system' },
        },
        workspaces: [sumA, sumB],
        attentionFeed: [],
      }),
      onStateUpdated: () => () => {},
      onNavigate: () => () => {},
      listSnapshots: async (wsId) => [
        { ...makeSummary(wsId, wsId).latestSnapshot, id: 1 },
        { ...makeSummary(wsId, wsId).latestSnapshot, id: 2 },
      ],
      listChecks: async () => [],
      listTasks: async () => [],
      listDecisions: async () => [],
      listRuns: async () => [],
      listRunLinkRepairs: async () => [],
      listLegacyArchive: async () => ({ candidates: [], runs: [] }),
      getRepoGitOverview: async () => ({
        isGitRepo: false,
        gitAuthorized: false,
        mainlineBranch: null,
        worktrees: [],
        uncheckedOutBranches: [],
        commits: [],
        commitsTruncated: false,
        shallow: false,
        error: null,
      }),
      diffSnapshots: async () => diffQueueA[diffCallA++].promise,
    };

    const ctrl = createWorkbenchController({ api: mockApi });
    await ctrl.bootstrap();

    // 1. A -> B -> A test: start request #0 in A, switch to B, switch back to A, start request #1
    await ctrl.selectWorkspace('ws-A');
    const pA0 = ctrl.selectTab('diff'); // fires diffQueueA[0]
    await flush();

    await ctrl.selectWorkspace('ws-B');
    await ctrl.selectWorkspace('ws-A');
    const pA1 = ctrl.selectTab('diff'); // fires diffQueueA[1]
    await flush();

    // Release request #1 (newer A session), then release request #0 (obsolete earlier A session)
    diffQueueA[1].resolve(makeDiffResult('NEW-SESSION-A'));
    await pA1;
    await flush();
    assert.equal(ctrl.getStateSnapshot().diffState.result.beforeLabel, '快照 #1 (NEW-SESSION-A)');

    diffQueueA[0].resolve(makeDiffResult('OBSOLETE-EARLIER-A'));
    await pA0;
    await flush();
    assert.equal(
      ctrl.getStateSnapshot().diffState.result.beforeLabel,
      '快照 #1 (NEW-SESSION-A)',
      'A -> B -> A obsolete response must be ignored even though selectedWorkspaceId is A again',
    );

    // 2. Reverse two requests within A on the same diff tab
    const runBtn = document.getElementById('btnRunDiff');
    assert.ok(runBtn);
    diffQueueA.push(deferred()); // index 3
    runBtn.click(); // fires diffQueueA[2] (older)
    await flush();
    const runBtn2 = document.getElementById('btnRunDiff');
    runBtn2.click(); // fires diffQueueA[3] (newer)
    await flush();

    // Resolve newer first, then older!
    diffQueueA[3].resolve(makeDiffResult('NEWER-WITHIN-A'));
    await flush();
    assert.equal(ctrl.getStateSnapshot().diffState.result.beforeLabel, '快照 #1 (NEWER-WITHIN-A)');

    diffQueueA[2].resolve(makeDiffResult('OLDER-WITHIN-A'));
    await flush();
    assert.equal(
      ctrl.getStateSnapshot().diffState.result.beforeLabel,
      '快照 #1 (NEWER-WITHIN-A)',
      'Reversed earlier request within A must be ignored',
    );
  });

  it('D3: guards delayed evidence, history, and confirmation dialog target recheck on workspace switch', async () => {
    createFakeDomEnvironment();
    const { createWorkbenchController } = await import('../dist/renderer/app.js');

    const sumA = makeSummary('ws-A', 'Project A');
    const sumB = makeSummary('ws-B', 'Project B');
    const pendingEv = deferred();
    const pendingConfirm = deferred();
    const openedModals = [];
    const deletedTasks = [];

    const mockApi = {
      getState: async () => ({
        runtime: {
          appVersion: '1.3.0',
          electronVersion: '45.8.2',
          nodeVersion: '24.20.0',
          chromeVersion: null,
          sqliteVersion: '3.49.0',
          journalMode: 'delete',
          dbSizeBytes: 1024,
          schemaVersion: 5,
          mainPid: 1,
          workerPid: 2,
          workerState: 'ready',
          workerRestartCount: 0,
          workerLastError: null,
          windowOpen: true,
          backup: { verified: false, lastVerifiedAt: null, lastBackupPath: null, lastManifestPath: null, lastBackupSha256: null },
          preferences: { defaultPollIntervalMs: 60000, desktopNotificationsEnabled: true, theme: 'system' },
        },
        workspaces: [sumA, sumB],
        attentionFeed: [],
      }),
      onStateUpdated: () => () => {},
      onNavigate: () => () => {},
      listSnapshots: async (wsId) => [{ ...makeSummary(wsId, wsId).latestSnapshot, id: 1 }],
      listChecks: async () => [],
      listTasks: async (wsId) => [
        {
          taskId: `task-${wsId}`,
          workspaceId: wsId,
          title: `Task ${wsId}`,
          description: '',
          status: 'open',
          priority: 'normal',
          branchName: null,
          commitOid: null,
          sourceFile: null,
          sourceLine: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      listDecisions: async () => [],
      listRuns: async () => [],
      listRunLinkRepairs: async () => [],
      listLegacyArchive: async () => ({ candidates: [], runs: [] }),
      getRepoGitOverview: async () => ({
        isGitRepo: false,
        gitAuthorized: false,
        mainlineBranch: null,
        worktrees: [],
        uncheckedOutBranches: [],
        commits: [],
        commitsTruncated: false,
        shallow: false,
        error: null,
      }),
      getEvidence: async () => pendingEv.promise,
      deleteTask: async (wsId, taskId) => {
        deletedTasks.push({ wsId, taskId });
        return { ok: true };
      },
    };

    const ctrl = createWorkbenchController({
      api: mockApi,
      confirmFn: () => pendingConfirm.promise,
      openEvidenceFn: (ev) => openedModals.push(ev),
    });
    await ctrl.bootstrap();

    // 1. Trigger evidence lookup in A, switch to B before it resolves
    await ctrl.selectWorkspace('ws-A');
    const evBtn = document.querySelector('#panel-overview [data-ev-rel="README.md"]');
    assert.ok(evBtn);
    evBtn.click();
    await flush();

    await ctrl.selectWorkspace('ws-B');
    pendingEv.resolve({
      workspaceId: 'ws-A',
      snapshotId: 1,
      snapshotCreatedAt: '2026-01-01T00:00:00Z',
      relativePath: 'README.md',
      locator: 'README.md',
      lineStart: 1,
      lineEnd: 5,
      snapshotSha256: 'abc',
      currentSha256: 'abc',
      changedSinceSnapshot: false,
      sourceKind: 'snapshot_blob',
      content: '# A',
      warning: null,
    });
    await flush();
    assert.equal(openedModals.length, 0, 'Obsolete evidence response for A must not open modal while viewing B');

    // 2. Open delete-task confirmation dialog in B, switch to A while dialog is open, then confirm!
    await ctrl.selectTab('tasks');
    const delBtn = document.querySelector('#panel-tasks .task-del-btn');
    assert.ok(delBtn);
    delBtn.click();
    await flush();

    await ctrl.selectWorkspace('ws-A');
    pendingConfirm.resolve(true);
    await flush();
    assert.equal(deletedTasks.length, 0, 'Workspace switch while confirmation dialog is open must abort deletion');
  });

  it('D4: guards delayed Git history and decision review lookup across workspace switches', async () => {
    createFakeDomEnvironment();
    const { createWorkbenchController } = await import('../dist/renderer/app.js');

    const sumA = makeSummary('ws-A', 'Project A');
    const sumB = makeSummary('ws-B', 'Project B');
    const pendingGitA = deferred();
    const pendingReviewA = deferred();

    const mockApi = {
      getState: async () => ({
        runtime: {
          appVersion: '1.3.0',
          electronVersion: '45.8.2',
          nodeVersion: '24.20.0',
          chromeVersion: null,
          sqliteVersion: '3.49.0',
          journalMode: 'delete',
          dbSizeBytes: 1024,
          schemaVersion: 5,
          mainPid: 1,
          workerPid: 2,
          workerState: 'ready',
          workerRestartCount: 0,
          workerLastError: null,
          windowOpen: true,
          backup: { verified: false, lastVerifiedAt: null, lastBackupPath: null, lastManifestPath: null, lastBackupSha256: null },
          preferences: { defaultPollIntervalMs: 60000, desktopNotificationsEnabled: true, theme: 'system' },
        },
        workspaces: [sumA, sumB],
        attentionFeed: [],
      }),
      onStateUpdated: () => () => {},
      onNavigate: () => () => {},
      listSnapshots: async (wsId) => [{ ...makeSummary(wsId, wsId).latestSnapshot, id: 1 }],
      listChecks: async () => [],
      listTasks: async () => [],
      listDecisions: async (wsId) =>
        wsId === 'ws-A'
          ? [
              {
                decisionId: 'dec-A',
                workspaceId: 'ws-A',
                title: 'Decision A',
                rationale: 'R',
                alternativesRejected: '',
                constraints: '',
                status: 'needs_revisit',
                linkedFiles: ['README.md'],
                linkedCommit: null,
                baselineDigests: { 'README.md': 'aaa' },
                baselineSnapshotIds: { 'README.md': 1 },
                revisitReason: 'changed',
                revisitSnapshotId: 2,
                revisitBaselineSnapshotIds: { 'README.md': 1 },
                revisitBaselineDigests: { 'README.md': 'aaa' },
                revisitTriggerDigests: { 'README.md': 'bbb' },
                changedLinkedFiles: ['README.md'],
                lastAcknowledgedAt: null,
                lastAcknowledgementReason: null,
                createdAt: '2026-01-01T00:00:00Z',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ]
          : [],
      listRuns: async () => [],
      listRunLinkRepairs: async () => [],
      listLegacyArchive: async () => ({ candidates: [], runs: [] }),
      getRepoGitOverview: async (wsId) => {
        if (wsId === 'ws-A') return pendingGitA.promise;
        return {
          isGitRepo: true,
          gitAuthorized: true,
          mainlineBranch: 'main-B',
          worktrees: [],
          uncheckedOutBranches: [],
          commits: [],
          commitsTruncated: false,
          shallow: false,
          error: null,
        };
      },
      getDecisionFileReview: async () => pendingReviewA.promise,
    };

    const ctrl = createWorkbenchController({ api: mockApi });
    await ctrl.bootstrap();

    // 1. Delayed Git history in A released after switching to B must not overwrite B's cachedGitOverview
    const selAPromise = ctrl.selectWorkspace('ws-A');
    await flush();
    await ctrl.selectWorkspace('ws-B');
    pendingGitA.resolve({
      isGitRepo: true,
      gitAuthorized: true,
      mainlineBranch: 'stale-main-A',
      worktrees: [],
      uncheckedOutBranches: [],
      commits: [],
      commitsTruncated: false,
      shallow: false,
      error: null,
    });
    await selAPromise;
    await flush();
    assert.equal(ctrl.getStateSnapshot().cachedGitOverview.mainlineBranch, 'main-B');

    // 2. Delayed decision review lookup in A released after switching to B must be discarded
    await ctrl.selectWorkspace('ws-A');
    await ctrl.selectTab('memory');
    const reviewBtn = document.querySelector('#panel-memory [data-dec-diff-path="README.md"]');
    assert.ok(reviewBtn);
    reviewBtn.click();
    await flush();

    await ctrl.selectWorkspace('ws-B');
    pendingReviewA.resolve({
      workspaceId: 'ws-A',
      decisionId: 'dec-A',
      decisionTitle: 'Decision A',
      decisionStatus: 'needs_revisit',
      relativePath: 'README.md',
      baselineSnapshotId: 1,
      triggerSnapshotId: 2,
      baselineSha256: 'aaa',
      triggerSha256: 'bbb',
      currentSha256: 'bbb',
      baselineTextAvailable: true,
      triggerTextAvailable: true,
      missingSides: [],
      reason: null,
      diff: makeDiffResult('STALE-REVIEW-A'),
      liveGitDirty: false,
    });
    await flush();
    assert.equal(ctrl.getStateSnapshot().selectedWorkspaceId, 'ws-B');
    assert.equal(ctrl.getStateSnapshot().diffState.reviewContext, null);
  });

  it('F & H UI: evidence modal refuses unverified live text and global search drops reversed hits & aligns scope copy', async () => {
    createFakeDomEnvironment();
    const { openEvidenceModal } = await import('../dist/renderer/settings-modal.js');
    const { openGlobalSearchModal } = await import('../dist/renderer/inspect-modals.js');

    // F UI: unavailable evidence view must show warning and never label as verified historical original
    openEvidenceModal(
      {
        workspaceId: 'ws-1',
        snapshotId: 1,
        snapshotCreatedAt: '2026-01-01T00:00:00Z',
        relativePath: 'big.md',
        locator: null,
        lineStart: null,
        lineEnd: null,
        snapshotSha256: null,
        currentSha256: 'newsha1234567890',
        changedSinceSnapshot: false,
        sourceKind: 'unavailable',
        unavailableReason: 'missing_snapshot_digest',
        content: null,
        warning: '该文件在快照生成时缺失、超限或不可读（快照无历史摘要），拒绝将现行文件内容当作历史原件。',
      },
      () => {},
      () => {},
    );
    const evBodyHtml = document.getElementById('evidenceBody').innerHTML;
    assert.match(evBodyHtml, /不可用（未核实原件）/);
    assert.match(evBodyHtml, /拒绝将现行文件内容当作历史原件/);
    assert.doesNotMatch(evBodyHtml, /现行文件（摘要一致）/);

    // H UI + D search reversal: global search modal aligns wording, drops reversed stale results, clears on close
    const req1 = deferred();
    const req2 = deferred();
    let callIdx = 0;
    openGlobalSearchModal({
      onSearch: async () => {
        callIdx++;
        if (callIdx === 1) return []; // initial empty query
        if (callIdx === 2) return req1.promise;
        return req2.promise;
      },
      onSelect: () => {},
    });
    await flush();
    const searchCountEl = document.getElementById('globalSearchCount');
    assert.doesNotMatch(searchCountEl.textContent, /全文/);

    const input = document.getElementById('globalSearchInput');
    assert.match(input.attrs.placeholder, /路径\/标题\/章节名\/摘要/);

    // Trigger two searches; resolve newer before older
    input.value = 'old';
    input.dispatchEvent({ type: 'input', target: input });
    await new Promise((r) => setTimeout(r, 110));
    input.value = 'new';
    input.dispatchEvent({ type: 'input', target: input });
    await new Promise((r) => setTimeout(r, 110));

    req2.resolve([
      {
        kind: 'doc',
        workspaceId: 'ws-1',
        workspaceLabel: 'W',
        targetTab: 'overview',
        itemId: 'new.md',
        title: 'Newest Hit',
        subtitle: 'new.md',
        snippet: 'match',
        badge: '跟踪文档',
        severity: 'normal',
        snapshotId: 1,
        relativePath: 'new.md',
        lineStart: 1,
      },
    ]);
    await flush();
    assert.match(document.getElementById('globalSearchResults').innerHTML, /Newest Hit/);

    req1.resolve([
      {
        kind: 'doc',
        workspaceId: 'ws-1',
        workspaceLabel: 'W',
        targetTab: 'overview',
        itemId: 'stale.md',
        title: 'Stale Hit',
        subtitle: 'stale.md',
        snippet: 'stale',
        badge: '跟踪文档',
        severity: 'normal',
        snapshotId: 1,
        relativePath: 'stale.md',
        lineStart: 1,
      },
    ]);
    await flush();
    assert.match(document.getElementById('globalSearchResults').innerHTML, /Newest Hit/);
    assert.doesNotMatch(document.getElementById('globalSearchResults').innerHTML, /Stale Hit/);

    // Closing dialog clears cached rendered hits
    document.getElementById('searchDialog').close('cancel');
    assert.equal(document.getElementById('globalSearchResults').innerHTML, '');
  });
});
