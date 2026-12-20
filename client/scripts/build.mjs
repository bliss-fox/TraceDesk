import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(clientDir, 'dist');
const tscJs = join(clientDir, 'node_modules', 'typescript', 'bin', 'tsc');

rmSync(distDir, { recursive: true, force: true });

execFileSync(process.execPath, [tscJs, '-p', join(clientDir, 'tsconfig.json')], {
  cwd: clientDir,
  stdio: 'inherit',
});
execFileSync(process.execPath, [tscJs, '-p', join(clientDir, 'tsconfig.renderer.json')], {
  cwd: clientDir,
  stdio: 'inherit',
});

const rendererDist = join(distDir, 'renderer');
mkdirSync(rendererDist, { recursive: true });
copyFileSync(join(clientDir, 'src', 'renderer', 'index.html'), join(rendererDist, 'index.html'));
copyFileSync(join(clientDir, 'src', 'renderer', 'app.css'), join(rendererDist, 'app.css'));

console.log('Built TraceDesk P1 client into', distDir);
