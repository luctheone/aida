import {EMPTY_APPEARANCE,sanitizeAppearance} from './appearanceModel.mjs';

const stores=new Map();
const keyFor=demo=>`aida.orb.appearance.${demo?'preview':'local'}.v1`;
function storageValue(key){
  try{const raw=globalThis.localStorage?.getItem(key);return raw&&raw.length<=4096?sanitizeAppearance(JSON.parse(raw)):EMPTY_APPEARANCE}catch{return EMPTY_APPEARANCE}
}
export function appearanceStore(demo=false){
  const key=keyFor(demo);
  if(stores.has(key))return stores.get(key);
  let value=storageValue(key);
  const listeners=new Set();
  const emit=()=>listeners.forEach(listener=>listener());
  const store={
    getSnapshot:()=>value,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener)},
    set(next){
      const clean=sanitizeAppearance(typeof next==='function'?next(value):next);
      if(JSON.stringify(clean)===JSON.stringify(value))return;
      value=clean;
      try{globalThis.localStorage?.setItem(key,JSON.stringify(clean))}catch{/* Unavailable storage keeps this session functional. */}
      emit();
    },
  };
  if(globalThis.addEventListener)globalThis.addEventListener('storage',event=>{if(event.key===key||event.key===null){value=storageValue(key);emit()}});
  stores.set(key,store);return store;
}
