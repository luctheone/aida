import test from 'node:test';
import assert from 'node:assert/strict';
import {planState, planWindows, remainingLabel, windowLabel, resetCredits, limitWarning, creditsLine, meterSource} from './planModel.mjs';

const reported = {account: {
  available: true, signed_in: true,
  account: {kind: 'chatgpt', email: 'someone@example.com', plan: 'plus', label: 'Plus',
    account_title: 'Personal account', user_id_tail: 'gyEgZ9'},
  limits: {windows: [
    {kind: 'five_hour', minutes: 300, used: 45, remaining: 55, resets_at: 0, label: '5-hour limit', resets_in: 'Resets in 2h 20m'},
    {kind: 'weekly', minutes: 10080, used: 7, remaining: 93, resets_at: 0, label: 'Weekly limit', resets_in: 'Resets in 6d 16h'}],
    reached: false, spend_control: false, has_credits: false, unlimited: false, balance: '0'},
  reset_credits: {available: 1, titles: ['Full reset (Weekly + 5 hr)']},
  notice: ''}};

test('a signed-in plan says what the CLI actually reported, in the app\'s own words', () => {
  const state = planState(reported);
  assert.equal(state.signedIn, true);
  assert.equal(state.line, 'Logged in with ChatGPT');
  assert.equal(state.plan, 'Plus');
  assert.equal(state.accountTitle, 'Personal account');
  assert.equal(remainingLabel(reported), '55% left');
  // The short window leads, the way the app lists it, regardless of answer order.
  assert.deepEqual(planWindows(reported).map(w => w.kind), ['five_hour', 'weekly']);
  assert.equal(windowLabel(planWindows(reported)[1]), 'Weekly limit');
  assert.deepEqual(resetCredits(reported), {available: 1, titles: ['Full reset (Weekly + 5 hr)']});
});

test('an account that has not answered is never drawn as a plan with allowance left', () => {
  assert.equal(planState({}).signedIn, false);
  assert.equal(planState({}).line, 'Checking your account…');
  assert.equal(remainingLabel({}), '');
  assert.deepEqual(planWindows({}), []);
  assert.equal(resetCredits({account: {reset_credits: {available: 0, titles: []}}}), null);
  const out = planState({account: {available: true, signed_in: false, notice: 'Not signed in to a ChatGPT plan'}});
  assert.deepEqual([out.signedIn, out.line], [false, 'Not signed in to a ChatGPT plan']);
  assert.equal(limitWarning({}), '');
  assert.equal(creditsLine({}), '');
});

test('a ceiling reached is stated instead of a bar being drawn', () => {
  const reached = {account: {available: true, signed_in: true, account: {kind: 'chatgpt'},
    limits: {windows: [{kind: 'weekly', minutes: 10080, used: 100, remaining: 0}], reached: true}}};
  assert.equal(limitWarning(reached), 'A usage limit is reached, so a turn waits for the window to reset.');
  assert.equal(remainingLabel(reached), '0% left');
  const spent = {account: {available: true, signed_in: true, account: {kind: 'apikey'},
    limits: {windows: [], reached: false, spend_control: true}}};
  assert.equal(planState(spent).line, 'Logged in with API key');
  assert.equal(limitWarning(spent), 'A spend control on the account is reached.');
});

test('a meter is named after the row whose AIDA home it was read in', () => {
  const row = {account: {...reported.account, home_kind: 'row', account_id: 'plan-a', trail_pruned: 2, trail_left: []}};
  assert.equal(meterSource(row), "plan-a's own AIDA home");
  // A row home whose litter AIDA could not delete is still disclosed, in the same sentence.
  assert.equal(meterSource({account: {...row.account, trail_left: ['logs_2.sqlite']}}),
    "plan-a's own AIDA home · the CLI keeps a diagnostic log there");
});

test('a refused or unanswered probe claims no source at all', () => {
  // The backend reports home_kind '' when it refused to read anywhere, so the sheet must not invent
  // a meter source — least of all the login this Mac holds outside AIDA.
  assert.equal(meterSource({}), '');
  assert.equal(meterSource({account: {available: false, signed_in: false, notice: 'No row', home_kind: ''}}), '');
  assert.equal(meterSource({account: {home_kind: 'mac-login', account_id: ''}}), '',
    'the Mac login is no longer a readable home, and the projection must not resurrect it');
  assert.equal(planState({account: {available: false, notice: 'No Codex row is signed in'}}).line,
    'No Codex row is signed in');
});
