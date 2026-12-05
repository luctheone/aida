/**
 * The composer's keys, in Codex's order.
 *
 * Enter sends, Shift+Enter is a newline, Escape stops the running turn and does nothing when idle,
 * ⌘K opens the model picker, ⌘Enter steers the live turn instead of queueing, ArrowUp recalls the
 * last prompt only from an empty field (so it never eats a cursor move inside typed text). A modal
 * sheet owns the window while it is open, so none of these reach the composer from behind it.
 *
 * Two owners read this one table: the field answers send/steer/stop/history, the window answers
 * ⌘K/⌘N/⌘B. A field that claims a window chord calls preventDefault() first, and keyAction reads a
 * prevented key as nothing — so the handler that acts never sees it. Claim only what you answer.
 */

const clean = value => typeof value === 'string' ? value : '';

export function keyAction(event, {busy = false, hasText = false, composing = false} = {}) {
  if (!event || event.defaultPrevented) return '';
  const key = clean(event.key);
  const meta = event.metaKey === true || event.ctrlKey === true;
  const shift = event.shiftKey === true;
  const alt = event.altKey === true;

  // ⌘-chords are the only global ones, and only bare ones: ⌘⇧K is someone else's shortcut.
  if (meta && !shift && !alt) {
    // ⌘Enter is the steer chord, so the chord table must not swallow it the way it rejects ⌘T.
    // An IME still owns the key: stealing ⌘Enter mid-composition would send half a word.
    if (key === 'Enter' && !composing && event.isComposing !== true) return busy ? 'steer' : 'send';
    if (key.toLowerCase() === 'k') return 'models';
    if (key.toLowerCase() === 'n' && !busy) return 'new';
    if (key.toLowerCase() === 'b') return 'sidebar';
    return '';
  }

  if (composing || event.isComposing === true || event.nativeEvent?.isComposing === true) return '';

  if (key === 'Escape') return busy ? 'stop' : '';
  if (key === 'Enter') {
    if (meta) return busy ? 'steer' : 'send';
    if (shift) return 'newline';
    return 'send';
  }
  if (key === 'ArrowUp' && !shift && !alt && !meta && !hasText) return 'history';
  return '';
}

/** The chords the window answers: ⌘K, ⌘N, ⌘B belong to its own handler. */
export const WINDOW_ACTIONS = new Set(['models', 'new', 'sidebar']);

/** Whether the field itself acts on a key. A newline is the textarea's, a chord is the window's. */
export function fieldClaims(action) {
  return Boolean(action) && action !== 'newline' && !WINDOW_ACTIONS.has(action);
}

/** Whether a keydown should be read at all while a modal sheet is up. */
export function allowsGlobalKey(event, {modalOpen = false} = {}) {
  if (!modalOpen) return true;
  return clean(event?.key) === 'Escape';
}

/** The recall rule: only an untouched field borrows the last submitted prompt. */
export function recallLast(value, history = []) {
  if (clean(value).trim()) return null;
  return history.find(row => clean(row).trim()) || null;
}

export default {keyAction, allowsGlobalKey, recallLast, WINDOW_ACTIONS, fieldClaims};
