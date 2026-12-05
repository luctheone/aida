/**
 * The Codex harness events folded into what the transcript draws.
 *
 * `/api/agent/events` already carries `meta`, `delta`, `tool`, `approval`, `notice`, `error`,
 * `end` and `usage`; a run driven by the installed `codex app-server` adds reasoning, plan items,
 * live command output, a turn-level diff, token counters, a goal, rate-limit windows and the
 * child's own turn/thread signals. This module turns those into ordered blocks attached to the
 * assistant turn, so one projection function is testable without a DOM and the existing step rows
 * keep working for a local-model run.
 */

const clean = value => typeof value === 'string' ? value : '';
const number = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Events that carry visible Codex content rather than a plain step row. */
export const CODEX_EVENT_TYPES = ['reasoning', 'plan', 'plan_delta', 'output', 'diff', 'usage',
  'goal', 'limits', 'turn', 'thread', 'signal', 'hook', 'mcp', 'terminal', 'end_turn'];

/** A responder name that means the Codex harness answered, read only from the run's own meta. */
export function engineFromMeta(meta = {}) {
  const declared = clean(meta.engine).toLowerCase();
  const raw = (declared === 'aida' ? clean(meta.provider) : declared || clean(meta.provider)).toLowerCase();
  if (!raw) return 'unknown';
  if (raw === 'codex' || raw.startsWith('codex:') || raw.includes('app-server')
    || raw.includes('harness')) return 'codex';
  if (raw === 'gemini' || raw === 'agy') return 'gemini';
  if (raw === 'local' || raw.startsWith('local:') || raw.startsWith('ollama')) return 'local';
  if (raw.startsWith('endpoint:') || raw.startsWith('bridge:')) return 'metered';
  return 'other';
}

/** The one sentence the thread may say about who ran it. Never inferred from anything else. */
export const ENGINE_LINE = {
  gemini: 'Your Google plan, answered by the Antigravity CLI.',
  codex: 'Running on the Codex harness on this Mac.',
  local: 'Running on AIDA\'s local-model tool loop.',
  metered: 'Running on the responder you selected, through AIDA\'s tool loop.',
  other: 'Running on a responder AIDA did not name.',
  unknown: 'This run has not reported its engine yet.',
};

export function engineLabel(engine) {
  return {gemini: 'Gemini plan', codex: 'Codex harness', local: 'Local model', metered: 'Selected responder',
    other: 'Other responder', unknown: 'Engine not reported'}[engine] || engine;
}

const blockId = kind => `${kind}-${Math.random().toString(36).slice(2, 8)}`;

/** Live stdout for one item id, appended until it reaches the cap the backend already bounded. */
const OUTPUT_CAP = 24000;
const TRUNCATED = '\n… [truncated by AIDA]';
function appendOutput(current, addition) {
  const next = current + addition;
  if (next.length <= OUTPUT_CAP) return next;
  // Once a block is capped it stays capped: an unbounded command would otherwise grow the
  // transcript on every poll, and re-slicing each time would drop the marker's position.
  if (current.endsWith(TRUNCATED)) return current;
  return `${next.slice(0, OUTPUT_CAP)}${TRUNCATED}`;
}

function findCommand(turn, itemId) {
  if (!itemId) return null;
  const blocks = turn.blocks || [];
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const row = blocks[index];
    if (row.kind === 'command' && row.itemId === itemId) return row;
  }
  return null;
}

function upsertPlan(turn, steps) {
  const blocks = turn.blocks || [];
  const existing = blocks.find(row => row.kind === 'plan');
  if (existing) {
    existing.steps = steps;
    return turn;
  }
  return {...turn, blocks: [...blocks, {id: blockId('plan'), kind: 'plan', steps}]};
}

