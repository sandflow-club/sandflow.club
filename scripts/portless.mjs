#!/usr/bin/env node
// Repository-local gportless launcher. Keep the proxy shared; stop only this app.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { tmpdir } from 'node:os';

const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), '..');
const profiles = JSON.parse(readFileSync(resolve(root, 'scripts/portless.json'), 'utf8'));
const args = process.argv.slice(2);
const requested = args.shift();
const trustOnly = requested === 'trust';
const profile = trustOnly ? { command: [] } : profiles[requested];
if (!profile) throw new Error(`Choose a development profile: ${Object.keys(profiles).join(', ')}`);
const childMode = args[0] === '--child';
if (childMode) args.shift();
if (args[0] === '--') args.shift();
const cwd = resolve(root, profile.cwd ?? '.');
const env = { ...process.env };
for (const [key, value] of Object.entries(profile.env ?? {})) env[key] ??= value;
// Raw tools remain discoverable when launched from Make or a workspace root.
env.PATH = [resolve(cwd, 'node_modules/.bin'), resolve(root, 'node_modules/.bin'), env.PATH].join(delimiter);
const command = [...profile.command, ...args];
if (args[0] === '--check') {
  console.log(JSON.stringify({ ...profile, cwd }));
  process.exit(0);
}

// Windows npm/npx are .cmd shims. Invoke their JavaScript entrypoints with
// Node directly, preserving argument boundaries without cmd.exe/PowerShell.
function nativeCommand(program, argv) {
  if (process.platform !== 'win32' || !/^(npm|npx)(\.cmd)?$/i.test(program)) return [program, argv];
  const name = program.toLowerCase().startsWith('npx') ? 'npx' : 'npm';
  const cli = `${name}-cli.js`;
  const candidates = [];
  if (env.npm_execpath) candidates.push(resolve(dirname(env.npm_execpath), cli));
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (directory) candidates.push(resolve(directory.replace(/^"|"$/g, ''), 'node_modules/npm/bin', cli));
  }
  candidates.push(resolve(dirname(process.execPath), 'node_modules/npm/bin', cli));
  const entry = candidates.find(candidate => existsSync(candidate));
  if (!entry) throw new Error(`Cannot locate ${cli}; install Node.js with npm or set npm_execpath.`);
  return [process.execPath, [entry, ...argv]];
}

function stopWindowsTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  if (result.error) throw result.error;
}

function sync(command, argv, capture = false) {
  [command, argv] = nativeCommand(command, argv);
  const result = spawnSync(command, argv, { cwd: root, env, stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout?.trim();
}

function run(command, argv, options = {}) {
  const { forwardSignals = true, onExit, ...spawnOptions } = options;
  [command, argv] = nativeCommand(command, argv);
  const child = spawn(command, argv, { cwd, env, stdio: 'inherit', ...spawnOptions });
  let stopping = false;
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    if (!forwardSignals) return; // Portless already signals the entire app process tree.
    if (options.detached && process.platform !== 'win32') {
      try { process.kill(-child.pid, signal); } catch {}
    } else if (process.platform === 'win32') stopWindowsTree(child);
    else child.kill(signal);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  if (process.platform === 'win32') process.on('SIGBREAK', () => stop('SIGTERM'));
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => {
    let status = code ?? (signal === 'SIGINT' ? 130 : 143);
    try { onExit?.(); } catch (error) { console.error(error.message); status ||= 1; }
    process.exit(status);
  });
  return child;
}

function openWhenReady() {
  if (env.OPEN === '0' || env.BROWSER === 'none') return;
  let attempts = 0;
  let opened = false;
  const timer = setInterval(() => {
    if (++attempts > 1200) { clearInterval(timer); return; }
    const req = http.get({ host: '127.0.0.1', port: Number(env.PORT), path: '/', headers: { host: new URL(env.PORTLESS_URL).host }, timeout: 1000 }, res => {
      res.resume();
      if (opened || res.statusCode >= 500) return;
      opened = true;
      clearInterval(timer);
      const opener = env.BROWSER || (process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open');
      const browser = spawn(opener, [env.PORTLESS_URL], { stdio: 'ignore', detached: true });
      browser.on('error', () => console.warn(`Open ${env.PORTLESS_URL} in your browser.`));
      browser.unref();
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  }, 500);
  timer.unref();
}

if (!trustOnly && env.PORTLESS === '0') {
  run(command[0], command.slice(1), { detached: process.platform !== 'win32' });
} else if (!trustOnly && (childMode || env.PORTLESS_ACTIVE === '1')) {
  if (env.GPORTLESS_URL) env.PORTLESS_URL = env.GPORTLESS_URL;
  const nested = env.PORTLESS_ACTIVE === '1';
  env.PORTLESS_ACTIVE = '1';
  if (childMode && env.PORTLESS_STARTED_FILE) writeFileSync(env.PORTLESS_STARTED_FILE, 'started');
  for (const key of profile.portEnv ?? []) env[key] = env.PORT;
  for (const key of profile.urlEnv ?? []) env[key] ??= env.PORTLESS_URL;
  run(command[0], command.slice(1), { forwardSignals: false });
  if (!nested) openWhenReady();
} else {
  const bin = env.GPORTLESS_BIN || 'gportless';
  if (!env.GPORTLESS_STATE_DIR && env.PORTLESS_STATE_DIR) env.GPORTLESS_STATE_DIR = env.PORTLESS_STATE_DIR;
  if (trustOnly) {
    sync(bin, ['trust']);
    process.exit(0);
  }
  const httpMode = env.PORTLESS_HTTPS === '0';
  sync(bin, ['proxy', 'start', httpMode ? '--http-port' : '--https-port', env.PORTLESS_PORT || (httpMode ? '80' : '443')]);
  const hostname = profile.name.endsWith('.localhost') ? profile.name : profile.name + '.localhost';
  const url = sync(bin, ['url', hostname], true);
  for (const key of profile.urlEnv ?? []) env[key] ??= url;
  const appPort = profile.appPortEnv ? env[profile.appPortEnv] : undefined;
  const cleanupDir = profile.cleanup ? mkdtempSync(resolve(tmpdir(), 'portless-cleanup-')) : null;
  if (cleanupDir) env.PORTLESS_STARTED_FILE = resolve(cleanupDir, 'started');
  run(bin, ['run', hostname, ...(appPort ? ['--app-port', appPort] : []),
    '--', process.execPath, self, requested, '--child', ...args], {
    detached: process.platform !== 'win32',
    onExit() {
      if (!cleanupDir) return;
      try {
        // A rejected name/startup must never stop another already-running stack.
        if (existsSync(env.PORTLESS_STARTED_FILE)) {
          const [cleanupCommand, cleanupArgs] = nativeCommand(profile.cleanup[0], profile.cleanup.slice(1));
          const result = spawnSync(cleanupCommand, cleanupArgs, { cwd, env, stdio: 'inherit' });
          if (result.error || result.status !== 0) throw new Error('Development stack cleanup failed; run the documented stop command.');
        }
      } finally { rmSync(cleanupDir, { recursive: true, force: true }); }
    },
  });
}
