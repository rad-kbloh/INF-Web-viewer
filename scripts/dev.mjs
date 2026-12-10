#!/usr/bin/env node
/**
 * Development runner: demo DICOMweb (optional), gateway, Vite dev server.
 * Zero dependencies so `npm run dev` works after `npm --prefix web install`.
 *
 * Usage:
 *   npm run dev                       demo PACS + gateway + Vite
 *   PACS_DICOMWEB_ROOT=https://... npm run dev
 *                                     real PACS (demo server still starts on 8042,
 *                                     but the gateway uses the env URL)
 *   npm run dev -- --no-vite --build  build, then gateway only (serves web/dist)
 */
import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';

const args = new Set(process.argv.slice(2));
const withVite = !args.has('--no-vite');
const withBuild = args.has('--build');
const children = [];

if (withBuild) {
  console.log('[dev] building the web bundle (npm --prefix web run build)');
  const build = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0) {
    console.error('[dev] build failed — not starting the gateway');
    process.exit(build.status ?? 1);
  }
}

function run(name, command, commandArgs, env = {}) {
  const child = spawn(command, commandArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const prefix = `[${name}]`;
  const pipe = (stream, target) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) target.write(`${prefix} ${line}\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    console.log(`${prefix} exited (${signal || code})`);
    if (signal !== 'SIGTERM' && signal !== 'SIGINT') shutdown(code ?? 1);
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 200);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const useDemo = !process.env.PACS_DICOMWEB_ROOT && !process.env.PACS_QIDO_ROOT;
if (useDemo) {
  console.log('[dev] starting demo DICOMweb server on http://127.0.0.1:8042/dicomweb');
  run('demo-pacs', process.execPath, ['server/mock-dicomweb.js'], { MOCK_PORT: process.env.MOCK_PORT || '8042' });
} else {
  console.log(`[dev] using configured PACS: ${process.env.PACS_DICOMWEB_ROOT || process.env.PACS_QIDO_ROOT}`);
}

console.log('[dev] starting gateway on http://127.0.0.1:8080');
run('gateway', process.execPath, ['server/index.js'], { PORT: process.env.PORT || '8080' });

if (withVite) {
  console.log('[dev] starting Vite dev server on http://127.0.0.1:5173');
  run('web', 'npm', ['--prefix', 'web', 'run', 'dev'], { GATEWAY_URL: 'http://127.0.0.1:8080' });
} else {
  console.log('[dev] --no-vite: browse the built bundle on http://127.0.0.1:8080');
}
