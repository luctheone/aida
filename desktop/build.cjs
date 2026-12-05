'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { packager } = require('@electron/packager');
const root = path.resolve(__dirname,'..');
const build = path.join(__dirname,'build');
// Permit a fully local staging directory when Documents is managed by a file
// provider. --reuse-runtime still overlays current code/assets before packaging.
const runtime = path.resolve(process.env.AIDA_BUILD_RUNTIME_DIR || path.join(build,'aida-runtime'));
function run(command,args,options={}) {
  const result=spawnSync(command,args,{stdio:'inherit',...options});
  if(result.status!==0) throw new Error(`${path.basename(command)} failed (${result.status})`);
}
function copy(source,destination,filter) { fs.cpSync(source,destination,{recursive:true,filter,preserveTimestamps:true,dereference:true,mode:fs.constants.COPYFILE_FICLONE}); }
function allowedRuntime(file) {
  const bits=file.split(path.sep);
  return !bits.some(name=>['__pycache__','site-packages','test','tests','idlelib','tkinter','ensurepip'].includes(name)) && !file.endsWith('.pyc');
}
async function main() {
  if(process.platform!=='darwin'||process.arch!=='arm64') throw new Error('This build produces the local Apple Silicon Mac application.');
  const python=path.join(root,'.venv','bin','python');
  const result=spawnSync(python,['-c','import sys; print(sys.base_prefix)'],{encoding:'utf8'});
  if(result.status!==0) throw new Error('AIDA Python environment is missing.');
  const pythonBase=result.stdout.trim();
  if(!fs.existsSync(path.join(root,'frontend','dist','index.html'))) throw new Error('Build the current frontend first.');
  const reuse=process.argv.includes('--reuse-runtime')&&fs.existsSync(path.join(runtime,'python','bin','python3.12'));
  if(!reuse) {
  fs.rmSync(runtime,{recursive:true,force:true});
  fs.mkdirSync(path.join(runtime,'python','bin'),{recursive:true});
  fs.mkdirSync(path.join(runtime,'python','lib'),{recursive:true});
  copy(path.join(pythonBase,'bin','python3.12'),path.join(runtime,'python','bin','python3.12'));
  copy(path.join(pythonBase,'lib','python3.12'),path.join(runtime,'python','lib','python3.12'),allowedRuntime);
  copy(path.join(root,'.venv','lib','python3.12','site-packages'),path.join(runtime,'python','lib','python3.12','site-packages'),file=>!file.split(path.sep).some(n=>['__pycache__','pip','pip-26.0.1.dist-info'].includes(n))&&!file.endsWith('.pyc'));
  }
  copy(path.join(root,'backend'),path.join(runtime,'backend'),file=>!file.includes('__pycache__')&&!file.endsWith('.pyc'));
  const personality=path.join(root,'personality');
  if(!fs.existsSync(path.join(personality,'default-system-prompt.md')))throw new Error('The shipped personality template is missing.');
  fs.rmSync(path.join(runtime,'personality'),{recursive:true,force:true});
  copy(personality,path.join(runtime,'personality'));
  for(const file of ['semantic.py','importers.py','agent_bridge.py','mcp_server.py']) copy(path.join(root,file),path.join(runtime,file));
  fs.rmSync(path.join(runtime,'frontend','dist'),{recursive:true,force:true});
  copy(path.join(root,'frontend','dist'),path.join(runtime,'frontend','dist'));
  fs.rmSync(path.join(runtime,'models'),{recursive:true,force:true});
  copy(path.join(root,'.local','models'),path.join(runtime,'models'),file=>!file.includes('/.locks/'));
  for(const file of ['__init__.py','history.py']) {
    const source=path.join(root,'seed',file);
    if(fs.existsSync(source)) { fs.mkdirSync(path.join(runtime,'seed'),{recursive:true}); copy(source,path.join(runtime,'seed',file)); }
  }
  fs.mkdirSync(path.join(runtime,'desktop'),{recursive:true});
  copy(path.join(__dirname,'backend_entry.py'),path.join(runtime,'desktop','backend_entry.py'));
  // URL recognition helper never opens a microphone and requires on-device
  // support. The Whisper runtime, when supplied, is preferred and needs no
  // Apple Speech model or speech-recognition permission.
  const speechDirectory=path.join(build,'voice');
  fs.mkdirSync(speechDirectory,{recursive:true});
  run('/usr/bin/swiftc',['-module-cache-path',path.join(os.tmpdir(),'aida-voice-swift-cache'),'-O','-framework','Foundation','-framework','Speech',path.join(__dirname,'voice','SpeechHelper.swift'),'-o',path.join(speechDirectory,'aida-speech'),'-Xlinker','-sectcreate','-Xlinker','__TEXT','-Xlinker','__info_plist','-Xlinker',path.join(__dirname,'voice','Info.plist')]);
  copy(path.join(speechDirectory,'aida-speech'),path.join(runtime,'desktop','aida-speech'));
  // Selected-window capture and Accessibility input live in their own one-shot helper so a
  // denied macOS permission can only fail that action, never the memory service.
  const computerDirectory=path.join(build,'desktop');
  fs.mkdirSync(computerDirectory,{recursive:true});
  run('/usr/bin/swiftc',['-module-cache-path',path.join(os.tmpdir(),'aida-computer-swift-cache'),'-parse-as-library','-O','-framework','Foundation','-framework','AppKit','-framework','ScreenCaptureKit',path.join(__dirname,'ComputerUse.swift'),'-o',path.join(computerDirectory,'aida-computer-use')]);
  copy(path.join(computerDirectory,'aida-computer-use'),path.join(runtime,'desktop','aida-computer-use'));
  const whisperBundle=path.join(speechDirectory,'whisper');
  fs.rmSync(path.join(runtime,'desktop','whisper'),{recursive:true,force:true});
  if(!fs.existsSync(path.join(whisperBundle,'bin','whisper-cli')))throw new Error('Build the static local voice runtime before native packaging.');
  copy(whisperBundle,path.join(runtime,'desktop','whisper'));
  // Verify the copied interpreter and native modules do not depend on the source
  // venv. No source conversation data or credentials enter the app resources.
  run(path.join(runtime,'python','bin','python3.12'),['-c','import cryptography, sqlite3, numpy, onnxruntime; print("Bundled Python modules ready")'],{env:{...process.env,PYTHONHOME:path.join(runtime,'python'),PYTHONNOUSERSITE:'1',PYTHONPATH:'',ORT_DISABLE_TELEMETRY:'1',HF_HUB_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1'}});
  const packages=await packager({
    // Validate the cached official Electron ZIP offline using its package checksums.
    download:{checksums:require('electron/checksums.json')},
    // Documents may be managed by iCloud FileProvider, which attaches FinderInfo
    // to bundle directories and invalidates code signing. Package outside it.
    dir:__dirname, name:'AIDA', platform:'darwin', arch:'arm64', out:path.join(os.tmpdir(),'aida-native-packages'),
    overwrite:true, asar:true, prune:true, appBundleId:'lol.mycroft.aida',
    appCategoryType:'public.app-category.productivity', appVersion:'0.2.0',
    icon:path.join(__dirname,'assets','aida.icns'),
    afterCopy:[async ({buildPath})=>copy(runtime,path.join(path.dirname(buildPath),'aida-runtime'))],
    ignore:[/^\/build($|\/)/,/^\/tests($|\/)/,/^\/voice($|\/)/,/^\/assets($|\/)/,/^\/__pycache__($|\/)/,/\.pyc$/,/^\/README\.md$/,/^\/VALIDATION\.md$/,/^\/build\.cjs$/,/^\/backend_entry\.py$/],
    extendInfo:{NSHighResolutionCapable:true,LSMinimumSystemVersion:'13.0',NSHumanReadableCopyright:'AIDA — local personal intelligence workspace',NSMicrophoneUsageDescription:'AIDA records your voice only when you press its microphone button. Recordings are transcribed on this Mac.',NSSpeechRecognitionUsageDescription:'AIDA can transcribe chosen recordings using on-device recognition. Audio is not sent to a cloud service.'}
  });
  for(const directory of packages) {
    const app=path.join(directory,'AIDA.app');
    // macOS may attach Finder metadata while preparing local source assets;
    // strip attributes only from this freshly generated application bundle.
    run('/bin/chmod',['-R','u+w',app]);
    run('/usr/bin/xattr',['-cr',app]);
    run('/usr/bin/codesign',['--force','--deep','--sign','-',app]);
    run('/usr/bin/codesign',['--verify','--deep','--strict',app]);
    console.log(`Built ${app}`);
    if(process.argv.includes('--install')) {
      const installed=path.join(os.homedir(),'Applications','AIDA.app');
      fs.mkdirSync(path.dirname(installed),{recursive:true});
      if(fs.existsSync(installed)) {
        const plist=fs.readFileSync(path.join(installed,'Contents','Info.plist'),'utf8');
        if(!plist.includes('lol.mycroft.aida'))throw new Error('Refusing to replace another application.');
        const previous=path.join(os.tmpdir(),'aida-previous-local.app');
        fs.rmSync(previous,{recursive:true,force:true});
        fs.renameSync(installed,previous);
      }
      run('/usr/bin/ditto',['--noextattr','--norsrc','--noqtn',app,installed]);
      run('/usr/bin/codesign',['--verify','--deep','--strict',installed]);
      console.log(`Installed ${installed}`);
    }
  }
}
main().catch(error=>{console.error(error.message);process.exit(1);});
