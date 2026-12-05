/**
 * The responder roster read.
 *
 * AIDA can be answered by a subscription (Codex), by a metered key (OpenRouter, Gemini,
 * any OpenAI-compatible host), by a proxy the user runs on this Mac, or by weights here.
 * Those kinds buy different things, so the UI groups them and never renders them as
 * identical choices. This module owns only the reading: what each row is allowed to claim.
 */

export const GROUPS = [
  {id:'plan', label:'Your plan', note:'A subscription you already pay for. AIDA runs the CLI you installed.'},
  {id:'metered', label:'Metered key', note:'Billed per token by the vendor with your own key.',
   empty:'No metered key configured.'},
  {id:'bridge', label:'Local bridge', note:'A proxy you run on this Mac. What it does next is its own doing.',
   empty:'No bridge configured. AIDA never downloads or starts one for you.'},
  {id:'local', label:'This Mac', note:'Weights run here. Nothing is sent out.'},
];

const STATE_WORDS = {
  ready:'Ready',
  available:'Signed in',
  standby:'Standby',
  'needs-key':'Key needed',
  untested:'Not checked',
  unreachable:'Not reachable',
  off:'Switched off',
  unavailable:'Not installed',
  missing:'Not installed',
  'needs-signin':'Sign in needed',
};

export const stateWord = row=>STATE_WORDS[row?.state]||'Unknown';

/** Only a responder that could answer right now may be picked without a warning. */
export const isPickable = row=>row?.configured===true;

/**
 * A section is only hollow when it has nothing to offer: the metered and bridge groups also
 * carry the presets that can still be added, so each stays visible while any remain.
 */
export function rosterGroups(responders=[],addable=[]){
  return GROUPS.map(group=>({
    ...group,
    rows:responders.filter(row=>row.group===group.id),
    presets:ADDABLE_GROUPS.has(group.id)?addable.filter(preset=>presetGroup(preset)===group.id):[],
  })).filter(group=>group.rows.length||group.presets.length);
}

/** Only these sections can be filled by adding a preset. */
const ADDABLE_GROUPS=new Set(['metered','bridge']);

/** Which section a preset belongs to: a bridge is not a fourth vendor. */
export const presetGroup=preset=>preset?.billing==='bridge'?'bridge':'metered';

/** The address a bridge row is pointed at, or nothing for a host that has no port. */
export const address=row=>row?.host?`${row.host}${row.port?`:${row.port}`:''}`:'';

/** Presets the user has not configured yet, so the roster can offer them as additions. */
export function addablePresets(presets=[],responders=[]){
  const configured=new Set(responders
    .map(row=>row.endpoint_id||String(row.id||'').replace(/^endpoint:/,'')));
  return presets.filter(preset=>!configured.has(preset.id));
}

/** What the protected-memory sentence may claim for the responder that is chosen. */
export function protectedCopy(row,{includeProtected=true}={}){
  if(!row||row.id==='local')return 'Nothing leaves this Mac.';
  if(!includeProtected)return 'Protected memory stays on this Mac until you allow it.';
  if(row.data_policy==='free-may-train')return 'Protected memory may be sent — and on this tier the vendor may read and train on it.';
  // A bridge is a hop, not a destination, so the sentence stops at the socket AIDA knows.
  if(row.group==='bridge')return 'Protected memory goes to your bridge on this Mac, and on wherever it forwards.';
  if(row.billing==='metered')return 'Protected memory goes with the conversation that allows it, billed to your key.';
  return 'Protected memory is sent only when a conversation allows its protected content.';
}

/**
 * What a row's credential mode means, in the sentence a choice is made from.
 *
 * The backend reports `0o600`/`absent`, which is a fact about a file rather than something to decide on.
 * The rule it mirrors is `has_credential()` in backend/codex_home.py: a regular file with no group or
 * other bits is trusted, and anything else — group-readable, a symlink — is reported as unusable, so a
 * private `0o400` must read as usable and only the shared modes are named as refused.
 */
function credentialPhrase(mode){
  if(!mode)return '';
  if(mode==='absent')return 'no credential in it';
  const bits=Number.parseInt(mode.replace(/^0o/i,''),8);
  if(Number.isNaN(bits))return '';
  return bits & 0o077 ? 'shared, so AIDA will not use it' : 'readable only by you';
}

/**
 * Where a plan row says its answers came from.
 *
 * Isolation is the promise, so the sheet has to be able to name the directory — but the line is
 * narrow, so it shows the row's own folder and leaves the absolute path to the title attribute.
 * A row with no claim renders nothing: an unprobed responder must not appear to point somewhere.
 */
export function homeLine(row){
  if(!row?.home)return '';
  const tail=String(row.home).split('/').filter(Boolean).slice(-2).join('/');
  const phrase=credentialPhrase(row.home_mode);
  if(!phrase)return `Answers come from ${tail}`;
  if(row.home_mode==='absent')return `Answers wait for a sign-in in ${tail}`;
  return `Answers come from ${tail} · credential ${phrase}`;
}

/** The exact directory and file mode, kept reachable without making the visible line unreadable. */
export function homeTitle(row){
  if(!row?.home)return '';
  return `${row.home}${row.home_mode?` · credential ${row.home_mode}`:''}`;
}

/** One line under a row name: what a user needs to know before choosing it. */
const PLAN_LINES={codex:'Answers from your ChatGPT plan; nothing loads here',
  gemini:'Answers from your Google plan; sign in is the CLI’s own'};
export function rowDetail(row,{modelsEnabled=false,usage=null}={}){
  if(row.group==='local')return modelsEnabled?'Ollama is on: chat, dictation and spoken replies load here':'Local models are off, so this responder waits';
  if(row.group==='plan')return row.notice||PLAN_LINES[row.id]||'Answers from your plan; nothing loads here';
  const spend=usage&&Number(usage.cost_credits)>0?` · $${Number(usage.cost_credits).toFixed(4)} spent`:'';
  if(row.group==='bridge'){
    const where=address(row)||'your bridge';
    if(row.state==='untested')return `Answers through ${where} · not checked yet`;
    if(row.state==='unreachable')return `Nothing is answering on ${where} · start the bridge or change the port`;
    return `${row.summary||`Forwards from ${where}`}${spend}`;
  }
  if(row.state==='needs-key')return `${row.summary||'Metered per token'} · add your API key`;
  return `${row.summary||`Metered requests to ${row.host||'your endpoint'}`}${spend}`;
}

/** A state pill only carries a warning colour when the row genuinely cannot answer. */
export function stateTone(row){
  if(row.state==='needs-key'||row.state==='unavailable'||row.state==='unreachable'||row.state==='off')return 'warn';
  if(row.state==='untested'||row.state==='standby')return 'wait';
  return 'ok';
}

/** The body of POST /api/settings/endpoints for a preset the user accepted. */
export function endpointDraft(preset,overrides={}){
  return {action:'add',id:preset.id,config:{
    id:preset.id,label:preset.label,provider:preset.provider,base_url:preset.base_url,
    key_env:preset.key_env||'',model_filter:preset.model_filter||'',data_policy:preset.data_policy,
    billing:preset.billing,detail:preset.detail,warning:preset.warning,...overrides,
  }};
}

export default {GROUPS,rosterGroups,stateWord,isPickable,addablePresets,presetGroup,address,protectedCopy,homeLine,homeTitle,rowDetail,stateTone,endpointDraft};
