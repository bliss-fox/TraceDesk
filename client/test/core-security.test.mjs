import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  buildSafeGitEnv,
  inspectBoundedFileInScope,
  inspectRepoGitConfigSafety,
  readBoundedFileInScope,
  resolveGitAdminDirsPureNode,
  resolveSafeEntryInScope,
  ScopeSecurityError,
  validateAuthorizedRoot,
  verifyRootIntegrity,
} from '../dist/core/scope.js';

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

describe('Core filesystem & Git security boundaries', () => {
  it('rejects path traversal, absolute paths, NUL bytes, and oversized files', () => {
    const root = makeTemp('td-sec-fs-');
    writeFileSync(join(root, 'ok.md'), '# hello\n', 'utf8');
    writeFileSync(join(root, 'big.txt'), Buffer.alloc(1024, 65));

    const { rootPath, realRootPath } = validateAuthorizedRoot(root);
    assert.equal(readBoundedFileInScope(rootPath, realRootPath, 'ok.md').toString('utf8'), '# hello\n');

    for (const bad of ['../secret.txt', 'a/../../secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a\0b.md', '']) {
      assert.throws(
        () => inspectBoundedFileInScope(rootPath, realRootPath, bad),
        (err) => err instanceof ScopeSecurityError && err.code === 'path_traversal_rejected',
        `Expected traversal error for ${JSON.stringify(bad)}`,
      );
    }

    assert.throws(
      () => readBoundedFileInScope(rootPath, realRootPath, 'big.txt', 100),
      (err) => err instanceof ScopeSecurityError && err.code === 'file_too_large',
    );
  });

  it('rejects symlinks/junctions and hardlinks (nlink > 1) inside authorized root', () => {
    const root = makeTemp('td-sec-link-');
    const outside = makeTemp('td-sec-out-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'TOP_SECRET', 'utf8');

    const { rootPath, realRootPath } = validateAuthorizedRoot(root);

    // Hardlink test (works on same volume without admin privileges on Windows)
    const hardlinkPath = join(root, 'hardlinked.md');
    let hardlinkCreated = false;
    try {
      linkSync(secretFile, hardlinkPath);
      hardlinkCreated = true;
    } catch {
      // Cross-device link not supported if tmpdir spans volumes
    }
    if (hardlinkCreated) {
      assert.throws(
        () => readBoundedFileInScope(rootPath, realRootPath, 'hardlinked.md'),
        (err) => err instanceof ScopeSecurityError && err.code === 'hardlink_rejected',
      );
    }

    // Directory junction test (works without admin rights on Windows)
    const juncDir = join(root, 'linked-docs');
    let juncCreated = false;
    try {
      symlinkSync(outside, juncDir, process.platform === 'win32' ? 'junction' : 'dir');
      juncCreated = true;
    } catch {
      // ignore if restricted
    }
    if (juncCreated) {
      assert.throws(
        () => validateAuthorizedRoot(juncDir),
        (err) => err instanceof ScopeSecurityError && err.code === 'symlink_root_rejected',
      );
      assert.throws(
        () => readBoundedFileInScope(rootPath, realRootPath, 'linked-docs/secret.txt'),
        (err) => err instanceof ScopeSecurityError && err.code === 'symlink_or_junction_rejected',
      );
      assert.throws(
        () => resolveSafeEntryInScope(rootPath, realRootPath, 'linked-docs'),
        (err) => err instanceof ScopeSecurityError && err.code === 'symlink_or_junction_rejected',
      );
    }
  });

  it('detects root removal cleanly via verifyRootIntegrity', () => {
    const root = makeTemp('td-sec-rm-');
    const { rootPath, realRootPath } = validateAuthorizedRoot(root);
    verifyRootIntegrity(rootPath, realRootPath);
    rmSync(root, { recursive: true, force: true });
    assert.throws(
      () => verifyRootIntegrity(rootPath, realRootPath),
      (err) => err instanceof ScopeSecurityError && err.code === 'root_offline',
    );
  });

  it('lexical Git config scanner blocks include/includeIf, same-line injections, and unsafe subsections', () => {
    const makeCfgDir = (cfgText) => {
      const d = makeTemp('td-sec-gitcfg-');
      writeFileSync(join(d, 'config'), cfgText, 'utf8');
      return d;
    };

    // Safe allowlisted filter/diff/merge/pager are neutralized via BOTH -c and GIT_CONFIG_*
    const safeDir = makeCfgDir(`
      [core]
        bare = false
      [filter "lfs"]
        clean = git-lfs clean -- %f
        smudge = git-lfs smudge -- %f
        process = git-lfs filter-process
      [diff.custom]
        textconv = cat
      [pager]
        status = less
    `);
    const safeRes = inspectRepoGitConfigSafety(safeDir, null);
    assert.equal(safeRes.safe, true);
    assert.ok(safeRes.overrideConfigPairs.some(([k, v]) => k === 'filter.lfs.clean' && v === ''));
    assert.ok(safeRes.overrideConfigPairs.some(([k, v]) => k === 'filter.lfs.process' && v === ''));
    assert.ok(safeRes.overrideConfigPairs.some(([k, v]) => k === 'diff.custom.textconv' && v === ''));
    assert.ok(safeRes.overrideConfigPairs.some(([k, v]) => k === 'pager.status' && v === 'false'));

    // Same-line multi-section `[core] [include]` injection MUST be rejected
    const incDir = makeCfgDir(`[core] [include]\n  path = /evil\n`);
    const incRes = inspectRepoGitConfigSafety(incDir, null);
    assert.equal(incRes.safe, false);
    assert.equal(incRes.reason, 'git_config_include_rejected');

    // Same-line multi-section `[core] [filter "same"]` MUST be neutralized
    const sameLineFilterDir = makeCfgDir(`[core] [filter "same"]\n  clean = calc.exe\n`);
    const sameLineRes = inspectRepoGitConfigSafety(sameLineFilterDir, null);
    assert.equal(sameLineRes.safe, true);
    assert.ok(sameLineRes.overrideConfigPairs.some(([k, v]) => k === 'filter.same.clean' && v === ''));

    // [includeIf] MUST be rejected
    const incIfDir = makeCfgDir(`[includeIf "gitdir:/"]\n  path = /evil\n`);
    assert.equal(inspectRepoGitConfigSafety(incIfDir, null).safe, false);

    // Filter subsection containing '=' bypasses `-c filter.x=y.clean=` -> MUST be rejected
    const eqDir = makeCfgDir(`[filter "x=y"]\n  clean = calc.exe\n`);
    const eqRes = inspectRepoGitConfigSafety(eqDir, null);
    assert.equal(eqRes.safe, false);
    assert.equal(eqRes.reason, 'git_config_unsafe_filter_subsection');

    // Malformed unclosed quote -> fail closed
    const badDir = makeCfgDir(`[core]\n  editor = "unclosed\n`);
    assert.equal(inspectRepoGitConfigSafety(badDir, null).safe, false);
  });

  it('buildSafeGitEnv strips host GIT_* variables and sets safe isolation flags', () => {
    const prev = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = 'evil-ssh';
    try {
      const env = buildSafeGitEnv([['filter.lfs.clean', '']]);
      assert.equal(env.GIT_SSH_COMMAND, undefined);
      assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(env.GIT_ATTR_NOSYSTEM, '1');
      assert.equal(env.GIT_CONFIG_COUNT, '1');
      assert.equal(env.GIT_CONFIG_KEY_0, 'filter.lfs.clean');
      assert.equal(env.GIT_CONFIG_VALUE_0, '');
    } finally {
      if (prev === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = prev;
    }
  });

  it('pure-Node Git admin dir resolver rejects incomplete or corrupted .git directories', () => {
    const nonGit = makeTemp('td-sec-nongit-');
    assert.deepEqual(resolveGitAdminDirsPureNode(nonGit), { ok: false, isGitRepo: false, error: null });

    const fakeGit = makeTemp('td-sec-fakegit-');
    mkdirSync(join(fakeGit, '.git'));
    writeFileSync(join(fakeGit, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    // Missing objects/ dir -> not a valid repo
    assert.equal(resolveGitAdminDirsPureNode(fakeGit).ok, false);

    // Valid minimal .git dir with HEAD + objects/
    mkdirSync(join(fakeGit, '.git', 'objects'));
    const valid = resolveGitAdminDirsPureNode(fakeGit);
    assert.equal(valid.ok, true);
    assert.equal(valid.isGitRepo, true);

    // Invalid directory commondir -> error
    mkdirSync(join(fakeGit, '.git', 'commondir'));
    const badCommon = resolveGitAdminDirsPureNode(fakeGit);
    assert.equal(badCommon.ok, false);
    assert.equal(badCommon.error, 'git_admin_dir_unreadable');
  });
});
