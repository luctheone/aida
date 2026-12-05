'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isOwnOrigin, isPrivateMode, cleanEnvironment, codexLoginURL, codexDeviceCode } = require('../security.cjs');
test('native session only attaches credentials to exact loopback origin', () => {
  const origin = 'http://127.0.0.1:8787';
  assert.equal(isOwnOrigin(origin + '/api/status', origin), true);
  for (const url of ['https://evil.example/', 'http://127.0.0.1:8788/api/status', 'http://127.0.0.1.evil.example:8787/', 'javascript:alert(1)']) assert.equal(isOwnOrigin(url, origin), false);
});
test('backend environment excludes unrelated credentials and injection variables', () => {
  assert.deepEqual(cleanEnvironment({ HOME:'/Users/test', OPENAI_API_KEY:'secret', PYTHONPATH:'/evil', NODE_OPTIONS:'--require evil', HTTP_PROXY:'secret' }, {AIDA_SEMANTIC:'1'}), { HOME:'/Users/test', AIDA_SEMANTIC:'1' });
  // The responder's CLI resolves its own sign-in, so its config directory must survive.
  assert.deepEqual(cleanEnvironment({ HOME:'/Users/test', CODEX_HOME:'/Users/test/.codex-work' }, {}), { HOME:'/Users/test', CODEX_HOME:'/Users/test/.codex-work' });
  assert.equal(isPrivateMode(0o700), true);
  assert.equal(isPrivateMode(0o644), false);
});

test('only official HTTPS login pages may open in the system browser', () => {
  for (const url of ['https://auth.openai.com/oauth/authorize?state=fictional', 'https://chatgpt.com/authorize'])
    assert.equal(codexLoginURL(url), url);
  for (const url of ['file:///tmp/login', 'javascript:alert(1)', 'http://auth.openai.com/',
    'https://auth.openai.com.evil.example/', 'https://evil.example/', 'https://user@auth.openai.com/',
    'https://chatgpt.com:444/', 'https://chatgpt.com/#token', null, {}])
    assert.throws(() => codexLoginURL(url));
});


test('native code copying accepts only bounded plain codes',()=>{
  assert.equal(codexDeviceCode(' ABCD-1234 '),'ABCD-1234');
  for(const value of ['', '  ', 'ABCD\\n1234', '<script>', 'x'.repeat(65), null, {}])
    assert.throws(()=>codexDeviceCode(value));
});
