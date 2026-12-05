import React,{forwardRef,useImperativeHandle,useRef} from 'react';
import {CATALOG,sanitizeAppearance,updateAccessory} from './orb/appearanceModel.mjs';
import './orb-wardrobe.css';

// Keyboard/accessibility targets only. Visible geometry, lighting, depth and
// pointer picking live in the Three scene; these never intercept a pointer.
const OrbAccessories=forwardRef(function OrbAccessories({appearance,onChange,onSelect,selected,interactive=true},ref){
  const buttons=useRef(new Map()),clean=sanitizeAppearance(appearance);
  useImperativeHandle(ref,()=>({
    setFrame(frame){
      const projected=new Map((frame?.accessories||[]).map(item=>[item.id,item]));
      for(const [id,element] of buttons.current){
        const item=projected.get(id);if(!item||![item.x,item.y,item.width,item.height].every(Number.isFinite)){element.style.visibility='hidden';continue}
        element.style.left=`${item.x}px`;element.style.top=`${item.y}px`;
        element.style.width=`${Math.max(22,item.width)}px`;element.style.height=`${Math.max(22,item.height)}px`;element.style.visibility='visible';
      }
    },
  }),[]);
  function key(event,item){
    const steps={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
    if(!steps[event.key]||!onChange)return;event.preventDefault();event.stopPropagation();
    const amount=event.shiftKey?.04:.01,[dx,dy]=steps[event.key];
    onSelect?.(item.id);onChange(updateAccessory(clean,item.id,{x:item.x+dx*amount,y:item.y+dy*amount}));
  }
  if(!interactive)return null;
  return <div className="orb-accessory-targets" aria-label="AIDA accessories">
    {clean.items.map(item=>{const model=CATALOG.find(entry=>entry.id===item.id);return <button key={item.id} ref={element=>{if(element)buttons.current.set(item.id,element);else buttons.current.delete(item.id)}} type="button" className={`orb-accessory-target ${selected===item.id?'is-selected':''}`} data-accessory-id={item.id} data-position-x={item.x} data-position-y={item.y} aria-label={`Move ${model.name}`} aria-description="3D accessory. Use arrow keys to move; Shift moves further. Enter opens adjustments." onKeyDown={event=>key(event,item)} onClick={event=>{event.stopPropagation();onSelect?.(item.id)}}/>})}
  </div>;
});
export default OrbAccessories;
