'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const c = require('../local-credential.cjs');
const KEY = 'A'.repeat(64), OTHER = 'B'.repeat(64);
const READY = { ready:true, unlocked:true, mode:'local-account' };
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'aida-local-credential-test-'));
  fs.chmodSync(directory,0o700);
  return { directory, write(name,value) { fs.writeFileSync(path.join(directory,name),value,{mode:0o600}); },
    read(name) { return fs.readFileSync(path.join(directory,name),'utf8'); },
    cleanup() { fs.rmSync(directory,{recursive:true,force:true}); } };
}

test('ordinary opening uses local credentials before touching any legacy OS protection', async () => {
  const f = fixture();
  try {
    f.write(c.LOCAL_FILE, KEY+'\n');
    f.write('vault.sqlite3','fictional encrypted vault');
    fs.symlinkSync('/nonexistent-legacy-wrapper',path.join(f.directory,'vault-key.secure'));
    const plan = await c.prepareCredential(f.directory,{recoverLegacy:()=>{throw Error('OS auth must not be called');},onLegacyRecovery:()=>{throw Error('legacy phase must not be shown');},randomBytes:()=>{throw Error('key must not rotate');}});
    assert.equal(plan.secret,KEY);
    assert.equal(plan.origin,'local-file');
    assert.equal(plan.needsCommit,false);
    assert.equal(plan.mode,'local-account');
  } finally { f.cleanup(); }
});

test('legacy migration remains in RAM until the backend confirms this key unlocked the vault', async () => {
  const f = fixture(), phases = [];
  try {
    f.write('vault.sqlite3','unchanged encrypted vault');
    f.write('vault-key.secure','unchanged old wrapper');
    const plan = await c.prepareCredential(f.directory,{onLegacyRecovery:()=>phases.push('one-time'),recoverLegacy:buffer=>{assert.equal(buffer.toString(),'unchanged old wrapper');return KEY;}});
    assert.deepEqual(phases,['one-time']);
    assert.equal(plan.origin,'legacy-handoff');
    assert.equal(plan.needsCommit,true);
    assert.equal(c.readLocal(f.directory),null);
    assert.throws(()=>c.persistValidated(f.directory,plan.secret,{ready:true,unlocked:false,mode:'local-account'}),/not validated/);
    assert.equal(c.readLocal(f.directory),null);
    assert.deepEqual(c.persistValidated(f.directory,plan.secret,READY),{created:true});
    assert.equal(f.read(c.LOCAL_FILE),KEY+'\n');
    assert.equal(f.read('vault.sqlite3'),'unchanged encrypted vault');
    assert.equal(f.read('vault-key.secure'),'unchanged old wrapper');
    assert.equal(fs.statSync(path.join(f.directory,c.LOCAL_FILE)).mode&0o777,0o600);
    assert.deepEqual(fs.readdirSync(f.directory).sort(),[c.LOCAL_FILE,'vault-key.secure','vault.sqlite3'].sort());
  } finally { f.cleanup(); }
});

test('new credentials are generated only for an absent vault and absent legacy wrapper', async () => {
  const f = fixture();
  try {
    let generated = 0;
    const plan = await c.prepareCredential(f.directory,{recoverLegacy:()=>{throw Error('no OS authentication for a new vault');},randomBytes:count=>{assert.equal(count,48);generated++;return Buffer.alloc(48,17);}});
    assert.equal(plan.origin,'new-vault');
    assert.equal(plan.secret.length,64);
    assert.equal(generated,1);
    assert.equal(c.readLocal(f.directory),null);
    f.write('vault.sqlite3','existing manual vault');
    const existing = await c.prepareCredential(f.directory,{randomBytes:()=>{throw Error('never replace an existing key');}});
    assert.deepEqual(existing,{secret:null,mode:'passphrase',needsCommit:false,origin:'existing-manual-vault'});
  } finally { f.cleanup(); }
});

