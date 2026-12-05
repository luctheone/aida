'use strict';

function ownOrigin(url, origin) {
  try {const parsed=new URL(url),expected=new URL(origin);return parsed.origin===expected.origin&&parsed.protocol==='http:'&&['127.0.0.1','localhost'].includes(parsed.hostname);}catch{return false;}
}
function audioRequestAllowed(contents, expectedContents, permission, details, origin) {
  return Boolean(contents&&contents===expectedContents&&permission==='media'&&details?.isMainFrame!==false&&ownOrigin(details?.requestingUrl,origin)&&Array.isArray(details?.mediaTypes)&&details.mediaTypes.length>0&&details.mediaTypes.every(type=>type==='audio'));
}
function audioCheckAllowed(contents, expectedContents, permission, requestingOrigin, details, origin, osStatus) {
  return Boolean(contents&&contents===expectedContents&&permission==='media'&&details?.isMainFrame!==false&&details?.mediaType==='audio'&&ownOrigin(requestingOrigin,origin)&&(!details?.requestingUrl||ownOrigin(details.requestingUrl,origin))&&osStatus==='granted');
}
module.exports={audioRequestAllowed,audioCheckAllowed};
