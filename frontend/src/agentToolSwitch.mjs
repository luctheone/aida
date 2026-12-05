/**
 * The Tools switch in the agent composer.
 *
 * Three different things can stop a run from using AIDA tools, and the composer used to blame
 * the wrong one: an unread permission record read as "tools are off in Permissions", and a
 * responder that is never sent tool declarations read as an available switch. This module owns
 * which reason is true and what words may claim it. The demo scope has no real record, so its
 * caller keeps refusing the switch rather than letting these sentences describe it.
 */

const COPY = {
  reading: {
    line: '',
    title: 'Reading your agent tool settings on this Mac…',
    route: 'permissions',
  },
  permissions: {
    line: 'Agent tools are off in Permissions.',
    title: 'Turn on Agent tools in Permissions first.',
    route: 'permissions',
  },
  folder: {
    line: 'Choose a coding folder or share a browser tab or Mac window.',
    title: 'Choose a coding folder or share a tab/window in Permissions first.',
    route: 'permissions',
  },
  responder: {
    line: 'This responder carries no AIDA tools. Use Codex for file and desktop tools, or choose a tool-enabled responder.',
    title: 'This responder carries no AIDA tools.',
    route: 'models',
  },
  available: {
    line: '',
    title: 'Off for this run — click to let it use AIDA tools on this Mac.',
    route: '',
  },
  on: {
    line: '',
    title: 'This run may use AIDA tools on this Mac.',
    route: '',
  },
};

/** `supportsTools` stays undefined until the Models read lands, so absence must not refuse. */
export function toolBlockReason({permissions, supportsTools, shared} = {}) {
  const saved = permissions?.state;
  if (!saved) return 'reading';
  if (!saved.tools_enabled) return 'permissions';
  const native = (saved.browser_use && shared?.browser) || (saved.computer_use && shared?.computer);
  if (!saved.selected_folder && !native) return 'folder';
  return supportsTools === false ? 'responder' : 'available';
}

/**
 * What a composer switch reads when a thread is reopened: the last run's own record of that
 * switch, until this session makes an explicit choice. A fresh thread has no record, so every
 * switch starts off. `toolsOn` is the switch name on a folded turn.
 */
export function resumedSwitchOn(turns = [], manual = null, key = 'toolsOn') {
  if (manual !== null) return manual;
  const last = turns.filter(turn => turn.role === 'assistant').at(-1);
  return last?.[key] === true;
}

export function resumedToolsOn(turns = [], manual = null) {
  return resumedSwitchOn(turns, manual, 'toolsOn');
}

/**
 * `{block, line, title, route, allowed}` for the composer's Tools switch.
 * `line` is the only sentence the block carries, and it stays empty while the record is unread,
 * so the composer never shows an explanation it has not earned.
 */
export function toolSwitchState({toolsOn = false, permissions, supportsTools, shared} = {}) {
  const reason = toolBlockReason({permissions, supportsTools, shared});
  if (reason === 'available') {
    return {block: '', line: '', route: '', allowed: true, ...(toolsOn ? COPY.on : COPY.available)};
  }
  const copy = COPY[reason];
  return {block: reason, line: copy.line, title: copy.title, route: copy.route, allowed: false};
}

export default {toolBlockReason, toolSwitchState, resumedSwitchOn, resumedToolsOn};
