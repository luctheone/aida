'use strict';
// A fresh packager pass is intentional: current Electron embeds the ASAR
// integrity digest in its framework binary as well as its application plist.
// Replacing app.asar by hand would leave stale integrity metadata.
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const result=spawnSync(process.execPath,[path.join(__dirname,'build.cjs'),'--reuse-runtime','--install'],{stdio:'inherit'});
process.exit(result.status??1);
