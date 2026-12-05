'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {audioRequestAllowed,audioCheckAllowed}=require('../media-permissions.cjs');
const contents={},origin='http://127.0.0.1:8787';
test('only this AIDA window can request audio capture from its exact origin',()=>{
  const details={requestingUrl:origin+'/',mediaTypes:['audio'],isMainFrame:true};
  assert.equal(audioRequestAllowed(contents,contents,'media',details,origin),true);
  for(const change of [{mediaTypes:['video']},{mediaTypes:['audio','video']},{mediaTypes:[]},{requestingUrl:'https://external.example'},{requestingUrl:'http://127.0.0.1:8788/'},{isMainFrame:false}])assert.equal(audioRequestAllowed(contents,contents,'media',{...details,...change},origin),false);
  assert.equal(audioRequestAllowed({},contents,'media',details,origin),false);
  assert.equal(audioRequestAllowed(contents,contents,'display-capture',details,origin),false);
});
test('permission checks cannot grant camera, screen or an unapproved microphone',()=>{
  const details={requestingUrl:origin+'/',mediaType:'audio',isMainFrame:true};
  assert.equal(audioCheckAllowed(contents,contents,'media',origin,details,origin,'granted'),true);
  for(const status of ['not-determined','denied','restricted'])assert.equal(audioCheckAllowed(contents,contents,'media',origin,details,origin,status),false);
  assert.equal(audioCheckAllowed(contents,contents,'media',origin,{...details,mediaType:'video'},origin,'granted'),false);
  assert.equal(audioCheckAllowed(contents,contents,'notifications',origin,details,origin,'granted'),false);
});
