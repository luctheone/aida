'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
function googleLoginScript(binary, workDir) {
  if (!path.isAbsolute(binary) || !path.isAbsolute(workDir) || /[\r\n\0]/.test(binary + workDir))
    throw new Error('Invalid Google sign-in location.');
  return '#!/bin/zsh\n' + 'cd -- ' + quote(workDir) + ' || exit 1\n' +
    'exec /usr/bin/env -u GEMINI_API_KEY -u GOOGLE_API_KEY ' + quote(binary) + ' acp --login --disable-telemetry\n';
}

// This is a fixed, user-clicked launch of Google's own login, not a shell-command IPC.
// No renderer path, token, account name or command is accepted.
function openGoogleLogin({ dataDir, home = os.homedir(), fsImpl = fs, execFileImpl = execFile } = {}) {
  const candidates = [path.join(home, '.local/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  const binary = candidates.find(candidate => {
    try { fsImpl.accessSync(candidate, fs.constants.X_OK); return fsImpl.statSync(candidate).isFile(); }
    catch { return false; }
  });
  if (!binary) return Promise.reject(new Error('Install the official Antigravity CLI before signing in to Gemini.'));
  const folder = path.join(dataDir, 'google-sign-in');
  fsImpl.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = fsImpl.lstatSync(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077))
    return Promise.reject(new Error('The sign-in folder must be private to your Mac account.'));
  const script = path.join(folder, 'Sign in to Gemini.command');
  const descriptor = fsImpl.openSync(script, fs.constants.O_WRONLY | fs.constants.O_CREAT |
    fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o700);
  try { fsImpl.writeFileSync(descriptor, googleLoginScript(binary, folder)); fsImpl.fchmodSync(descriptor, 0o700); }
  finally { fsImpl.closeSync(descriptor); }
  return new Promise((resolve, reject) => {
    execFileImpl('/usr/bin/open', ['-a', 'Terminal', script], { timeout: 6000 }, error => {
      if (error) reject(new Error('Google sign-in could not open. Please try again.'));
      else resolve({ opened: true });
    });
  });
}
module.exports = { googleLoginScript, openGoogleLogin };
