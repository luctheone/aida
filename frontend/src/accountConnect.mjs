/** Account setup only reports the step the server actually completed. */
export function loginURL(value){
  if(typeof value!=='string'||value.length>12000)return '';
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash
      ||!['auth.openai.com','chatgpt.com'].includes(url.hostname))return '';
    return url.href;
  }catch{return '';}
}

export async function beginPlanSignIn(codex,accountId='',method='browser'){
  if(!['browser','device'].includes(method))throw new Error('Choose browser or code sign-in.');
  const id=accountId||(await codex.accountAction('add',{}))?.account_id;
  if(!id)throw new Error('The account could not be created. Please try again.');
  const result=await codex.accountAction('sign-in',{account_id:id,...(method==='device'?{login_method:'device'}:{})});
  if(result?.started!==true)throw new Error(result?.notice||'The sign-in could not be started.');
  const loginId=result.login_id||'';
  if(method==='device'){
    const url=loginURL(result.verification_url);
    const code=typeof result.user_code==='string'?result.user_code.trim():'';
    if(!url||!loginId||code.length>64||!/^[a-z0-9]+(?:[- ][a-z0-9]+)*$/i.test(code)){
      if(loginId)await cancelPlanSignIn(codex,{accountId:id,loginId}).catch(()=>{});
      throw new Error('Codex did not return a usable sign-in code. Check that device-code login is enabled in ChatGPT security settings, or use browser sign-in.');
    }
    return {accountId:id,url,loginId,method,code};
  }
  const url=loginURL(result.auth_url);
  if(!url)throw new Error('Codex did not return a usable sign-in page. Please try signing in again.');
  return {accountId:id,url,loginId,method};
}

export async function cancelPlanSignIn(codex,login){
  if(!login?.loginId)return {cancelled:true,state:'cancelled'};
  const result=await codex.accountAction('cancel-sign-in',{account_id:login.accountId,login_id:login.loginId});
  if(result?.cancelled!==true&&result?.state==='pending')
    throw new Error(result.notice||'Sign-in could not be cancelled yet.');
  return result;
}

export function deviceCodeText(login){
  if(login?.method!=='device'||!login.code||!loginURL(login.url))throw new Error('No sign-in code is available.');
  return login.url+'\nCode: '+login.code;
}

export async function connectService(power,{preset,key='',address=''}){
  if(!preset?.id)throw new Error('Choose a provider first.');
  const bridge=preset.billing==='bridge';
  const secret=key.trim();
  if(!bridge&&secret.length<8)throw new Error('Paste the key first.');
  // Validate the complete definition in a single add. A refused address must not leave a different,
  // default connection behind and must never be followed by selecting it.
  const config={preset:preset.id,...(bridge&&address.trim()?{base_url:address.trim()}:{})};
  const added=await power.changeEndpoint({action:'add',id:preset.id,config},{throwOnError:true});
  if(!added)throw new Error('The connection was not saved. Please try again.');
  if(!bridge){
    const stored=await power.changeEndpoint({action:'key',id:preset.id,key:secret},{throwOnError:true});
    if(!stored)throw new Error('The key was not saved. Please try again.');
  }
  const provider=`endpoint:${preset.id}`;
  if(!await power.setSetting({provider}))throw new Error('The account was saved but could not be selected.');
  const report=await power.probeResponders();
  const row=report?.responders?.find(item=>item.id===provider);
  return {provider,ready:row?.state==='ready',notice:row?.state==='ready'
    ?`${preset.label} is connected and selected.`
    :`${preset.label} was added and selected. The connection has not been verified.`};
}


export async function selectLocalModels(power){
  if(!await power.setSetting({provider:'local',model:''}))throw new Error('The local models could not be selected.');
  // Selecting local answering does not download or load any weights.
}
