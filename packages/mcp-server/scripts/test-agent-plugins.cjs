#!/usr/bin/env node
/**
 * The memory plugins for Hermes Agent and OpenClaw (integrations/hermes, integrations/openclaw), with their own tests:
 * small stand-ins for the host and for PiyAPI, no network. The Hermes tests need python3 (3.11 or later) with pytest;
 * without it they are skipped, and this says so. The public copy of the packages leaves a plugin out until it is released;
 * its tests are skipped there, and this says that too.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..', 'integrations');
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
// Never a real server from here: these tests run in every check.
delete env.PIYAPI_TEST_URL;
delete env.PIYAPI_TEST_KEY;

const here = (plugin) => fs.existsSync(path.join(ROOT, plugin));

const run = (name, command, args) =>
  new Promise((resolve) => {
    let out = '';
    const child = spawn(command, args, { cwd: ROOT, env });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ name, ok: false, out: String(e) }));
    child.on('close', (code) => resolve({ name, ok: code === 0, out }));
  });

(async () => {
  const jobs = [];
  if (here('openclaw')) {
    jobs.push(run('OpenClaw', process.execPath, ['--test', 'openclaw/tests/plugin.test.mjs']));
  } else {
    console.log('- OpenClaw plugin: skipped (not in this copy)');
  }
  const python = spawnSync(
    'python3',
    ['-c', 'import sys, pytest; sys.exit(sys.version_info < (3, 11))'],
    { env }
  );
  if (!here('hermes')) {
    console.log('- Hermes plugin: skipped (not in this copy)');
  } else if (python.status === 0) {
    jobs.push(
      run('Hermes', 'python3', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'hermes/tests'])
    );
  } else {
    console.log('- Hermes plugin: skipped (needs python3 3.11+ with pytest)');
  }
  const done = await Promise.all(jobs);
  for (const { name, ok, out } of done) {
    console.log(ok ? `✓ ${name} plugin` : `✗ ${name} plugin\n${out}`);
  }
  process.exit(done.every((d) => d.ok) ? 0 : 1);
})();
