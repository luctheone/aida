import React,{createContext,forwardRef,useContext,useEffect,useRef,useState} from 'react';
import {sourceImageMatte} from './sourceImageMatte.mjs';
import {createSourceBitmapMatteCache} from './sourceBitmapCache.mjs';
import './source-bitmap.css';

const SourceBitmapCache=createContext(null);

// Culling unmounts distant cards. Preserve only their small matte decisions for
// the lifetime of this board, then discard source references on lock/unmount.
export function SourceBitmapCacheProvider({children}){
  const cache=useRef(null);
  if(!cache.current)cache.current=createSourceBitmapMatteCache();
  useEffect(()=>()=>cache.current.clear(),[]);
  return <SourceBitmapCache.Provider value={cache.current}>{children}</SourceBitmapCache.Provider>;
}

function sampleBitmap(image){
  try{
    const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;
    const context=canvas.getContext('2d',{willReadFrequently:true});
    if(context){context.drawImage(image,0,0,32,32);return sourceImageMatte(context.getImageData(0,0,32,32).data)}
  }catch{/* Cross-origin images remain untouched when pixels are unavailable. */}
  return null;
}

// Local sampling chooses only the paper behind transparent artwork. No upload,
// generated replacement or change to the stored image is involved.
const SourceBitmap=forwardRef(function SourceBitmap({src,className='',onLoad,decoding='async',matteCache,...props},ref){
  const contextCache=useContext(SourceBitmapCache),cache=matteCache||contextCache;
  const [sample,setSample]=useState(null);
  const matte=sample?.src===src?sample.matte:cache?.peek(src)?.matte;
  function loaded(event){
    const image=event.currentTarget;
    const result=cache?cache.getOrCompute(src,image.naturalWidth,image.naturalHeight,()=>sampleBitmap(image)).matte:sampleBitmap(image);
    setSample(previous=>previous?.src===src&&previous.matte===result?previous:{src,matte:result});onLoad?.(event);
  }
  return <img {...props} ref={ref} src={src} decoding={decoding} className={`${className} aida-source-bitmap ${matte?`matte-${matte}`:''}`.trim()} onLoad={loaded}/>;
});
export default SourceBitmap;
