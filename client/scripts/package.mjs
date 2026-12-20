import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';
import { packager } from '@electron/packager';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(clientDir, 'dist');
const outDir = join(clientDir, 'out');
const stageDir = join(outDir, '.stage');

if (!existsSync(join(distDir, 'main', 'index.js'))) {
  throw new Error('dist/main/index.js not found — run `npm run build` first.');
}

const pkg = JSON.parse(readFileSync(join(clientDir, 'package.json'), 'utf8'));
const electronVersion = String(pkg.devDependencies.electron).replace(/^[^\d]*/, '');

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

// Minimal runtime manifest with zero runtime npm dependencies (pure built-in Node 24 + node:sqlite).
const runtimePkg = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  description: pkg.description,
  main: pkg.main,
};
writeFileSync(join(stageDir, 'package.json'), JSON.stringify(runtimePkg, null, 2));
cpSync(distDir, join(stageDir, 'dist'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});

const appPaths = await packager({
  dir: stageDir,
  out: outDir,
  name: 'TraceDesk',
  platform: 'win32',
  arch: 'x64',
  electronVersion,
  asar: true,
  overwrite: true,
  prune: false,
  appVersion: pkg.version,
  win32metadata: {
    CompanyName: 'TraceDesk',
    ProductName: 'TraceDesk',
    FileDescription: 'TraceDesk Local Engineering Review Client (P1)',
  },
});

// Harden packaged Windows executable with Electron security fuses (fixes MEDIUM-6).
const exePath = join(appPaths[0], 'TraceDesk.exe');
await flipFuses(exePath, {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});

rmSync(stageDir, { recursive: true, force: true });
console.log('Packaged & fuse-hardened TraceDesk P1 offline executable at:', appPaths[0]);