/** Fold one logged event into the turn it describes. Returns a new turn object. */
export function applyCodexEvent(turn, event) {
  const row = {...turn};
  const type = clean(event?.type);

  if (type === 'reasoning') {
    const text = clean(event.text);
    if (!text) return row;
    const blocks = row.blocks || [];
    const last = blocks.at(-1);
    if (last?.kind === 'reasoning' && last.open) {
      return {...row, blocks: [...blocks.slice(0, -1), {...last, text: last.text + text}]};
    }
    return {...row, blocks: [...blocks, {id: blockId('reasoning'), kind: 'reasoning', text, open: true}]};
  }

  if (type === 'plan') return upsertPlan(row, (Array.isArray(event.steps) ? event.steps : []).map(clean).filter(Boolean));
  if (type === 'plan_delta') {
    const text = clean(event.text);
    if (!text) return row;
    // A streamed plan arrives in pieces that may split a word across two events: the unfinished
    // tail is held in `buffer` and only joins the checklist once its newline lands, so the list
    // updates in place instead of flashing half a step.
    const blocks = row.blocks || [];
    const existing = blocks.find(item => item.kind === 'plan');
    const buffer = `${existing?.buffer || ''}${text}`;
    const lines = buffer.split('\n');
    const partial = buffer.endsWith('\n') ? '' : lines.pop();
    const steps = [...(existing?.steps || []), ...lines.map(step => step.trim()).filter(Boolean)];
    const plan = {id: existing?.id || blockId('plan'), kind: 'plan',
      steps: steps.filter((step, index, all) => all.indexOf(step) === index),
      // The tail is kept exactly as it arrived — no added newline, or the next chunk would read
      // as complete and split one step across two list items.
      buffer: partial || ''};
    return {...row, blocks: [...blocks.filter(item => item.kind !== 'plan'), plan]};
  }

  if (type === 'output') {
    const text = clean(event.text);
    const itemId = clean(event.item_id);
    const blocks = row.blocks || [];
    const target = findCommand(row, itemId);
    if (target) {
      return {...row, blocks: blocks.map(item => item === target
        ? {...item, stream: clean(event.stream) || item.stream, text: appendOutput(item.text, text)} : item)};
    }
    return {...row, blocks: [...blocks, {id: blockId('command'), kind: 'command', itemId,
      stream: clean(event.stream) || 'command', text: appendOutput('', text)}]};
  }

  if (type === 'diff') {
    const diff = clean(event.diff);
    if (!diff) return row;
    const blocks = row.blocks || [];
    const existing = blocks.find(item => item.kind === 'diff');
    if (existing) return {...row, blocks: blocks.map(item => item === existing ? {...item, diff} : item)};
    return {...row, blocks: [...blocks, {id: blockId('diff'), kind: 'diff', diff}]};
  }

  if (type === 'usage') {
    // The route carries `metrics` for a Codex turn and the plain counters for the local loop's
    // `done`, so both spellings land in one record instead of a counter silently reading zero.
    const metrics = (event.metrics && typeof event.metrics === 'object' ? event.metrics : {})
      || (event.usage && typeof event.usage === 'object' ? event.usage : {});
    const merged = {...(row.usageMetrics || {}), ...metrics};
    // A turn-level usage event must not erase the answer's own token line that `Turn` already reads.
    if (metrics.input_tokens != null || metrics.output_tokens != null) row.usage = metrics;
    return {...row, usageMetrics: merged};
  }

  if (type === 'goal') {
    if (clean(event.state) === 'cleared') return {...row, goal: null};
    const goal = event.goal && typeof event.goal === 'object' ? event.goal : {};
    return {...row, goal: {objective: clean(goal.objective), status: clean(goal.status),
      tokensUsed: number(goal.tokensUsed), timeUsedSeconds: number(goal.timeUsedSeconds),
      tokenBudget: number(goal.tokenBudget)}};
  }

  if (type === 'limits') {
    const limits = event.limits && typeof event.limits === 'object' ? event.limits : {};
    // The CLI nests the windows under `rateLimits` on some notifications and flat on others; take
    // whichever it actually sent, because a missing window renders as "no window reported".
    const windows = limits.windows || limits.rateLimits?.windows || [];
    return {...row, limits: {...limits, windows}};
  }

  if (type === 'turn') return {...row, turnId: clean(event.turn_id), turnState: clean(event.state)};
  if (type === 'thread') return {...row, codexThreadId: clean(event.thread_id)};

  if (type === 'signal') {
    const signal = clean(event.signal);
    if (!signal) return row;
    const signals = {...(row.signals || {})};
    signals[signal] = (signals[signal] || 0) + 1;
    return {...row, signals, queueChanged: signal.includes('queue/changed') ? true : row.queueChanged};
  }

  if (type === 'hook' || type === 'mcp' || type === 'terminal') {
    const blocks = row.blocks || [];
    const detail = type === 'hook' ? [clean(event.tool), clean(event.status), clean(event.detail)].filter(Boolean).join(' · ')
      : type === 'mcp' ? clean(event.detail)
        : clean(event.text);
    // A hook reports progress on the run it belongs to, so a status-only event updates that row
    // instead of stacking a card that says nothing but "done". The tool name carries over from the
    // row, because the follow-up notification does not repeat it.
    if (type === 'hook') {
      const rows = blocks.filter(item => item.kind === 'hook');
      // The row this notification belongs to is the one for the same tool; a bare status updates
      // the hook still in flight rather than rewriting whichever card happens to come first.
      const existing = rows.find(item => clean(event.tool) && item.tool === clean(event.tool))
        || (clean(event.tool) ? undefined
          : rows.findLast?.(item => !/· (done|failed)$/.test(item.detail)));
      if (existing) {
        if (!detail) return row;
        const named = clean(event.tool) ? detail : [existing.tool, clean(event.status)].filter(Boolean).join(' · ');
        return {...row, blocks: blocks.map(item => item === existing ? {...item, detail: named} : item)};
      }
    }
    if (!detail) return row;
    return {...row, blocks: [...blocks,
      {id: blockId(type), kind: type, detail, ...(type === 'hook' ? {tool: clean(event.tool)} : {})}]};
  }

  if (type === 'end_turn') {
    // The child finished a turn but the run keeps going: close the open reasoning so the block
    // stops being treated as streaming, and record what the turn cost.
    const blocks = (row.blocks || []).map(item => item.kind === 'reasoning' ? {...item, open: false} : item);
    return {...row, blocks, turns: [...(row.turns || []), {status: clean(event.status),
      durationMs: number(event.duration_ms), commandMs: number(event.command_ms)}]};
  }

  if (type === 'meta') {
    row.engine = engineFromMeta(event);
    // A meta with no engine field must not leave a stale claim from an earlier run on this turn.
    if (!event.engine && !event.provider) row.engine = 'unknown';
    row.codexAccountId = clean(event.account_id) || row.codexAccountId;
    row.codexModel = clean(event.model) || row.codexModel;
    return row;
  }

  return row;
}

