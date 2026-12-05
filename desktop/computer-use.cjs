'use strict';
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LIST_TIMEOUT_MS = 6000;
const CAPTURE_TIMEOUT_MS = 12000;
const ACTION_TIMEOUT_MS = 9000;
const TREE_TIMEOUT_MS = 9000;
const MAX_REQUEST_BYTES = 24_000;
const MAX_REPLY_BYTES = 2_500_000;
const SHARE_MS = 10 * 60 * 1000;
const TEXT_BYTES = 4000;
const TREE_ROWS = 140;
const TREE_ROWS_MAX = 400;
const TREE_BYTES = 9000;
const HELPER_ENV_KEYS = ['HOME', 'TMPDIR', 'LANG', 'LC_ALL', '__CF_USER_TEXT_ENCODING'];

function helperPath({ resourceRoot = null, dirname = __dirname, exists = fs.existsSync } = {}) {
  const packaged = resourceRoot ? path.join(resourceRoot, 'desktop', 'aida-computer-use') : '';
  const development = path.join(dirname, 'build', 'desktop', 'aida-computer-use');
  if (packaged && exists(packaged)) return packaged;
  return exists(development) ? development : '';
}

// The helper names a window by three numbers, but a float launch date has no safe textual form
// that survives JSON in both languages, so the wrapper issues its own opaque id and keeps the
// triple behind it. Only the wrapper can turn an id back into a window.
function createIdentityStore() {
  const keys = new Map();
  const rows = new Map();
  return {
    idFor(row) {
      const key = `${row.window}|${row.pid}|${row.launch}`;
      let id = keys.get(key);
      if (!id) { id = `window-${randomUUID()}`; keys.set(key, id); }
      rows.set(id, { id, window: row.window, pid: row.pid, launch: row.launch, name: String(row.name || 'Window').slice(0, 180) });
      return id;
    },
    get(id) { return rows.get(id) || null; },
    keep(ids) {
      const wanted = new Set(ids);
      for (const [id, row] of rows) if (!wanted.has(id)) { rows.delete(id); keys.delete(`${row.window}|${row.pid}|${row.launch}`); }
    },
    size: () => rows.size,
  };
}

function cleanEnv(source) {
  const env = {};
  for (const key of HELPER_ENV_KEYS) if (typeof source[key] === 'string') env[key] = source[key];
  return env;
}

function request(binary, payload, { timeoutMs, spawnImpl = spawn, env = process.env, maxReply = MAX_REPLY_BYTES,
  setTimeoutImpl = setTimeout } = {}) {
  return new Promise((resolve, reject) => {
    if (!binary) { reject(new Error('The shared-window helper is not installed in this build of AIDA.')); return; }
    let line;
    try { line = JSON.stringify(payload); } catch { reject(new Error('The window request could not be encoded.')); return; }
    if (typeof line !== 'string' || Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
      reject(new Error('The window request is too large.')); return;
    }
    const child = spawnImpl(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv(env) });
    let stdout = '', stderr = [], settled = false, expired = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(expired);
      if (error) reject(error); else resolve(value);
    };
    expired = setTimeoutImpl(() => {
      child.kill('SIGKILL');
      finish(new Error('The shared window did not answer in time.'));
    }, timeoutMs);
    child.once('error', () => { child.kill('SIGKILL'); finish(new Error('The shared-window helper could not run.')); });
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout) > maxReply) { child.kill('SIGKILL'); finish(new Error('The window capture was too large to read.')); }
    });
    child.stderr.on('data', chunk => { if (stderr.length < 4) stderr.push(chunk); });
    child.once('close', () => {
      let parsed;
      try { parsed = JSON.parse(stdout); } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish(new Error('The shared-window helper answered something unreadable.')); return;
      }
      finish(null, parsed);
    });
    child.stdin.on('error', () => {});
    child.stdin.write(line + '\n');
    child.stdin.end();
  });
}

function frameIsValid(value) {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);
}

