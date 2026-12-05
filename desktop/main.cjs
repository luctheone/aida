'use strict';
const { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, session, shell, clipboard, nativeTheme, systemPreferences, screen, powerMonitor, WebContentsView } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isOwnOrigin, cleanEnvironment, codexLoginURL, codexDeviceCode } = require('./security.cjs');
const { openGoogleLogin } = require('./plan-login.cjs');
const { createStartupProgress } = require('./startup-progress.cjs');
const { prepareCredential, persistValidated } = require('./local-credential.cjs');
const { audioRequestAllowed, audioCheckAllowed } = require('./media-permissions.cjs');
const { createCompanion } = require('./companion.cjs');
const { createPresenceMonitor } = require('./presence.cjs');
const { createWorkbenchBrowser } = require('./workbench-browser.cjs');
const { createComputerUse, helperPath } = require('./computer-use.cjs');
const { createNativeBridge } = require('./native-bridge.cjs');

// Retain the historical application name solely for legacy wrapped-key recovery.
// Normal opening uses the account-private local credential, without Keychain.
app.setName('AIDA Personal Intelligence');
app.setPath('userData',path.join(app.getPath('appData'),'AIDA'));
if (!app.requestSingleInstanceLock()) app.quit();
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');

const sourceRoot = path.resolve(__dirname, '..');
const resourceRoot = app.isPackaged ? path.join(process.resourcesPath, 'aida-runtime') : sourceRoot;
const dataDir = process.env.AIDA_DESKTOP_TEST_DATA || app.getPath('userData');
const runtimePath = path.join(dataDir, 'runtime.json');
let window = null, startupWindow = null, child = null, origin = null, quitting = false, managed = false;
let startupProgress = null;
let companion = null;
let presence = null;
let workbench = null, computer = null, nativeBridge = null;
let desktopToken = crypto.randomBytes(48).toString('base64url');
const pending = new Map();

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('AIDA data directory cannot be a symbolic link.');
  const stat = fs.statSync(directory);
  if (stat.uid !== process.getuid()) throw new Error('AIDA data must belong to your macOS account.');
  fs.chmodSync(directory, 0o700);
}
function lifecycle(event) {
  // Operational events only. Never record URLs, source content or credentials.
  try {
    const file = path.join(dataDir, 'desktop.log');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) return;
    fs.appendFileSync(file, JSON.stringify({ at:new Date().toISOString(), event }) + '\n', { mode:0o600 });
    fs.chmodSync(file,0o600);
  } catch {}
}
async function recoverLegacySecret(buffer) {
  // One-time compatibility fallback only. A pre-staged valid vault-key.local
  // returns before this function is invoked. Never creates a new wrapped key.
  const available = safeStorage.isAsyncEncryptionAvailable
    ? await safeStorage.isAsyncEncryptionAvailable() : safeStorage.isEncryptionAvailable();
  if (!available) throw new Error('The existing wrapped credential needs its one-time local handoff. Your records are preserved.');
  if (safeStorage.decryptStringAsync) return (await safeStorage.decryptStringAsync(buffer)).result;
  return safeStorage.decryptString(buffer);
}
async function managedCredential() {
  const vault = path.join(dataDir, 'vault.sqlite3');
  const legacy = path.join(sourceRoot, '.local', 'vault.sqlite3');
  if (!fs.existsSync(vault) && fs.existsSync(legacy) && !app.isPackaged) {
    fs.copyFileSync(legacy, vault, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(vault, 0o600);
    lifecycle('legacy-vault-preserved');
  }
  return prepareCredential(dataDir, { recoverLegacy:recoverLegacySecret, onLegacyRecovery:() => startupProgress.set('opening-keychain') });
}
async function showStartup() {
  startupWindow=new BrowserWindow({
    width:1000,height:720,minWidth:760,minHeight:560,title:'AIDA',show:true,
    backgroundColor:'#090b0d',titleBarStyle:'hiddenInset',trafficLightPosition:{x:18,y:18},
    webPreferences:{preload:path.join(__dirname,'startup-preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,devTools:false}
  });
  startupWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  startupWindow.webContents.on('will-navigate',event=>event.preventDefault());
  startupWindow.on('closed',()=>{startupProgress?.dispose();startupWindow=null;});
  await startupWindow.loadFile(path.join(__dirname,'splash.html'));
  startupProgress = createStartupProgress(phase => {
    if (startupWindow && !startupWindow.isDestroyed()) startupWindow.webContents.send('aida:startup-phase', phase);
  });
  startupProgress.set('starting');
}
function backendPaths() {
  if (app.isPackaged) return {
    python:path.join(resourceRoot, 'python', 'bin', 'python3.12'),
    home:path.join(resourceRoot, 'python'),
    entry:path.join(resourceRoot, 'desktop', 'backend_entry.py'),
    static:path.join(resourceRoot, 'frontend', 'dist'),
    model:path.join(resourceRoot, 'models')
  };
  return {
    python:path.join(sourceRoot, '.venv', 'bin', 'python'),
    home:null, entry:path.join(__dirname, 'backend_entry.py'),
    static:path.join(sourceRoot, 'frontend', 'dist'), model:path.join(sourceRoot, '.local', 'models')
  };
}
function startBackend(passphrase, credentialMode = 'local-account') {
  const paths = backendPaths();
  if (!fs.existsSync(paths.python) || !fs.existsSync(path.join(paths.static, 'index.html'))) throw new Error('AIDA application resources are incomplete. Rebuild the desktop app.');
  const env = cleanEnvironment(process.env, {
    AIDA_SEMANTIC:'1', AIDA_MODEL_CACHE:paths.model,
    ORT_DISABLE_TELEMETRY:'1', HF_HUB_OFFLINE:'1', HF_HUB_DISABLE_TELEMETRY:'1', DO_NOT_TRACK:'1',
    PYTHONDONTWRITEBYTECODE:'1', PYTHONNOUSERSITE:'1', PYTHONUNBUFFERED:'1',
    ...(paths.home ? { PYTHONHOME:paths.home } : {})
  });
  child = spawn(paths.python, [paths.entry, '--data', dataDir, '--static', paths.static, '--port', '8787'], {
    cwd:resourceRoot, env, stdio:['pipe','pipe','pipe'], windowsHide:true
  });
  let stdout = '', stderr = '';
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('AIDA memory service did not start in time.')), 120000);
    child.once('error', () => { clearTimeout(timeout); reject(new Error('Unable to launch the bundled memory service.')); });
    child.stderr.on('data', b => { stderr = (stderr + b.toString()).slice(-2000); });
    child.stdout.on('data', b => {
      stdout += b.toString();
      let newline;
      while ((newline = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, newline); stdout = stdout.slice(newline + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.ready) {
          clearTimeout(timeout);
          origin = `http://127.0.0.1:${message.port}`;
          fs.writeFileSync(runtimePath, JSON.stringify({
            version:1, application:'AIDA', url:origin, pid:message.pid, desktop_pid:process.pid,
            token_path:path.join(dataDir, 'agent.token'), vault_path:path.join(dataDir, 'vault.sqlite3'),
            managed_key:managed, credential_mode:message.mode, started_at:new Date().toISOString()
          }, null, 2), { mode:0o600 });
          fs.chmodSync(runtimePath,0o600);
          lifecycle('memory-service-ready');
          startPresence();
          startWorkbench();
          startNativeBridge();
          resolve(message);
        } else if (message.request_id && pending.has(message.request_id)) {
          pending.get(message.request_id)(message); pending.delete(message.request_id);
        }
      }
    });
    child.once('exit', code => {
      clearTimeout(timeout);
      if (origin && !quitting) {
        companion?.lock();
        lifecycle('memory-service-stopped');
        dialog.showErrorBox('AIDA memory service stopped', 'Your encrypted records are preserved. Quit and reopen AIDA to resume.');
      }
      if (!origin) reject(new Error('The bundled memory service could not initialise. No private content was logged.'));
    });
    child.stdin.write(JSON.stringify({ desktop_token:desktopToken, managed_passphrase:passphrase, credential_mode:credentialMode }) + '\n');
    passphrase = null;
  });
}
function startPresence() {
  // The memory service has no way to see a lock screen or a sleep, so this process — the one
  // holding the display — pushes what it observes. Nothing here changes power settings.
  presence?.stop();
  presence = createPresenceMonitor({powerMonitor, report:state => {
    if (child && child.exitCode === null) child.stdin.write(JSON.stringify({command:'presence', screen:state}) + '\n');
  }});
  presence.start();
}
function sendWorkbenchState() {
  // The sheet reads this rather than keeping its own copy, so a tab that crashed or a window that
  // closed cannot still be shown as shared.
  if (!window || window.isDestroyed() || !workbench || !computer) return;
  void nativeBridge?.tick();
  try { window.webContents.send('aida:workbench-state', {browser:workbench.state(), computer:computer.state()}); }
  catch {}
}
function sharedSurfaces() {
  return {
    browser: workbench ? workbench.state().sharedTargetId || null : null,
    computer: computer ? (computer.state().target || {}).id || null : null,
  };
}
async function runNativeOperation(operation) {
  const tool = typeof operation.tool === 'string' ? operation.tool : '';
  if (tool.startsWith('browser_')) return workbench.tool(operation);
  if (tool.startsWith('computer_')) return computer.tool(operation);
  throw new Error('The desktop has no handler for this action.');
}
function startWorkbench() {
  workbench = createWorkbenchBrowser({WebContentsView, session, getWindow:() => window,
    origin:() => origin || 'http://127.0.0.1:8787', publish:sendWorkbenchState});
  computer = createComputerUse({binary:helperPath({resourceRoot, dirname:__dirname}), publish:sendWorkbenchState});
}
function startNativeBridge() {
  // This loop is the only thing that tells the memory service which surfaces are still shared, so
  // it starts with the service and stops before the token it authenticates with is dropped.
  nativeBridge = createNativeBridge({fetchImpl:(...args) => fetch(...args), origin, token:desktopToken,
    surfaces:async () => sharedSurfaces(), execute:runNativeOperation});
  nativeBridge.start();
}
async function workbenchCommand(name, data) {
  if (typeof name !== 'string' || !/^[A-Za-z]{1,24}$/.test(name)) throw new Error('Unknown desktop action.');
  const payload = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  if (name === 'chooseFolder') {
    if (!window || window.isDestroyed()) throw new Error('AIDA is closing.');
    const picked = await dialog.showOpenDialog(window, {
      title:'Choose the folder AIDA may work in', buttonLabel:'Choose this folder',
      properties:['openDirectory','createDirectories'],
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    return {path:picked.filePaths[0]};
  }
  if (name === 'release') {
    workbench.release({closeTabs:false});
    computer.release();
    sendWorkbenchState();
    return {released:true};
  }
  if (name === 'nativeStatus') {
    if (!nativeBridge) return {error:'AIDA is still starting its memory service.'};
    return {...nativeBridge.state(), shared:sharedSurfaces(), computer:computer.state()};
  }
  if (name.startsWith('browser')) return workbench.command(name, payload);
  if (name.startsWith('computer')) return computer.command(name, payload);
  throw new Error('Unknown desktop action.');
}
function nativeCommand(command) {
  if (!child || child.killed) return Promise.reject(new Error('Memory service is not running.'));
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('Memory operation timed out.')); }, 10000);
    pending.set(id, message => {
      clearTimeout(timeout);
      const unlocked=message.event==='unlocked';
      if(unlocked)companion?.unlock();else companion?.lock();
      resolve({unlocked});
    });
    child.stdin.write(JSON.stringify({ command, request_id:id }) + '\n');
  });
}
function validateSender(event) {
  if (!window || event.sender !== window.webContents || !isOwnOrigin(event.senderFrame?.url || '', origin)) throw new Error('Untrusted native request.');
}
function configureSession() {
  const isolated = session.fromPartition('aida-memory');
  isolated.setPermissionRequestHandler(async (contents, permission, callback, details) => {
    if (!audioRequestAllowed(contents, window?.webContents, permission, details, origin)) return callback(false);
    try { callback(await systemPreferences.askForMediaAccess('microphone')); }
    catch { callback(false); }
  });
  isolated.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    audioCheckAllowed(contents, window?.webContents, permission, requestingOrigin, details, origin,
      systemPreferences.getMediaAccessStatus('microphone')));
  isolated.webRequest.onBeforeRequest({urls:['*://*/*']}, (details, callback) => {
    callback({ cancel:!isOwnOrigin(details.url, origin) });
  });
  isolated.webRequest.onBeforeSendHeaders({urls:[origin + '/*']}, (details, callback) => {
    const headers = { ...details.requestHeaders };
    if (isOwnOrigin(details.url, origin) && new URL(details.url).pathname.startsWith('/api/')) headers['X-AIDA-Desktop'] = desktopToken;
    callback({ requestHeaders:headers });
  });
  return isolated;
}
async function createWindow() {
  const isolated = configureSession();
  window = new BrowserWindow({
    width:1512, height:982, minWidth:1000, minHeight:700, show:false,
    title:'AIDA', backgroundColor:'#090b0d', titleBarStyle:'hiddenInset',
    trafficLightPosition:{x:18,y:18}, autoHideMenuBar:true,
    webPreferences:{
      session:isolated, preload:path.join(__dirname,'preload.cjs'),
      contextIsolation:true, sandbox:true, nodeIntegration:false, webSecurity:true,
      allowRunningInsecureContent:false, webviewTag:false, navigateOnDragDrop:false,
      spellcheck:false, devTools:!app.isPackaged
    }
  });
  window.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  window.webContents.on('will-navigate', (event, url) => { if (!isOwnOrigin(url, origin)) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('page-title-updated', event => event.preventDefault());
  window.webContents.session.on('will-download', event => event.preventDefault());
  window.once('ready-to-show', () => { window.show(); startupWindow?.close(); });
  window.on('close', event => {
    if(!quitting&&companion?.status().enabled){event.preventDefault();window.hide();}
  });
  window.on('closed', () => { window = null; if(!quitting)app.quit(); });
  for(const event of ['show','hide','minimize','restore'])window.on(event,()=>companion?.reconcile());
  await window.loadURL(origin);
}
function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'AIDA', submenu:[{role:'about'}, {type:'separator'},
      {label:'Reload this workspace', click: () => window?.webContents.reload()},
      {type:'separator'}, {label:'Show private data folder', click:() => shell.openPath(dataDir)},
      {type:'separator'}, {role:'hide'}, {role:'hideOthers'}, {role:'unhide'}, {type:'separator'}, {role:'quit'}]},
    {label:'Edit', submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'View', submenu:[
      {label:'Show AIDA',click:()=>companion?.showMain()},
      {label:'Desktop orb when AIDA is hidden',type:'checkbox',checked:companion?.status().enabled===true,
        click:item=>companion?.setEnabled(item.checked)},
      {type:'separator'},{role:'reload'},{role:'forceReload'},{type:'separator'},
      {role:'resetZoom'},{role:'zoomIn'},{role:'zoomOut'},{type:'separator'},{role:'togglefullscreen'}]},
    {label:'Window', submenu:[{role:'minimize'},{role:'zoom'},{role:'front'}]}
  ]));
}
async function shutdown() {
  if (quitting) return;
  quitting = true;
  companion?.dispose();
  presence?.stop();
  // Clearing the mirror needs the token and the memory service, so it happens before either dies.
  try { await nativeBridge?.stop(); } catch {}
  nativeBridge = null;
  try { workbench?.release({closeTabs:true}); } catch {}
  workbench = null;
  computer = null;
  startupProgress?.dispose();
  try { fs.unlinkSync(runtimePath); } catch {}
  if (child && child.exitCode === null) {
    child.stdin.write(JSON.stringify({command:'quit'}) + '\n');
    child.stdin.end();
    await new Promise(resolve => {
      const kill = setTimeout(() => { child.kill('SIGTERM'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(kill); resolve(); });
    });
  }
  lifecycle('desktop-closed');
  desktopToken = null;
  app.exit(0);
}

app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
app.on('activate', () => { if(window&&!quitting){if(window.isMinimized())window.restore();window.show();window.focus();} });
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => { if (!quitting) { event.preventDefault(); shutdown(); } });
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  privateDirectory(dataDir);
  lifecycle('desktop-started');
  app.setPath('sessionData', path.join(dataDir,'chromium'));
  await showStartup();
  startupProgress.set('starting-memory');
  const credential = await managedCredential();
  managed = credential.secret !== null;
  startupProgress.set('starting-memory');
  const readiness = await startBackend(credential.secret, credential.mode);
  if (credential.needsCommit) {
    persistValidated(dataDir, credential.secret, readiness);
    lifecycle('local-credential-ready');
  }
  credential.secret = null;
  ipcMain.handle('aida:unlock', async event => { validateSender(event); if (!managed) return {unlocked:false, passphrase_required:true}; return nativeCommand('unlock'); });
  ipcMain.handle('aida:reveal-data', async event => { validateSender(event); await shell.openPath(dataDir); return {shown:true}; });
  ipcMain.handle('aida:codex-login', async (event, url) => {
    validateSender(event);
    await shell.openExternal(codexLoginURL(url));
    return {opened:true};
  });
  ipcMain.handle('aida:google-login', event => {
    validateSender(event);
    return openGoogleLogin({ dataDir });
  });
  ipcMain.handle('aida:codex-code-copy', (event, details) => {
    validateSender(event);
    if (!details || typeof details !== 'object') throw new Error('Invalid sign-in details.');
    const url = codexLoginURL(details.url), code = codexDeviceCode(details.code);
    clipboard.writeText(url + '\nCode: ' + code);
    return {copied:true};
  });
  companion=createCompanion({BrowserWindow,Menu,ipcMain,session,screen,app,origin,dataDir,
    getMainWindow:()=>window,onStatus:status=>{
      if(window&&!window.isDestroyed())window.webContents.send('aida:companion-status',status);
      const item=Menu.getApplicationMenu()?.items.find(item=>item.label==='View')?.submenu?.items
        .find(item=>item.label==='Desktop orb when AIDA is hidden');
      if(item)item.checked=status.enabled;
    }});
  if(!readiness.unlocked)companion.lock();
  ipcMain.handle('aida:companion-status',event=>{validateSender(event);return companion.status();});
  ipcMain.handle('aida:companion-enabled',(event,value)=>{validateSender(event);return companion.setEnabled(value);});
  ipcMain.handle('aida:companion-update',(event,value)=>{validateSender(event);return companion.update(value);});
  ipcMain.handle('aida:workbench',async (event,name,data)=>{ validateSender(event); return workbenchCommand(name,data); });
  installMenu();
  startupProgress.set('opening-workspace');
  await createWindow();
}).catch(error => {
  dialog.showErrorBox('AIDA could not start', error.message);
  shutdown();
});
