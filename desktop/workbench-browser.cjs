'use strict';

const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');

const WORLD_ID = 732;
const TAB_LIMIT = 12;
const SHARE_MS = 10 * 60 * 1000;

function localHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function privateHost(host) {
  if (host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal') ||
      host === 'localhost' || (!host.includes('.') && !host.includes(':'))) return true;
  const address = host.replace(/^\[|\]$/g, '');
  const ip = isIP(address);
  if (ip === 6) return true; // Explicit ::1 is handled before this check.
  if (ip !== 4) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 0 || first === 10 || first === 127 ||
    (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127) ||
    first >= 224;
}

function browserURL(value, aidaOrigin, localOrigin = '', permitLocal = false) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f]/.test(value))
    throw new Error('Enter a valid web address.');
  let url;
  try { url = new URL(value); }
  catch { throw new Error('Enter a complete web address.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Use an HTTP or HTTPS address without embedded credentials.');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const aida = new URL(aidaOrigin);
  if (url.origin === aida.origin || (localHost(host) && url.port === aida.port))
    throw new Error('AIDA’s private workspace cannot open inside the browser.');
  if (localHost(host)) {
    if (!url.port || (!permitLocal && url.origin !== localOrigin))
      throw new Error('Open a localhost development address directly from the address bar.');
  } else if (privateHost(host)) {
    throw new Error('This address is outside the browser’s web scope.');
  }
  return url;
}

