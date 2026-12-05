'use strict';
const {spawnSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const app=path.join(os.homedir(),'Applications','AIDA.app');
if(!fs.existsSync(app)){console.error('Build and install AIDA first: npm run package');process.exit(1);}
process.exit(spawnSync('/usr/bin/open',[app],{stdio:'inherit'}).status??1);
