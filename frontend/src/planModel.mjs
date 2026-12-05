/** Reading the CLI's own account answer, without inventing anything it did not say.
 *
 * `/api/accounts` returns what `codex app-server` answered for `account/read` and
 * `account/rateLimits/read`. A missing field stays missing here: an absent meter renders as
 * "not reported" rather than a full bar, because a plan that has not answered is not a plan
 * with allowance left.
 */

export const WINDOW_COPY = {five_hour: '5-hour limit', weekly: 'Weekly limit'};

export function planState(payload) {
  const account = payload?.account || {};
  if (!account.available) return {signedIn: false, tone: 'unknown', line: account.notice || 'Checking your account…'};
  if (!account.signed_in) return {signedIn: false, tone: 'out', line: account.notice || 'Not signed in to a ChatGPT plan'};
  const card = account.account || {};
  const auth = card.kind === 'chatgpt' ? 'ChatGPT' : card.kind === 'apikey' ? 'API key' : card.kind || 'your account';
  return {signedIn: true, tone: 'in', line: `Logged in with ${auth}`,
    who: card.email || card.account_title || 'Signed in',
    plan: card.label || '', accountTitle: card.account_title || 'Personal account', userIdTail: card.user_id_tail || ''};
}

/** The windows in the order the app lists them: the short one first. */
export function planWindows(payload) {
  const windows = payload?.account?.limits?.windows || [];
  return [...windows].sort((a, b) => (a.minutes || 0) - (b.minutes || 0));
}

export function primaryWindow(payload) {
  return planWindows(payload)[0] || null;
}

/** Codex shows "{remainingPercent} left" as the right-hand text on the Usage row. */
export function remainingLabel(payload) {
  const window = primaryWindow(payload);
  return window ? `${window.remaining}% left` : '';
}

export function windowLabel(window) {
  if (!window) return 'Usage';
  return WINDOW_COPY[window.kind] || window.label || 'Usage limit';
}

export function resetCredits(payload) {
  const credits = payload?.account?.reset_credits;
  return credits && credits.available > 0 ? credits : null;
}

/** A reached ceiling is the one thing that must be said plainly, in the app's own words. */
export function limitWarning(payload) {
  const limits = payload?.account?.limits;
  if (!limits) return '';
  if (limits.reached) return 'A usage limit is reached, so a turn waits for the window to reset.';
  if (limits.spend_control) return 'A spend control on the account is reached.';
  return '';
}

export function creditsLine(payload) {
  const limits = payload?.account?.limits;
  if (!limits) return '';
  if (limits.unlimited) return 'Unlimited credit';
  if (limits.has_credits) return `${limits.balance || '0'} credits remaining`;
  return 'No credits on this account';
}

/** Which row this meter belongs to, in the user's words.
 *
 * A Codex meter is only ever read inside the AIDA home of one row, so the sentence names that row:
 * two rows on this Mac can hold two accounts, and a bar for one must not be read as the other's. An
 * absent `home_kind` means the probe was refused or never answered, so nothing is claimed. A trail the
 * CLI left behind and AIDA could not delete is still disclosed; a deleted one needs no banner.
 */
export function meterSource(payload) {
  const account = payload?.account || {};
  if (account.home_kind !== 'row') return '';
  const row = account.account_id ? `${account.account_id}'s own AIDA home` : 'an AIDA Codex home';
  const left = Array.isArray(account.trail_left) && account.trail_left.length
    ? ' · the CLI keeps a diagnostic log there' : '';
  return `${row}${left}`;
}
