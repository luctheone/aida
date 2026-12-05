'use strict';
const PUBLISH_SECONDS = 20;
const MAX_DRAIN = 8;
const HEARTBEAT_MS = 250;
const SHARED_POLL_MS = 1000;

function cleanId(value) {
  return typeof value === 'string' && value.length && value.length <= 128 ? value : null;
}

function createNativeBridge({ fetchImpl, origin, token, surfaces, execute,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, now = Date.now } = {}) {
  let scope = null, timer = null, busy = false, stopped = false;
  let due = 0, publishedAt = 0, publishedKey = null, epoch = 0;
  const state = { shared: null, error: '', parked: 0, completed: 0, failed: 0, checks: 0 };

  async function call(path, body) {
    const response = await fetchImpl(origin + path, body
      ? { method: 'POST', headers: { 'X-AIDA-Desktop': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method: 'GET', headers: { 'X-AIDA-Desktop': token } });
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (!response.ok) {
      const reason = payload && typeof payload.error === 'string' ? payload.error : `AIDA answered ${response.status}`;
      throw new Error(reason);
    }
    return payload && typeof payload === 'object' ? payload : {};
  }

  async function publish(generation) {
    // A failed read must never be published as "nothing shared": that would withdraw a tab or
    // window the operator is still sharing, because this process had a bad second.
    const wanted = (await surfaces()) || {};
    if (stopped || generation !== epoch) return;
    const payload = { browser: cleanId(wanted.browser), computer: cleanId(wanted.computer) };
    const key = JSON.stringify([scope, payload]);
    if (key === publishedKey && now() - publishedAt < PUBLISH_SECONDS * 1000) return;
    const answer = await call('/api/agent/targets', { ...payload, workspace_generation: scope });
    publishedKey = key; publishedAt = now();
    state.shared = answer.shared && typeof answer.shared === 'object' ? answer.shared : null;
  }

  async function drain(runId) {
    for (let round = 0; round < MAX_DRAIN; round += 1) {
      const taken = await call('/api/agent/native', { action: 'take', run_id: runId, workspace_generation: scope });
      const operation = taken.operation;
      if (!operation || typeof operation !== 'object' || typeof operation.operation_id !== 'string') return;
      state.parked += 1;
      let result;
      try {
        const value = await execute(operation);
        result = value && typeof value === 'object' ? value : { ok: true };
      } catch (error) {
        state.failed += 1;
        // An action the wrapper could not perform has to come back as a failure the run can
        // report; leaving it parked would only turn a real problem into a timeout.
        result = { ok: false, error: (error && error.message) || 'The desktop could not perform this action' };
      }
      const completion = await call('/api/agent/native', { action: 'complete', run_id: runId, workspace_generation: scope,
        operation_id: operation.operation_id, result });
      if (completion.completed !== true) throw new Error('AIDA refused this native completion; the action was not replayed.');
      state.completed += 1;
    }
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    const generation = epoch;
    try {
      const listing = await call('/api/agent/runs');
      if (stopped || generation !== epoch) return;
      if (typeof listing.workspace_generation === 'string') scope = listing.workspace_generation;
      state.checks += 1;
      state.error = '';
      await publish(generation);
      if (stopped || generation !== epoch) return;
      const parked = (Array.isArray(listing.runs) ? listing.runs : [])
        .filter(row => row && row.waiting_native && row.waiting_native.claimed !== true && typeof row.run_id === 'string')
        .map(row => row.run_id);
      const active = (Array.isArray(listing.runs) ? listing.runs : []).some(row =>
        row && !['completed','failed','stopped','interrupted'].includes(row.state));
      const shared = state.shared && (state.shared.browser || state.shared.computer);
      due = now() + (active ? HEARTBEAT_MS : shared ? SHARED_POLL_MS : PUBLISH_SECONDS * 1000);
      for (const runId of parked) {
        // Taking a new action after a stop would strand it; completing one already in hand is
        // still worth doing, which is why this check sits here and not around the result.
        if (stopped) return;
        await drain(runId);
      }
    } catch (error) {
      // A locked or reopened workspace legitimately refuses this loop; say so once, quietly,
      // and keep the timer running so the next unlock resumes without a restart.
      state.error = (error && error.message) || 'The desktop could not reach AIDA';
      scope = null;
      due = now() + PUBLISH_SECONDS * 1000;
    } finally {
      busy = false;
    }
  }

  return {
    state: () => ({ ...state }),
    start() {
      if (timer) return;
      stopped = false;
      epoch += 1;
      timer = setIntervalImpl(() => { if (now() >= due) void tick(); }, HEARTBEAT_MS);
      void tick();
    },
    async stop() {
      stopped = true;
      epoch += 1;
      if (timer) clearIntervalImpl(timer);
      timer = null;
      const scopeToClear = scope;
      scope = null;
      state.shared = null;
      publishedKey = null;
      if (!token || !scopeToClear) return;
      try { await call('/api/agent/targets', { browser: null, computer: null, workspace_generation: scopeToClear }); }
      catch { state.error = 'The shared surfaces could not be cleared'; }
    },
    tick: () => tick(),
  };
}

module.exports = { PUBLISH_SECONDS, HEARTBEAT_MS, SHARED_POLL_MS, MAX_DRAIN, cleanId, createNativeBridge };
