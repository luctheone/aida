'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { googleLoginScript, openGoogleLogin } = require('../plan-login.cjs');

test('Google sign-in uses only the official login command and quotes paths as data', () => {
  const script = googleLoginScript("/tmp/fixture's bin/agy", '/tmp/aida fixture');
  assert.match(script, /acp --login --disable-telemetry/);
  assert.ok(script.includes("'/tmp/fixture'\\''s bin/agy'"));
  assert.ok(script.includes("cd -- '/tmp/aida fixture'"));
  assert.equal(script.includes(' -p '), false);
  assert.throws(() => googleLoginScript('/tmp/agy\nwhoami', '/tmp'), /Invalid/);
  assert.throws(() => googleLoginScript('agy', '/tmp'), /Invalid/);
});

test('sign-in opens a private command file in Terminal without taking a renderer command', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'aida-google-login-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const binary = path.join(folder, '.local/bin/agy');
  fs.mkdirSync(path.dirname(binary), { recursive: true }); fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o700 });
  let launched;
  const result = await openGoogleLogin({ home: folder, dataDir: folder,
    execFileImpl: (exe, args, options, callback) => { launched = { exe, args, options }; callback(null); } });
  assert.deepEqual(result, { opened: true });
  assert.equal(launched.exe, '/usr/bin/open');
  assert.deepEqual(launched.args.slice(0, 2), ['-a', 'Terminal']);
  const script = launched.args[2];
  assert.equal(fs.statSync(script).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(script)).mode & 0o777, 0o700);
  assert.match(fs.readFileSync(script, 'utf8'), /acp --login/);
});

test('a missing CLI never opens Terminal', async () => {
  await assert.rejects(openGoogleLogin({ fsImpl: { accessSync() { throw new Error('missing'); } },
    execFileImpl() { assert.fail('must not launch'); }, dataDir: '/tmp/fixture' }), /Install the official/);
});