function publicPageURL(value) {
  try {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

// These functions run in one isolated Chromium world. Site scripts cannot
// manufacture AIDA handles, although page text and control labels are untrusted.
function inspectPage() {
  const candidates = document.querySelectorAll('a[href],button,input,textarea,[role="button"],[role="link"],[role="textbox"]');
  const controls = [];
  const handles = new Map();
  let scanned = 0;
  for (const element of candidates) {
    if (++scanned > 1800 || controls.length >= 60) break;
    if (!element.checkVisibility() || element.closest('[hidden], [inert], [aria-hidden="true"]') ||
        element.matches(':disabled,[aria-disabled="true"]')) continue;
    const role = element.getAttribute('role') || element.localName;
    const input = element.matches('input,textarea,[role="textbox"]');
    if (element.matches('input[type="password"],input[type="file"],input[type="hidden"]') ||
        (input && /password|one-time-code|cc-|webauthn/i.test(element.autocomplete || ''))) continue;
    const label = (element.getAttribute('aria-label') || element.innerText ||
      element.labels?.[0]?.innerText || element.getAttribute('placeholder') ||
      element.getAttribute('title') || element.getAttribute('value') || '').trim().slice(0, 180);
    if (/password|passcode|verification code|security code|credit card/i.test(label)) continue;
    const id = String(controls.length + 1);
    const href = element.matches('a[href]') ? element.href : '';
    handles.set(id, {element, href, type: element.getAttribute('type')});
    controls.push({id, role, label});
  }
  globalThis.aidaBrowserHandles = {href: location.href, handles};
  return {text: (document.body?.innerText || '').trim().slice(0, 12_000), controls};
}

function useControl(id, tool, text, deadline) {
  if (Date.now() >= deadline) throw new Error('This browser approval expired.');
  const registry = globalThis.aidaBrowserHandles;
  const entry = registry?.href === location.href ? registry.handles.get(id) : null;
  if (!entry?.element.isConnected || !entry.element.checkVisibility() ||
      entry.element.closest('[hidden], [inert], [aria-hidden="true"]') ||
      entry.element.matches(':disabled,[aria-disabled="true"]') ||
      entry.element.getAttribute('type') !== entry.type)
    throw new Error('This page control changed. Inspect the page again.');
  const element = entry.element;
  if (tool === 'browser_click') {
    if (entry.href && (element.href !== entry.href || new URL(entry.href).origin !== location.origin))
      throw new Error('Use the address bar to open a link on another site.');
    element.click();
    return true;
  }
  if (!element.matches('textarea,input:not([type]),input[type="text"],input[type="search"],input[type="url"]') ||
      element.readOnly || /password|one-time-code|cc-|webauthn/i.test(element.autocomplete || ''))
    throw new Error('This control does not accept text entry from AIDA.');
  const prototype = element.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, text);
  element.dispatchEvent(new Event('input', {bubbles: true}));
  element.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
}

function createWorkbenchBrowser({WebContentsView, session, getWindow, origin, publish}) {
  const tabs = new Map();
  let activeId = null;
  let grant = null;
  let expiryTimer = null;
  let attached = null;
  let bounds = null;
  let error = '';

  function state() {
    return {
      tabs: [...tabs.values()].map(({id, contents, pendingURL}) => ({
        id, title: contents.getTitle().slice(0, 180) || (pendingURL ? 'Loading…' : 'New tab'),
        url: contents.getURL() || pendingURL || '', loading: contents.isLoading(),
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
      })),
      activeId, sharedTabId: grant?.id ?? null, sharedTargetId: grant?.targetId ?? null,
      sharedUntil: grant?.until ?? null, error,
    };
  }

  function revoke() {
    clearTimeout(expiryTimer);
    if (grant) tabs.get(grant.id)?.handles.clear();
    grant = null;
  }

  function syncView() {
    const parent = getWindow();
    const tab = tabs.get(activeId);
    const next = parent && !parent.isDestroyed() && parent.isVisible() && !parent.isMinimized() && bounds &&
      tab?.contents.getURL() && !tab.contents.isCrashed() ? tab.view : null;
    if (attached && attached !== next && parent && !parent.isDestroyed()) parent.contentView.removeChildView(attached);
    if (next && parent && !parent.isDestroyed()) {
      if (attached !== next) parent.contentView.addChildView(next);
      const frame = parent.getContentBounds();
      const x = Math.max(0, Math.min(bounds.x, frame.width));
      const y = Math.max(0, Math.min(bounds.y, frame.height));
      next.setBounds({x, y, width: Math.max(0, Math.min(bounds.width, frame.width - x)),
        height: Math.max(0, Math.min(bounds.height, frame.height - y))});
    }
    attached = next;
  }

  function notify() {
    syncView();
    publish();
  }

  function newTab() {
    if (tabs.size >= TAB_LIMIT) throw new Error('Close a tab before opening another one.');
    const id = randomUUID();
    const isolated = session.fromPartition(`aida-browser-${id}`, {cache: false});
    const view = new WebContentsView({webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      navigateOnDragDrop: false, spellcheck: false, devTools: false,
    }});
    view.setBackgroundColor('#202020');
    const contents = view.webContents;
    const tab = {id, view, contents, localOrigin: '', pendingURL: '', handles: new Map(), generation: 0};
    const check = (url, isMainFrame = false) => {
      const destination = browserURL(url, origin(), tab.localOrigin);
      if (isMainFrame && grant?.id === id && destination.origin !== grant.origin) revoke();
    };
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    isolated.on('will-download', event => event.preventDefault());
    isolated.webRequest.onBeforeRequest({urls: ['*://*/*']}, (details, callback) => {
      try { check(details.url, details.resourceType === 'mainFrame'); callback({cancel: false}); }
      catch { callback({cancel: true}); }
    });
    contents.setWindowOpenHandler(() => ({action: 'deny'}));
    contents.on('will-attach-webview', event => event.preventDefault());
    const guard = (event, url, _same, main) => {
      const candidate = event.url ?? url;
      if (candidate === 'about:blank' && !(event.isMainFrame ?? main)) return;
      try { check(candidate, event.isMainFrame ?? main ?? true); }
      catch (failure) { event.preventDefault(); if (activeId === id) {error = failure.message; notify();} }
    };
    contents.on('will-frame-navigate', guard);
    contents.on('will-redirect', guard);
    contents.on('did-start-navigation', (event, _url, _same, main) => {
      if (!(event.isMainFrame ?? main ?? true)) return;
      tab.generation++;
      tab.handles.clear();
    });
    contents.on('did-navigate', () => {tab.pendingURL = ''; notify();});
    for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate-in-page', 'page-title-updated']) contents.on(event, notify);
    contents.on('did-fail-load', (_event, code, _description, _url, main) => {
      if (main && code !== -3) {tab.pendingURL = ''; if (activeId === id) error = 'The page could not be loaded.'; notify();}
    });
    contents.on('render-process-gone', () => {
      if (grant?.id === id) revoke();
      if (activeId === id) error = 'This tab stopped responding. Reload it to continue.';
      notify();
    });
    tabs.set(id, tab);
    select(id);
    return tab;
  }

  function select(id) {
    if (!tabs.has(id)) throw new Error('That browser tab has closed.');
    if (activeId !== id) revoke();
    activeId = id;
    error = '';
    notify();
  }

  function close(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    if (grant?.id === id) revoke();
    tabs.delete(id);
    if (id === activeId) activeId = [...tabs.keys()].at(-1) ?? null;
    notify();
    tab.contents.close({waitForBeforeUnload: false});
  }

  async function navigate(tab, address, manual) {
    if (!tab) throw new Error('Open a browser tab first.');
    const url = browserURL(address, origin(), tab.localOrigin, manual);
    if (manual) {
      if (grant?.id === tab.id && url.origin !== grant.origin) revoke();
      tab.localOrigin = localHost(url.hostname) ? url.origin : '';
    } else if (grant?.origin !== url.origin) {
      throw new Error('Open this site and share its tab before asking AIDA to navigate there.');
    }
    error = '';
    tab.pendingURL = url.href;
    notify();
    try { await tab.contents.loadURL(url.href); }
    catch { if (tab.pendingURL === url.href) tab.pendingURL = ''; throw new Error('The page could not be loaded.'); }
  }

  function command(name, data) {
    const active = tabs.get(activeId);
    switch (name) {
    case 'browserState': break;
    case 'browserOpen':
    case 'browserNew': {
      const tab = name === 'browserOpen' && active ? active : newTab();
      if (data.url) void navigate(tab, data.url, true).catch(failure => {if (activeId === tab.id) {error = failure.message; notify();}});
      break;
    }
    case 'browserSelect': select(data.id); break;
    case 'browserClose': close(data.id); break;
    case 'browserNavigate':
      if (!active) throw new Error('Open a browser tab first.');
      void navigate(active, data.url, true).catch(failure => {if (activeId === active.id) {error = failure.message; notify();}});
      break;
    case 'browserBack':
      if (active?.contents.navigationHistory.canGoBack()) {revoke(); active.contents.navigationHistory.goBack();}
      break;
    case 'browserForward':
      if (active?.contents.navigationHistory.canGoForward()) {revoke(); active.contents.navigationHistory.goForward();}
      break;
    case 'browserReload': active?.contents.reload(); break;
    case 'browserShare': {
      if (!active || active.id !== data.id || active.contents.isLoading()) throw new Error('Choose the loaded tab you want to share.');
      const url = browserURL(active.contents.getURL(), origin(), active.localOrigin);
      revoke();
      grant = {id: active.id, targetId: randomUUID(), origin: url.origin, until: Date.now() + SHARE_MS};
      expiryTimer = setTimeout(() => {revoke(); notify();}, SHARE_MS);
      break;
    }
    case 'browserUnshare': revoke(); break;
    case 'browserBounds': {
      if (!data.visible) {bounds = null; syncView(); return state();}
      const {x, y, width, height} = data;
      if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1)
        throw new Error('Invalid browser viewport.');
      bounds = {x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height)};
      syncView();
      return state();
    }
    default: throw new Error('Unknown browser action.');
    }
    if (name !== 'browserState') notify();
    return state();
  }

  async function tool(operation) {
    const tab = tabs.get(activeId);
    const scope = grant;
    const current = () => tab && scope && grant === scope && tab.id === activeId &&
      operation.target_id === scope.targetId && Date.now() < scope.until && Date.now() < operation.deadline_ms &&
      !tab.contents.isDestroyed() && !tab.contents.isLoading();
    if (!current()) throw new Error('Choose and share the active browser tab to continue.');
    if (browserURL(tab.contents.getURL(), origin(), tab.localOrigin).origin !== scope.origin)
      throw new Error('This tab moved to a different site. Share it again to continue.');
    const generation = tab.generation;
    const run = code => tab.contents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{code}], false);
    if (operation.tool === 'browser_inspect') {
      const result = await run(`(${inspectPage.toString()})()`);
      if (!current() || generation !== tab.generation) throw new Error('The browser page changed during inspection.');
      tab.handles.clear();
      const controls = result.controls.map(control => {
        const id = randomUUID();
        tab.handles.set(id, control.id);
        return {...control, id};
      });
      return {ok: true, title: tab.contents.getTitle().slice(0, 180),
        url: publicPageURL(tab.contents.getURL()), text: result.text, controls};
    }
    if (operation.tool === 'browser_navigate') {
      await navigate(tab, operation.args.url, false);
      if (!current()) throw new Error('The tab changed during navigation.');
      return {ok: true, url: publicPageURL(tab.contents.getURL())};
    }
    const id = tab.handles.get(operation.args.id);
    if (!id || !['browser_click','browser_type'].includes(operation.tool)) throw new Error('Inspect the tab again before selecting a control.');
    if (operation.tool === 'browser_type' && (typeof operation.args.text !== 'string' || operation.args.text.length > 4000))
      throw new Error('This text is too long for one browser action.');
    await run(`(${useControl.toString()})(${JSON.stringify(id)},${JSON.stringify(operation.tool)},${JSON.stringify(operation.args.text ?? '')},${operation.deadline_ms})`);
    tab.handles.clear();
    return {ok: true};
  }

  function release({closeTabs = false} = {}) {
    revoke();
    bounds = null;
    if (closeTabs) for (const id of [...tabs.keys()]) close(id);
    notify();
  }

  return {state, command, tool, syncView, release, unshare: () => {if (grant) {revoke(); notify();}}};
}

module.exports = {createWorkbenchBrowser};
