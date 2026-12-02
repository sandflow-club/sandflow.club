import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const here = dirname(fileURLToPath(import.meta.url));
for (const scenario of [
  { name: 'HTTPS uses the shared proxy', https: '1', status: '0', profile: 'web', expected: ['proxy', 'url', 'run'], code: 0 },
  { name: 'trust errors reach the caller', https: '1', status: '23', profile: 'trust', expected: ['trust'], code: 23 },
  { name: 'dev-trust delegates to gportless', https: '1', status: '0', profile: 'trust', expected: ['trust'], code: 0 },
  { name: 'HTTP bypasses certificate trust', https: '0', status: '23', profile: 'web', expected: ['proxy', 'url', 'run'], code: 0 },
]) {
  test(scenario.name, { skip: process.platform !== 'linux' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'portless-trust-entry-'));
    try {
      mkdirSync(join(dir, 'scripts'));
      copyFileSync(join(here, 'portless.mjs'), join(dir, 'scripts/portless.mjs'));
      writeFileSync(join(dir, 'scripts/portless.json'), JSON.stringify({ web: { name: 'test', command: ['unused'] } }));
      const bin = join(dir, 'proxy.cjs');
      writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.TRUST_EVENTS, process.argv[2]+'\\n'); if(process.argv[2]==='url') console.log('https://test.localhost'); if(process.argv[2]==='trust') process.exit(Number(process.env.TRUST_STATUS));`, {mode:0o755});
      const env = { ...process.env, GPORTLESS_BIN: bin, PORTLESS_HTTPS: scenario.https, TRUST_STATUS: scenario.status, TRUST_EVENTS: join(dir, 'events') };
      delete env.PORTLESS; delete env.PORTLESS_ACTIVE; delete env.PORTLESS_URL;
      const result = spawnSync(process.execPath, [join(dir, 'scripts/portless.mjs'), scenario.profile], { env, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, scenario.code, result.stderr);
      assert.deepEqual(readFileSync(join(dir, 'events'), 'utf8').trim().split('\n'), scenario.expected);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