// The helper names a control by its path in the accessibility tree, which is long, positional and
// changes when the app relayouts. The wrapper issues a short id instead and keeps the path and the
// fingerprint behind it, so a model spends ~4 tokens per control on a reference and cannot invent or
// stale-reuse one: an id absent from the last read of *this* window names nothing.
function renderTree(nodes, maxRows, snapshot = randomUUID().slice(0, 8)) {
  const limit = Math.max(1, Math.min(Number.isInteger(maxRows) ? maxRows : TREE_ROWS, TREE_ROWS_MAX));
  const rows = [];
  const refs = new Map();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node.ref !== 'string' || typeof node.fp !== 'string' ||
      String(node.sub || node.role || '').includes('SecureTextField')) continue;
    if (rows.length >= limit) break;
    const id = `c${snapshot}_${refs.size + 1}`;
    const label = String(node.t ?? node.v ?? '').replace(/\s+/g, ' ').trim().slice(0, 90);
    refs.set(id, { ref: node.ref, fp: node.fp, role: String(node.role || ''), label });
    const role = String(node.role || 'Element').replace(/^AX/, '');
    const box = Array.isArray(node.f) && node.f.length === 4 ? node.f : null;
    const line = [id, role, label ? `"${label}"` : '',
      box ? `@${Math.round(box[0])},${Math.round(box[1])} ${Math.round(box[2])}x${Math.round(box[3])}` : '',
      node.off ? 'disabled' : ''].filter(Boolean).join(' ');
    if (Buffer.byteLength(rows.join('\n') + line) > TREE_BYTES) { refs.delete(id); break; }
    rows.push(line);
  }
  return { text: rows.join('\n'), refs, rows: rows.length };
}

