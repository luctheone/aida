// Report the selected window capability without guessing why macOS refused it.
const GRANT_HINT = 'Allow AIDA in macOS Settings → Privacy & Security → Accessibility to use controls. '
  + 'Screen Recording is a separate permission needed only for screenshots.';

export function windowReadLine(state) {
  if (!state) return 'AIDA has not checked what macOS lets it see in a window yet.';
  if (state.installed === false) {
    return 'This build of AIDA has no window helper, so it cannot read or control a Mac window.';
  }
  if (state.read === 'unread') return 'Accessibility is available. Share a window to read its controls; Screen Recording is only needed for screenshots.';
  if (state.read === 'tree') {
    return 'AIDA reads the controls of a shared window as text: names, roles and positions. '
      + 'It takes a picture only when a control list cannot show something.';
  }
  if (state.read === 'menu') {
    return 'macOS lets AIDA read this app’s menus as text — commands, positions and what is disabled — '
      + 'but not the contents of its window, so it works through menus and takes a picture for the rest.';
  }
  if (state.read === 'pixels') {
    return 'macOS shows AIDA this window as a picture but not as controls, so it works from screenshots: '
      + 'more tokens, and it must look again after every action.';
  }
  if (state.permission === 'denied') {
    return `AIDA is not allowed in macOS Accessibility, so it cannot read or press window controls. ${GRANT_HINT}`;
  }
  if (state.permission === 'restricted') {
    return `macOS has not granted screen capture to this build. ${GRANT_HINT}`;
  }
  return state.error || 'AIDA has not checked what macOS lets it see in a window yet.';
}
