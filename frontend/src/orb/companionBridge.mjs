import {EMPTY_APPEARANCE} from './appearanceModel.mjs';

const unavailable=Object.freeze({supported:false,enabled:false,appearance:EMPTY_APPEARANCE});
const noop=()=>{};

// The preview wardrobe is a separate cosmetic scope. Every native operation
// crosses this gate, including subscriptions and the enable/disable switch.
export function createCompanionBridge(native,{demo=false}={}){
  const supported=!demo&&typeof native?.companionStatus==='function';
  return Object.freeze({
    supported,
    status:()=>supported?native.companionStatus():Promise.resolve(unavailable),
    publish:value=>supported&&typeof native.updateCompanion==='function'
      ?native.updateCompanion(value):Promise.resolve(unavailable),
    setEnabled:value=>supported&&typeof native.setCompanionEnabled==='function'
      ?native.setCompanionEnabled(value):Promise.resolve(unavailable),
    subscribe:callback=>supported&&typeof native.onCompanionStatus==='function'
      ?native.onCompanionStatus(callback):noop,
  });
}

export function publishCompanionProjection(bridge,readyScope,value){
  if(!bridge?.supported||readyScope!==bridge)return Promise.resolve(unavailable);
  return bridge.publish(value);
}
