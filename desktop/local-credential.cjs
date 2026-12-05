'use strict';
// the operator explicitly selected account-only local opening. This file is a plaintext
// vault credential protected by the macOS account's filesystem permissions.
// The database remains encrypted. No credential crosses IPC, logs or arguments.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const LOCAL_FILE = 'vault-key.local';
function fail(message) { throw new Error(message); }
function validateCredential(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(value)) fail('Invalid local vault credential. Existing records are preserved.');
  return value;
}
function privateDirectory(directory, io = fs, uid = process.getuid()) {
  const stat = io.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) fail('AIDA data must be an owned private directory (0700).');
}
function privateFile(file, io = fs, uid = process.getuid()) {
  let stat;
  try { stat = io.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) fail('AIDA credential and vault files must be owned private regular files (0600).');
  return stat;
}
function readPrivate(file, maximum, io = fs, uid = process.getuid()) {
  if (!privateFile(file, io, uid)) return null;
  const descriptor = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = io.fstatSync(descriptor);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600 || stat.size > maximum) fail('Invalid private credential file.');
    return io.readFileSync(descriptor);
  } finally { io.closeSync(descriptor); }
}
function readLocal(directory, io = fs, uid = process.getuid()) {
  privateDirectory(directory, io, uid);
  const data = readPrivate(path.join(directory, LOCAL_FILE), 65, io, uid);
  if (data === null) return null;
  const text = data.toString('utf8');
  return validateCredential(text.endsWith('\n') ? text.slice(0, -1) : text);
}
async function prepareCredential(directory, { recoverLegacy, onLegacyRecovery, randomBytes = crypto.randomBytes, io = fs, uid = process.getuid() } = {}) {
  privateDirectory(directory, io, uid);
  // Crucially, a valid local file returns without consulting safeStorage or the
  // legacy wrapped key. Ordinary launch has no operating-system auth request.
  const local = readLocal(directory, io, uid);
  if (local !== null) {
    if (privateFile(path.join(directory, 'vault.sqlite3'), io, uid) === null) fail('The existing local credential has no vault database. It was preserved; AIDA did not create an empty replacement.');
    return { secret: local, mode: 'local-account', needsCommit: false, origin: 'local-file' };
  }
  const vault = privateFile(path.join(directory, 'vault.sqlite3'), io, uid);
  const wrapped = readPrivate(path.join(directory, 'vault-key.secure'), 16384, io, uid);
  if (wrapped !== null) {
    if (vault === null) fail('The existing wrapped credential has no vault database. It was preserved; AIDA did not create an empty replacement.');
    if (typeof recoverLegacy !== 'function') fail('This existing vault needs its one-time local credential handoff. Its records and wrapped key are preserved.');
    if (typeof onLegacyRecovery === 'function') onLegacyRecovery();
    const secret = validateCredential(await recoverLegacy(wrapped));
    return { secret, mode: 'local-account', needsCommit: true, origin: 'legacy-handoff' };
  }
  if (vault !== null) return { secret: null, mode: 'passphrase', needsCommit: false, origin: 'existing-manual-vault' };
  const bytes = randomBytes(48);
  if (!Buffer.isBuffer(bytes) || bytes.length !== 48) fail('Unable to generate a local vault credential.');
  return { secret: validateCredential(bytes.toString('base64url')), mode: 'local-account', needsCommit: true, origin: 'new-vault' };
}
function persistValidated(directory, secret, readiness, { io = fs, uid = process.getuid(), randomUUID = crypto.randomUUID } = {}) {
  // Call only after the backend has successfully decrypted/created this vault.
  // Failed legacy recovery or an incorrect key can never become the local key.
  if (!readiness || readiness.ready !== true || readiness.unlocked !== true || readiness.mode !== 'local-account') fail('The local credential was not validated by the memory service.');
  validateCredential(secret);
  privateDirectory(directory, io, uid);
  if (privateFile(path.join(directory, 'vault.sqlite3'), io, uid) === null) fail('The validated vault database is missing; no local credential was committed.');
  const destination = path.join(directory, LOCAL_FILE);
  const previous = readLocal(directory, io, uid);
  if (previous !== null) {
    if (!crypto.timingSafeEqual(Buffer.from(previous), Buffer.from(secret))) fail('A different local credential already exists; it was not overwritten.');
    return { created: false };
  }
  const suffix = randomUUID();
  if (typeof suffix !== 'string' || !/^[a-f0-9-]{36}$/i.test(suffix)) fail('Invalid credential write nonce.');
  const temporary = path.join(directory, '.' + LOCAL_FILE + '.' + suffix + '.tmp');
  let descriptor = null, created = false;
  try {
    descriptor = io.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    const stat = io.fstatSync(descriptor);
    if (stat.uid !== uid || (stat.mode & 0o777) !== 0o600) fail('Unable to create a private local credential file.');
    io.writeFileSync(descriptor, secret + '\n');
    io.fsyncSync(descriptor);
    io.closeSync(descriptor); descriptor = null;
    // link is atomic and fails if the destination exists. rename would overwrite.
    io.linkSync(temporary, destination); created = true;
    const directoryFd = io.openSync(directory, fs.constants.O_RDONLY);
    try { io.fsyncSync(directoryFd); } finally { io.closeSync(directoryFd); }
  } finally {
    if (descriptor !== null) io.closeSync(descriptor);
    try { io.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { created };
}
module.exports = { LOCAL_FILE, validateCredential, privateDirectory, privateFile, readLocal, prepareCredential, persistValidated };