function createComputerUse({ run = request, spawnImpl = spawn, binary = '', now = Date.now,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, shareMs = SHARE_MS, publish = () => {} } = {}) {
  const identities = createIdentityStore();
  let listing = [];
  let shared = null;
  let captured = null;
  let seen = null;
  let permission = 'unknown';
  let read = 'blocked';
  let snapshot = 0;
  let lane = Promise.resolve();
  let error = '';
  let expiry = null;
  const counts = { listings: 0, captures: 0, actions: 0, reads: 0, failures: 0 };

  function state() {
    return {
      target: shared ? { id: shared.id, name: shared.name } : null,
      permission, read, error, installed: Boolean(binary),
      listings: counts.listings, captures: counts.captures, actions: counts.actions,
      reads: counts.reads, failures: counts.failures,
    };
  }

  function announce() { publish(state()); return state(); }

  function stopSharing(reason = '') {
    if (expiry) clearTimeoutImpl(expiry);
    expiry = null;
    shared = null;
    captured = null;
    seen = null;
    if (reason) error = reason;
    return state();
  }

  async function call(payload, timeoutMs) {
    let reply;
    try {
      reply = await run(binary, payload, { timeoutMs, spawnImpl });
    } catch (failure) {
      counts.failures += 1;
      error = failure.message || 'The shared-window helper could not run.';
      throw new Error(error);
    }
    if (reply && reply.ok === false) {
      counts.failures += 1;
      const message = typeof reply.error === 'string' && reply.error.length ? reply.error : 'macOS refused the window operation.';
      error = message;
      throw new Error(message);
    }
    return reply;
  }

  async function refresh() {
    counts.listings += 1;
    error = '';
    const was = shared;
    const reply = await call({ action: 'list' }, LIST_TIMEOUT_MS);
    const rows = Array.isArray(reply.targets) ? reply.targets : [];
    listing = rows.filter(row => row && Number.isInteger(row.window) && Number.isInteger(row.pid) &&
      Number.isFinite(row.launch)).map(row => ({ id: identities.idFor(row), name: row.name }));
    identities.keep(listing.map(row => row.id).concat(shared ? [shared.id] : []));
    // Identity is the window number plus its process start time, so an id missing from a fresh
    // listing means the window closed or the app relaunched: either way AIDA must stop offering it.
    if (shared && !listing.some(row => row.id === shared.id)) stopSharing('The shared window closed. Pick it again to continue.');
    permission = reply.accessibility ? 'granted' : reply.accessibility === false ? 'denied' : 'unknown';
    // Accessibility does not require Screen Recording. The selected window's own inspect
    // establishes its read tier later; listing never reads another window's controls.
    read = shared && seen ? read : reply.accessibility ? 'unread' : 'blocked';
    // Withdrawing a share the sheet still shows would leave AIDA claiming a window it cannot use.
    return was && !shared ? announce() : state();
  }

  async function command(name, data = {}) {
    switch (name) {
    case 'computerState': return state();
    case 'computerTargets': return { ...await refresh(), targets: listing };
    case 'computerSelect': {
      const chosen = listing.find(row => row.id === data.id);
      if (!chosen) throw new Error('Pick a window from the current list.');
      const row = identities.get(chosen.id);
      if (expiry) clearTimeoutImpl(expiry);
      shared = { ...row, until: now() + shareMs };
      captured = null;
      seen = null;
      read = permission === 'denied' ? 'blocked' : 'unread';
      error = '';
      expiry = setTimeoutImpl(() => { stopSharing(); announce(); }, shareMs);
      expiry.unref?.();
      return announce();
    }
    case 'computerRelease': return announce(stopSharing());
    default: throw new Error('Unknown window action.');
    }
  }

  async function perform(operation) {
    if (!shared) throw new Error('Share a Mac window before asking AIDA to use it.');
    if (operation.target_id !== shared.id) throw new Error('That is not the window you shared with AIDA.');
    const deadline = Number(operation.deadline_ms);
    if (now() >= Math.min(shared.until, Number.isFinite(deadline) ? deadline : shared.until)) {
      stopSharing('The window share ended. Share it again to continue.');
      throw new Error(error);
    }
    const selected = shared;
    const current = () => {
      if (shared !== selected || now() >= selected.until) throw new Error('The window share changed during this operation.');
    };
    const base = { window: selected.window, pid: selected.pid, launch: selected.launch,
      deadline: Math.min(selected.until, Number.isFinite(deadline) ? deadline : selected.until) };
    const args = operation.args && typeof operation.args === 'object' ? operation.args : {};
    const lookup = () => {
      if (!seen || seen.id !== shared.id) throw new Error('Read the shared window before acting on one of its controls.');
      const known = seen.refs.get(String(args.ref || ''));
      if (!known) throw new Error('That control is not in the last read of this window. Read it again.');
      return known;
    };
    if (operation.tool === 'computer_inspect') {
      const wanted = Number.isInteger(args.nodes) ? Math.max(1, Math.min(args.nodes, TREE_ROWS_MAX)) : TREE_ROWS;
      const reply = await call({ action: 'tree', ...base, nodes: wanted }, TREE_TIMEOUT_MS);
      counts.reads += 1;
      current();
      const rendered = renderTree(reply.nodes, wanted, (++snapshot).toString(36));
      seen = { id: shared.id, refs: rendered.refs };
      const offered = Array.isArray(reply.nodes) ? reply.nodes.filter(node => !String(node?.sub || node?.role || '').includes('SecureTextField')).length : 0;
      const name = reply.name || shared.name;
      // The helper only falls back to the menu bar when the window root came back unusable, so the
      // header states which of the two a list is: a model that sees menus must not conclude the
      // window is empty.
      const menus = reply.root === 'menu';
      read = menus ? 'menu' : 'tree';
      const header = menus ? `Menus of ${name} — the window itself gave AIDA no controls:` : `Controls of ${name}:`;
      // `more` is the honest answer to "is this the whole window": either macOS reported controls AIDA
      // did not print, or the walk itself stopped early. Either way the read is a window, not a truth.
      return { ok: true, name, frame: reply.frame, controls: rendered.rows, source: menus ? 'menus' : 'controls',
        control_labels: [...rendered.refs].map(([ref, value]) => ({ref,
          label: `${value.role.replace(/^AX/, '')} ${JSON.stringify(value.label)}`})),
        more: rendered.rows < offered || Boolean(reply.truncated), text: `${header}\n${rendered.text}` };
    }
    if (operation.tool === 'computer_press') {
      const known = lookup();
      seen = null;
      captured = null;
      await call({ action: 'press', ...base, ref: known.ref, fp: known.fp }, ACTION_TIMEOUT_MS);
      current();
      counts.actions += 1;
      // A press rearranges the window, so every reference AIDA issued from the previous read is spent.
      seen = null;
      captured = null;
      return { ok: true, control: known.label || known.role };
    }
    if (operation.tool === 'computer_write') {
      const known = lookup();
      const text = args.text;
      if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > TEXT_BYTES) {
        throw new Error('This text is too long or empty for one window action.');
      }
      const priorRead = seen;
      seen = null;
      captured = null;
      await call({ action: 'write', ...base, ref: known.ref, fp: known.fp, text }, ACTION_TIMEOUT_MS);
      current();
      seen = priorRead;
      counts.actions += 1;
      // Writing a field changes its value, not the control's identity, so the read stays valid and the
      // usual write-then-send sequence needs no third round trip.
      return { ok: true, control: known.label || known.role, characters: [...text].length };
    }
    if (operation.tool === 'computer_screenshot') {
      let reply;
      try { reply = await call({ action: 'capture', ...base }, CAPTURE_TIMEOUT_MS); }
      catch (failure) {
        // A capture that failed because the window closed must not keep offering its dead frame,
        // but a transient macOS refusal keeps its own sentence — it is the more useful one.
        const before = shared;
        await refresh().catch(() => {});
        if (!before || (shared && shared.id === before.id)) error = failure.message;
        throw failure;
      }
      counts.captures += 1;
      if (!frameIsValid(reply.frame)) throw new Error('The window helper reported no usable geometry.');
      current();
      captured = { id: selected.id, frame: reply.frame };
      return { ok: true, name: shared.name, width: reply.width, height: reply.height, frame: reply.frame,
        image_base64: reply.image_base64, mime_type: reply.mime_type };
    }
    if (operation.tool === 'computer_click') {
      const { x, y } = args;
      if (typeof x !== 'number' || typeof y !== 'number' || x < 0 || x > 1 || y < 0 || y > 1) {
        throw new Error('Window click coordinates must be between 0 and 1.');
      }
      if (!captured || captured.id !== shared.id) throw new Error('Capture the shared window before clicking it.');
      const frame = captured.frame;
      captured = null; seen = null;
      await call({ action: 'click', ...base, frame, x, y }, ACTION_TIMEOUT_MS);
      current();
      counts.actions += 1;
      // The click changed what the window shows, so the frame that justified these coordinates
      // is spent: the next action has to look again.
      captured = null;
      seen = null;
      return { ok: true };
    }
    if (operation.tool === 'computer_type') {
      const text = args.text;
      if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > TEXT_BYTES) {
        throw new Error('This text is too long or empty for one window action.');
      }
      seen = null;
      await call({ action: 'type', ...base, text }, ACTION_TIMEOUT_MS);
      current();
      counts.actions += 1;
      seen = null;
      return { ok: true };
    }
    throw new Error('The desktop has no action for this window tool.');
  }

  function tool(operation) {
    const result = lane.then(() => perform(operation));
    lane = result.catch(() => {});
    return result;
  }

  return {
    state, command, tool, refresh,
    unshare: reason => announce(stopSharing(reason)),
    release() { if (expiry) clearTimeoutImpl(expiry); expiry = null; listing = []; shared = null; captured = null; seen = null; return state(); },
  };
}

module.exports = { createComputerUse, createIdentityStore, helperPath, request, frameIsValid, renderTree,
  LIST_TIMEOUT_MS, CAPTURE_TIMEOUT_MS, ACTION_TIMEOUT_MS, TREE_TIMEOUT_MS, SHARE_MS, MAX_REQUEST_BYTES,
  MAX_REPLY_BYTES, TREE_ROWS, TREE_BYTES };
