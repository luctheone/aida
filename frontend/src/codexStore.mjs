/**
 * The Codex rail's reads.
 *
 * Every panel in the conversation-side rail shows what one of `/api/codex/*` actually answered, so
 * the fetch layer lives here where a test can see the exact path and body: `workspace_generation`
 * travels on every POST under the name the route compares, a GET that echoes a different scope is
 * refused rather than painted onto this window, and a failure keeps its own `notice` text instead
 * of becoming a spinner or a made-up value.
 */

const SCOPE = 'workspace_generation';
const clean = value => typeof value === 'string' ? value : '';

const changed = () => Object.assign(new Error('This window belongs to another AIDA session.'),
  {code: 'AIDA_SESSION_CHANGED', workspace_changed: true});

/** Keep only the fields a route documented; an absent optional argument is not sent as empty. */
function only(values = {}) {
  const out = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

const query = values => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(only(values))) params.set(key, String(value));
  const text = params.toString();
  return text ? `?${text}` : '';
};

export function createCodexStore({apiClient, workspaceGeneration = '', demo = false} = {}) {
  const scope = () => ({[SCOPE]: workspaceGeneration});
  const guarded = async promise => {
    if (demo) throw Object.assign(new Error('The fictional example has no Codex engine.'), {demo: true});
    if (!workspaceGeneration) throw Object.assign(new Error('Codex runs need an unlocked AIDA workspace.'),
      {scope: true});
    const result = await promise;
    // A read that lands after the workspace rotated describes a vault this window no longer has.
    if (result && result.workspace_generation && result.workspace_generation !== workspaceGeneration) throw changed();
    return result;
  };
  const post = (path, payload) => guarded(apiClient(path, {...only(payload), ...scope()}));
  const get = path => guarded(apiClient(path));

  return {
    accounts: () => get('/codex/accounts'),
    /** Census and disk are the two reads that state what the homes hold, so they stay separate verbs. */
    accountAction: (action, {account_id = '', label = '', confirm = '', login_method = '', login_id = ''} = {}) =>
      post('/codex/accounts', {action, account_id, label, confirm, login_method, login_id}),
    models: accountId => get(`/codex/models${query({account_id: accountId})}`),
    threads: ({accountId = '', cwd = ''} = {}) => get(`/codex/threads${query({account_id: accountId, cwd})}`),
    threadAction: (action, {account_id = '', thread_id = '', name = '', command = '', target = ''} = {}) =>
      post('/codex/threads', {action, account_id, thread_id, name, command, target}),
    catalogs: (kind, accountId) => get(`/codex/catalogs${query({kind, account_id: accountId})}`),
    goal: (action, {account_id = '', thread_id = '', objective = '', token_budget} = {}) =>
      post('/codex/goal', {action, account_id, thread_id, objective,
        ...(Number.isFinite(Number(token_budget)) && Number(token_budget) > 0 ? {token_budget: Number(token_budget)} : {})}),
    turn: (action, {account_id = '', thread_id = '', text = ''} = {}) =>
      post('/codex/turn', {action, account_id, thread_id, ...(clean(text) ? {text} : {})}),
    report: () => get('/codex/report'),
    files: ({accountId = '', path = '', cwd = ''} = {}) => get(`/codex/files${query({account_id: accountId, path, cwd})}`),
    file: ({path = '', cwd = '', accountId = ''} = {}) =>
      get(`/codex/files${query({file: path, cwd, account_id: accountId})}`),
    /** A path relative to the authorised work area; containment is the route's rule, not ours. */
    attachments: ({accountId = '', threadId = ''} = {}) =>
      get(`/codex/attachments${query({account_id: accountId, thread_id: threadId})}`),
    attach: ({accountId = '', thread_id = '', path = '', kind = 'localFile'} = {}) =>
      post('/codex/attachments', {account_id: accountId, thread_id, path, kind}),
  };
}

/** One store per api client and workspace scope, exactly like the run store. */
const stores = new WeakMap();
export function codexStore(options = {}) {
  const key = `${options.demo ? 'demo' : 'private'}:${options.workspaceGeneration || ''}`;
  const scopes = stores.get(options.apiClient) || new Map();
  stores.set(options.apiClient, scopes);
  if (!scopes.has(key)) scopes.set(key, createCodexStore(options));
  return scopes.get(key);
}

/**
 * A rail section is never allowed to show nothing while saying nothing failed. This picks the one
 * sentence a response or an error provides: its `notice`, then a thrown message, then the honest
 * "reported nothing" line — never a placeholder number.
 */
export function readNotice(result, error, fallback = 'Nothing reported yet.') {
  if (error) return clean(error.notice) || clean(error.message) || fallback;
  const notice = clean(result?.notice) || clean(result?.error);
  if (notice) return notice;
  return fallback;
}

/** The child rows a report actually listed, with the keys `CodexChild.report()` really sends. */
export function poolRows(report) {
  const children = Array.isArray(report?.pool?.children) ? report.pool.children : [];
  return children.map(row => ({pid: row?.pid ?? null, alive: row?.alive !== false,
    account_id: clean(row?.account_id),
    // `idle_seconds` is when the child last took an RPC; an absent one means the report predates a spawn.
    idle_seconds: Number.isFinite(row?.idle_seconds) ? row.idle_seconds : null,
    dead_reason: clean(row?.dead),
    // The child names the logs it removed; a missing key means AIDA has not swept this home yet, so it
    // counts zero rather than implying the home never accumulated a log.
    logs_pruned: Array.isArray(row?.diagnostics_pruned) ? row.diagnostics_pruned.length : 0}));
}

export default {createCodexStore, codexStore, readNotice, poolRows};
