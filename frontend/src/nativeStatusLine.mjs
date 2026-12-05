// Name the surface a parked native action is working on, from the tool the server reported.
// A window action happens in another app's window, so saying it is happening "in the AIDA app"
// would point at the wrong window — the one the person is looking at is not AIDA's.
export function nativeStatusLine(row) {
  if (!row) return 'Waiting for the AIDA app on this Mac to finish a window or tab action.';
  const where = String(row.tool || '').startsWith('computer_') ? 'the shared Mac window' : 'the shared browser tab';
  return `Doing “${row.title}” in ${where}.`;
}
