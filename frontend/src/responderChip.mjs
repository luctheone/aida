import {modelLabel} from './modelLabel.mjs';

const PLANS = {codex:'Codex', gemini:'Gemini', local:'Local'};
// A slug is not a brand: the prettifier below would turn "cliproxy" into "Cliproxy".
const ENDPOINT_NAMES = {cliproxy:'CLIProxyAPI'};

/**
 * The display name a responder id earns. A metered endpoint names its own vendor, so a
 * running turn can say who is thinking without the interface guessing from one id.
 */
export function responderName(id){
  if(PLANS[id])return PLANS[id];
  if(typeof id==='string'&&id.startsWith('endpoint:')){
    const slug=id.slice(9);
    return ENDPOINT_NAMES[slug]||slug.replace(/[._-]+/g,' ').replace(/\b\w/g,character=>character.toUpperCase());
  }
  return null;
}

/**
 * The composer badge names a responder only once the saved preference has been read:
 * `/api/settings/models` has not answered yet, so nothing here may claim Local.
 * A metered endpoint shows its own vendor name, never a generic "hosted".
 */
export function responderChip({preferred=null,selected=null,inventory=null,responder=null,deployed=false}={}){
  const row=(responder?.responders||[]).find(item=>item.id===preferred);
  // Anything that is not Ollama on this Mac answers elsewhere — a ChatGPT row, a Google row, a key or a
  // bridge. Naming only Codex here left a second plan responder stuck reading "Checking".
  const hosted=Boolean(preferred)&&preferred!=='local';
  // A deployment's roster is whatever its environment wired up. When nothing was wired, the
  // badge says so instead of repeating a saved desktop preference for weights this cannot run.
  if(deployed&&!preferred)return {badge:'No responder',name:'Nothing answers here'};
  const known=hosted||preferred==='local';
  const badge=row?row.name:(responderName(preferred)||'Checking');
  return {
    badge:known?badge:'Checking',
    name:modelLabel(selected||inventory?.default_model,hosted?`${badge} default`:known?'Local model':'Model')
  };
}
