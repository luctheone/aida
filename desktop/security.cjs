'use strict';
function isOwnOrigin(url, origin) {
  try { return new URL(url).origin === origin; } catch { return false; }
}
function isPrivateMode(mode) { return (mode & 0o077) === 0; }
function cleanEnvironment(original, additions) {
  // Do not inherit API keys, proxy credentials, Python injection paths or
  // environment-based Node entrypoints into the memory process. CODEX_HOME is a
  // directory pointer the Codex CLI resolves itself; AIDA never reads its contents.
  const allowed = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'PATH', 'SYSTEMROOT', 'CODEX_HOME'];
  const env = Object.fromEntries(allowed.filter(k => original[k]).map(k => [k, original[k]]));
  return { ...env, ...additions };
}
// This is a narrowly scoped login handoff, never an arbitrary external URL opener.
function codexLoginURL(value) {
  if (typeof value !== 'string' || value.length > 12000) throw new Error('Invalid sign-in page.');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid sign-in page.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) {
    throw new Error('Only the ChatGPT sign-in page may open outside AIDA.');
  }
  return url.href;
}
function codexDeviceCode(value) {
  if (typeof value !== 'string' || value.length > 64 || !/^[a-z0-9]+(?:[- ][a-z0-9]+)*$/i.test(value.trim()))
    throw new Error('Invalid sign-in code.');
  return value.trim();
}
module.exports = { isOwnOrigin, isPrivateMode, cleanEnvironment, codexLoginURL, codexDeviceCode };