test('incorrect legacy recovery, malformed local files and file permission errors never fall back or persist', async () => {
  const f = fixture();
  try {
    f.write('vault.sqlite3','existing encrypted vault');
    f.write('vault-key.secure','old wrapped bytes');
    await assert.rejects(c.prepareCredential(f.directory,{recoverLegacy:()=> 'incorrect-short-key'}),/Invalid local/);
    assert.equal(c.readLocal(f.directory),null);
    f.write(c.LOCAL_FILE,'broken');
    await assert.rejects(c.prepareCredential(f.directory,{recoverLegacy:()=>{throw Error('must not fall back');}}),/Invalid local/);
    f.write(c.LOCAL_FILE,KEY+'\n\n');
    assert.throws(()=>c.readLocal(f.directory),/private credential|Invalid local/);
    f.write(c.LOCAL_FILE,KEY);
    fs.chmodSync(path.join(f.directory,c.LOCAL_FILE),0o644);
    assert.throws(()=>c.readLocal(f.directory),/0600/);
  } finally { f.cleanup(); }
});

test('symlinks, foreign ownership and non-private data directories are rejected', async () => {
  const f = fixture();
  try {
    f.write('actual-key',KEY);
    fs.symlinkSync(path.join(f.directory,'actual-key'),path.join(f.directory,c.LOCAL_FILE));
    assert.throws(()=>c.readLocal(f.directory),/0600/);
    fs.unlinkSync(path.join(f.directory,c.LOCAL_FILE));
    await assert.rejects(c.prepareCredential(f.directory,{uid:process.getuid()+1}),/0700/);
    fs.chmodSync(f.directory,0o755);
    assert.throws(()=>c.readLocal(f.directory),/0700/);
  } finally { f.cleanup(); }
});

test('validated persistence never overwrites an existing local credential', () => {
  const f = fixture();
  try {
    f.write('vault.sqlite3','existing encrypted vault');
    f.write(c.LOCAL_FILE,KEY);
    assert.deepEqual(c.persistValidated(f.directory,KEY,READY),{created:false});
    assert.throws(()=>c.persistValidated(f.directory,OTHER,READY),/not overwritten/);
    assert.equal(f.read(c.LOCAL_FILE),KEY);
    assert.throws(()=>c.persistValidated(f.directory,KEY,{ready:true,unlocked:true,mode:'keychain'}),/not validated/);
  } finally { f.cleanup(); }
});

test('an atomic destination race preserves the winner and cleans the uncommitted temporary key', () => {
  const f = fixture();
  try {
    f.write('vault.sqlite3','existing encrypted vault');
    const io = Object.create(fs);
    io.linkSync = (temporary,destination) => {
      fs.writeFileSync(destination,OTHER,{mode:0o600,flag:'wx'});
      fs.linkSync(temporary,destination);
    };
    assert.throws(()=>c.persistValidated(f.directory,KEY,READY,{io}),{code:'EEXIST'});
    assert.equal(f.read(c.LOCAL_FILE),OTHER);
    assert.deepEqual(fs.readdirSync(f.directory).sort(),[c.LOCAL_FILE,'vault.sqlite3'].sort());
  } finally { f.cleanup(); }
});


test('an existing local or wrapped key without its database cannot create an empty replacement', async () => {
  for (const name of [c.LOCAL_FILE,'vault-key.secure']) {
    const f = fixture();
    try {
      f.write(name,name===c.LOCAL_FILE?KEY:'historical wrapped key');
      await assert.rejects(c.prepareCredential(f.directory,{recoverLegacy:()=>{throw Error('must not request OS auth for a missing DB');},randomBytes:()=>{throw Error('must not create a replacement key');}}),/no vault database/);
      assert.deepEqual(fs.readdirSync(f.directory),[name]);
      assert.throws(()=>c.persistValidated(f.directory,KEY,READY),/vault database is missing/);
      assert.deepEqual(fs.readdirSync(f.directory),[name]);
    } finally { f.cleanup(); }
  }
});