/** Fold a whole batch. Blocks stay in arrival order; a plan replaces itself in place. */
export function foldCodexEvents(turn, events) {
  let row = {blocks: [], signals: {}, turns: [], engine: 'unknown', ...turn};
  for (const event of events || []) row = applyCodexEvent(row, event);
  // Any block still flagged open at the end of a batch simply has nothing more to stream; keeping
  // the flag would make a finished answer look like it is still thinking.
  if (row.blocks?.some(item => item.kind === 'reasoning' && item.open)) {
    row = {...row, blocks: row.blocks.map(item =>
      item.kind === 'reasoning' ? {...item, open: false} : item)};
  }
  return row;
}

/** Token counters in the app's short form: 12.4k, never a fabricated zero-width number. */
export function tokenCount(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return '';
  if (parsed >= 1e6) return `${(parsed / 1e6).toFixed(parsed >= 1e7 ? 0 : 1)}M`;
  if (parsed >= 1e3) return `${(parsed / 1e3).toFixed(parsed >= 1e4 ? 0 : 1)}k`;
  return String(parsed);
}

/** One line for the counters a `usage` event actually reported. */
export function usageLine(metrics = {}) {
  const parts = [['in', metrics.inputTokens], ['out', metrics.outputTokens],
    ['total', metrics.totalTokens], ['cached', metrics.cachedInputTokens]]
    .filter(([, value]) => Number.isFinite(Number(value)) && Number(value) > 0)
    .map(([label, value]) => `${tokenCount(value)} ${label}`);
  return parts.join(' · ');
}

/** Seconds as Codex writes them: 48s, 7m, 1h 4m. */
export function elapsedLabel(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}m`;
}

/** The goal row's honest fraction: a missing budget reads as unbudgeted, not as unlimited. */
export function goalProgress(goal) {
  if (!goal) return null;
  const used = number(goal.tokensUsed);
  const budget = number(goal.tokenBudget);
  if (!budget) return {used: tokenCount(used), budget: '', percent: 0, unbudgeted: true};
  return {used: tokenCount(used), budget: tokenCount(budget),
    percent: Math.min(100, Math.round((used / budget) * 100)), unbudgeted: false,
    elapsed: elapsedLabel(goal.timeUsedSeconds)};
}

export default {applyCodexEvent, foldCodexEvents, engineFromMeta, engineLabel, ENGINE_LINE,
  usageLine, tokenCount, elapsedLabel, goalProgress};
