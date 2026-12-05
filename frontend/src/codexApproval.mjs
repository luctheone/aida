/**
 * Approval cards for a run driven by the Codex harness.
 *
 * The child process names the decisions it accepts on the card itself (`decisions`), so this
 * module never invents one: it translates the words the CLI uses into the words the operator reads, and
 * says plainly when a card carries no live option at all. A question card is the opposite case —
 * it has no `decisions`, because its answers are the choices — so it must not be refused as empty.
 */

const clean = value => String(value ?? '');

/** The human word for each decision the installed CLI actually accepts. */
export const DECISION_LABELS = {
  accept: 'Allow once',
  acceptforsession: 'Allow for this session',
  acceptwithexecpolicyamendment: 'Allow and remember this rule',
  applynetworkpolicyamendment: 'Allow network access',
  decline: 'Deny',
  cancel: 'Deny & stop turn',
};

/** What each button means beyond its label, so the title never claims more than the decision. */
export const DECISION_TITLES = {
  accept: 'This one request only. The next one asks again.',
  acceptforsession: 'Requests like this one stay allowed for the rest of this conversation.',
  acceptwithexecpolicyamendment: 'Allows this exact command shape again without asking.',
  applynetworkpolicyamendment: 'Lets this command reach the network for this run.',
  decline: 'Say no. The responder is told you declined and keeps going.',
  cancel: 'Say no and interrupt this turn immediately.',
};

/* The four local-approval verbs already in use keep their exact payloads, so the local-model
   path cannot change behaviour because this card learned about Codex decisions. */
const LEGACY_APPROVE = {approve: {approved: true}, deny: {approved: false},
  deny_stop: {approved: false, decision: 'cancel'}};

export function decisionLabel(decision) {
  return DECISION_LABELS[clean(decision).toLowerCase()] || clean(decision);
}

export function decisionTitle(decision) {
  return DECISION_TITLES[clean(decision).toLowerCase()] || '';
}

/** A button is only drawn for a decision the card actually lists. */
export function decisionButtons(approval) {
  return (Array.isArray(approval?.decisions) ? approval.decisions : [])
    .filter(decision => typeof decision === 'string' && decision)
    .map(decision => ({decision, approved: /^accept/i.test(decision),
      label: decisionLabel(decision), title: decisionTitle(decision),
      tone: /cancel/i.test(decision) ? 'is-danger' : ''}));
}

const TRUTHY = new Set(['true', 'yes', '1', 'on']);

/**
 * Why a card offers nothing clickable, in the words of the record that produced it. An absent
 * kind stays unexplained rather than guessed at, and a question card never lands here.
 */
export function emptyDecisionNotice(approval) {
  if (!approval) return 'There is no request waiting on you right now.';
  if (clean(approval.kind).toLowerCase() === 'question') return '';
  const method = clean(approval.method);
  const title = clean(approval.title);
  const named = method ? `“${method}”` : (title ? `“${title}”` : 'this request');
  return `Codex did not list any decision it would accept for ${named}, so there is nothing to click. `
    + 'Stop the turn to end it.';
}

/** One card per `kind`: the title it arrived with, or the name AIDA uses for that request type. */
export const KIND_TITLE = {
  command: 'Run this command',
  fileChange: 'Apply these file changes',
  permissions: 'Grant extra permissions',
  question: 'Codex is asking you',
  elicitation: 'An MCP server is asking',
  dynamicTool: 'Run an AIDA tool',
};

export function approvalHeading(approval) {
  const title = clean(approval?.title);
  if (title) return title;
  return KIND_TITLE[clean(approval?.kind)] || 'Permission request';
}

/**
 * The exact command lines a card is asking about. The child sends `command` as a string or an
 * argv array; anything else is left out rather than summarised into a guess.
 */
export function approvalCommands(approval) {
  const raw = approval?.params?.command ?? approval?.command;
  if (typeof raw === 'string') return raw.split('\n').filter(line => line.trim()).map(line => line.trim());
  if (Array.isArray(raw)) {
    // An argv array is one command line, whatever it contains: joining with spaces shows the shape
    // of what will run instead of splitting one argument across a line.
    const joined = raw.map(row => (typeof row === 'string' ? row
      : clean(row?.cmd ?? row?.command))).filter(row => row != null && String(row).length).join(' ').trim();
    return joined ? [joined] : [];
  }
  return [];
}

/** The files a `fileChange` card would write, from its own `changes` list. */
export function approvalFiles(approval) {
  const rows = Array.isArray(approval?.params?.changes) ? approval.params.changes
    : Array.isArray(approval?.changes) ? approval.changes : [];
  const out = [];
  for (const row of rows) {
    const path = clean(row?.path ?? row?.file);
    if (!path) continue;
    const kind = clean(row?.kind ?? row?.type);
    out.push({path, kind});
  }
  return out;
}

/**
 * The payload for one button press. A card with `decisions` sends the exact verb the CLI listed
 * plus the legacy boolean, so a resolver that only reads `approved` still works; a card without
 * them sends today's approve/deny body unchanged, which is what keeps the local-model path on the
 * wire it has always used.
 */
export function approvalPayload(approval, decision) {
  const base = {run_id: clean(approval?.run_id), approval_id: clean(approval?.approval_id)};
  const buttons = decisionButtons(approval);
  const row = buttons.find(item => item.decision === decision);
  if (row) return {...base, approved: row.approved, decision};
  const legacy = LEGACY_APPROVE[decision];
  if (!legacy) throw new Error('That decision is not one this card offered.');
  return {...base, ...legacy};
}

/**
 * The answers a question card sends. A secret answer is never put in the body either: it stays a
 * refusal to send until the caller has somewhere safe to put it, because this payload travels to
 * the child process over the same route as everything else.
 */
export function questionPayload(approval, picked = {}) {
  const questions = Array.isArray(approval?.questions) ? approval.questions : [];
  const answers = answersPayload(questions, picked);
  if (!Object.keys(answers).length) return null;
  return {run_id: clean(approval?.run_id), approval_id: clean(approval?.approval_id),
    approved: true, answers};
}

/** Answers become the map the route expects: only non-empty text, keyed by the question's own id. */
export function answersPayload(questions = [], picked = {}) {
  const answers = {};
  for (const question of questions) {
    const id = clean(question?.id);
    if (!id) continue;
    const chosen = [].concat(picked[id] ?? []).map(clean).filter(Boolean);
    if (chosen.length) answers[id] = {answers: chosen};
  }
  return answers;
}

/** A question is answered only when every asked item has a choice. */
export function questionsAnswered(questions = [], picked = {}) {
  const asked = questions.filter(question => clean(question?.id));
  if (!asked.length) return false;
  return asked.every(question => Object.keys(answersPayload([question], picked)).length > 0);
}

/** A secret field is typed, never offered as a selectable option. */
export function isSecretQuestion(question) {
  return TRUTHY.has(clean(question?.isSecret).toLowerCase());
}

/** Seconds left on a parked request, floored at zero so an expired card stops counting down. */
export function expirySeconds(expiresIn, elapsed = 0) {
  const total = Number(expiresIn);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.round(total - Math.max(0, Number(elapsed) || 0)));
}

/** The countdown in the app's own short form: 4:12, not 252 seconds. */
export function expiryLabel(seconds) {
  if (seconds === null) return '';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export default {decisionButtons, decisionLabel, decisionTitle, approvalHeading, approvalCommands,
  approvalFiles, approvalPayload, questionPayload, answersPayload, questionsAnswered,
  isSecretQuestion, emptyDecisionNotice, expirySeconds, expiryLabel};
