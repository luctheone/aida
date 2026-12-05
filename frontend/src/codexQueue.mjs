/**
 * The per-conversation prompt queue.
 *
 * Codex holds a queue of its own, but AIDA's transcript belongs to this window: while a turn is
 * running a submitted prompt has to be visible, reorderable and deletable before it is steered or
 * sent. That list lives here as a pure reducer so it can be tested without a run, and the caller
 * persists it in its own thread store — never in a backend table.
 */

const clean = value => typeof value === 'string' ? value : '';
const idFor = () => `q-${Math.random().toString(36).slice(2, 9)}`;

export const emptyQueue = () => ({items: [], error: '', sending: ''});

/** A queued prompt keeps its switches so steering later sends what was actually typed. */
export function enqueue(state, {text, options = {}, id = idFor(), at = Date.now()} = {}) {
  const prompt = clean(text).trim();
  if (!prompt) return {...state, error: 'There is nothing to queue.'};
  if (state.items.some(row => row.text === prompt)) return {...state, error: 'That prompt is already queued.'};
  return {...state, error: '', items: [...state.items, {id, text: prompt, options, at}]};
}

export function remove(state, id) {
  return {...state, items: state.items.filter(row => row.id !== id)};
}

export function edit(state, id, text) {
  const prompt = clean(text);
  return {...state, items: state.items.map(row => row.id === id ? {...row, text: prompt} : row)};
}

/** Move one row by offset; an off-the-end move is a no-op rather than a wrap-around surprise. */
export function move(state, id, offset) {
  const index = state.items.findIndex(row => row.id === id);
  if (index < 0) return state;
  const target = index + (Number(offset) || 0);
  if (target < 0 || target >= state.items.length || target === index) return state;
  const items = [...state.items];
  const [row] = items.splice(index, 1);
  items.splice(target, 0, row);
  return {...state, items};
}

export const moveUp = (state, id) => move(state, id, -1);
export const moveDown = (state, id) => move(state, id, 1);

/** Take the row that should go next without removing it: a failed steer must not lose the prompt. */
export function nextPending(state) {
  return state.items.find(row => row.status !== 'sent') || null;
}

/** Mark a row as delivered; the caller drops it only once the route accepted it. */
export function markSent(state, id) {
  return {...state, sending: id, items: state.items.map(row => row.id === id ? {...row, status: 'sent'} : row)};
}

export function settle(state, id) {
  return {...state, sending: '', items: state.items.filter(row => row.id !== id)};
}

/** A refused steer keeps the prompt and states the returned notice verbatim. */
export function refuse(state, id, notice) {
  return {...state, sending: '', error: clean(notice) || 'The steer was not accepted.',
    items: state.items.map(row => row.id === id ? {...row, status: 'pending'} : row)};
}

export function clearError(state) {
  return {...state, error: ''};
}

export function replace(state, items = []) {
  return {...state, items: items.filter(row => clean(row?.id) && clean(row?.text))};
}

/** The reducer shape: `{type, ...}` actions over the same state the helpers above use. */
export function queueReducer(state = emptyQueue(), action = {}) {
  switch (action.type) {
    case 'enqueue': return enqueue(state, action);
    case 'remove': return remove(state, action.id);
    case 'edit': return edit(state, action.id, action.text);
    case 'move': return move(state, action.id, action.offset);
    case 'up': return moveUp(state, action.id);
    case 'down': return moveDown(state, action.id);
    case 'sent': return markSent(state, action.id);
    case 'settle': return settle(state, action.id);
    case 'refuse': return refuse(state, action.id, action.notice);
    case 'clear': return emptyQueue();
    case 'dismiss': return clearError(state);
    case 'replace': return replace(state, action.items);
    default: return state;
  }
}

/** Queue length as the rail says it: one prompt, three prompts. */
export function queueCountLabel(count) {
  if (!count) return 'Nothing queued';
  return `${count} ${count === 1 ? 'prompt' : 'prompts'} waiting`;
}

export default {emptyQueue, enqueue, remove, edit, move, moveUp, moveDown, nextPending, markSent,
  settle, refuse, clearError, replace, queueReducer, queueCountLabel};
