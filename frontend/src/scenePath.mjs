const sizes={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7,Z:0};
const number=value=>Number(value.toFixed(6)).toString();

export function parsePath(path){
  if(typeof path!=='string'||path.length>100000)throw Error('Choose a bounded SVG path.');
  const numeric=/[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/y,result=[];
  let pos=0,command=null,values=[],count=0,previousFlag=false;
  const fail=()=>{throw Error('The drawing contains invalid SVG path data.');};
  while(pos<path.length){
    const start=pos;while(/[ \t\r\n]/.test(path[pos]||'!'))pos++;
    const spaced=pos!==start,comma=path[pos]===',';
    if(comma){if(!count)fail();pos++;while(/[ \t\r\n]/.test(path[pos]||'!'))pos++;}
    if(pos===path.length){if(comma)fail();break;}
    const char=path[pos],upper=char.toUpperCase();
    if(Object.hasOwn(sizes,upper)){
      if(comma||values.length||(command&&sizes[command.toUpperCase()]&&!count))fail();
      if(command===null&&upper!=='M')fail();
      command=char;count=0;previousFlag=false;pos++;
      if(upper==='Z')result.push({command,values:[]});
      continue;
    }
    if(!command||!sizes[command.toUpperCase()])fail();
    const kind=command.toUpperCase(),parameter=count%sizes[kind],flag=kind==='A'&&(parameter===3||parameter===4);
    if(count&&!spaced&&!comma&&!previousFlag&&!'+-.'.includes(char))fail();
    let n;
    if(flag){if(!'01'.includes(char))fail();n=Number(char);pos++;}
    else{numeric.lastIndex=pos;const match=numeric.exec(path);if(!match)fail();n=Number(match[0]);if(!Number.isFinite(n)||Math.abs(n)>10000000)fail();pos=numeric.lastIndex;}
    if(kind==='A'&&parameter<2&&n<0)fail();
    values.push(n);count++;previousFlag=flag;
    if(values.length===sizes[kind]){result.push({command:kind==='M'&&count>2?(command==='M'?'L':'l'):command,values});values=[];}
  }
  if(values.length||(command&&sizes[command.toUpperCase()]&&!count))fail();
  return result;
}

export function serializePath(segments){return segments.map(({command,values})=>`${command}${values.length?' '+values.map(number).join(' '):''}`).join(' ');}

export function absolutePath(path){
  const segments=parsePath(path),result=[];let x=0,y=0,startX=0,startY=0,previous=null;
  for(const segment of segments){
    const upper=segment.command.toUpperCase(),relative=upper!==segment.command,values=[...segment.values],ox=relative?x:0,oy=relative?y:0;
    let command=upper,next=values;
    if(upper==='H'){command='L';next=[values[0]+ox,y];}
    else if(upper==='V'){command='L';next=[x,values[0]+oy];}
    else if(upper==='A'){next[5]+=ox;next[6]+=oy;}
    else if(upper!=='Z'){for(let i=0;i<values.length;i+=2){next[i]+=ox;next[i+1]+=oy;}}
    if(upper==='S'){
      const reflected=previous?.command==='C'?[2*x-previous.values[2],2*y-previous.values[3]]:[x,y];
      command='C';next=[...reflected,...next];
    }else if(upper==='T'){
      const reflected=previous?.command==='Q'?[2*x-previous.values[0],2*y-previous.values[1]]:[x,y];
      command='Q';next=[...reflected,...next];
    }
    if(command==='Z'){x=startX;y=startY;}else{
      x=next.at(-2);y=next.at(-1);if(command==='M'){startX=x;startY=y;}
    }
    previous={command,values:next};result.push(previous);
  }
  return result;
}

export function scalePath(path,sx,sy=sx){
  if(![sx,sy].every(Number.isFinite)||sx<=0||sy<=0)throw Error('Choose positive finite drawing dimensions.');
  return serializePath(absolutePath(path).map(({command,values})=>{
    const next=[...values];
    if(command==='A'){
      const angle=values[2]*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle),rx=values[0],ry=values[1];
      const a=sx*sx*(rx*rx*c*c+ry*ry*s*s),b=sx*sy*(rx*rx-ry*ry)*c*s,d=sy*sy*(rx*rx*s*s+ry*ry*c*c),disc=Math.hypot(a-d,2*b);
      next[0]=Math.sqrt(Math.max(0,(a+d+disc)/2));next[1]=Math.sqrt(Math.max(0,(a+d-disc)/2));next[2]=Math.atan2(2*b,a-d)*90/Math.PI;next[5]*=sx;next[6]*=sy;
    }else for(let i=0;i<next.length;i+=2){next[i]*=sx;next[i+1]*=sy;}
    return {command,values:next};
  }));
}

export function translatePath(path,dx,dy){
  if(![dx,dy].every(Number.isFinite))throw Error('Choose a finite drawing translation.');
  return serializePath(absolutePath(path).map(({command,values})=>{
    const next=[...values];
    if(command==='A'){next[5]+=dx;next[6]+=dy;}
    else for(let index=0;index<next.length;index+=2){next[index]+=dx;next[index+1]+=dy;}
    return {command,values:next};
  }));
}

export function pathHandles(path){
  const handles=[];let previous=null;
  absolutePath(path).forEach(({command,values},segment)=>{
    const count=values.length;if(command==='Z')return;
    if(command==='C'||command==='Q')for(let offset=0;offset<count-2;offset+=2)handles.push({segment,offset,x:values[offset],y:values[offset+1],type:'control',anchor:command==='C'&&offset===2?{x:values[count-2],y:values[count-1]}:previous});
    const offset=count-2;previous={x:values[offset],y:values[offset+1]};handles.push({segment,offset,...previous,type:'anchor'});
  });
  return handles;
}

export function movePathHandle(path,handle,point){
  if(![point.x,point.y].every(Number.isFinite))throw Error('Choose finite drawing coordinates.');
  const segments=absolutePath(path),segment=segments[handle.segment],chosen=pathHandles(path).find(candidate=>candidate.segment===handle.segment&&candidate.offset===handle.offset);
  if(!segment||!chosen)throw Error('The drawing point no longer exists.');
  const dx=point.x-chosen.x,dy=point.y-chosen.y;
  if(chosen.type==='anchor'){
    if(segment.command==='C'){segment.values[2]+=dx;segment.values[3]+=dy;}
    const next=segments[handle.segment+1];
    if(next?.command==='C'){next.values[0]+=dx;next.values[1]+=dy;}
  }
  segment.values[handle.offset]=point.x;segment.values[handle.offset+1]=point.y;
  return serializePath(segments);
}

export function pointsPath(points,{closed=false,curve=false}={}){
  if(!points.length)return '';
  if(!points.every(point=>Number.isFinite(point.x)&&Number.isFinite(point.y)))throw Error('Choose finite drawing points.');
  const segments=[{command:'M',values:[points[0].x,points[0].y]}];
  for(let index=1;index<points.length;index++){
    const previous=points[index-1],point=points[index];
    if(curve){const a=points[Math.max(0,index-2)],b=points[Math.min(points.length-1,index+1)];segments.push({command:'C',values:[previous.x+(point.x-a.x)/6,previous.y+(point.y-a.y)/6,point.x-(b.x-previous.x)/6,point.y-(b.y-previous.y)/6,point.x,point.y]});}
    else segments.push({command:'L',values:[point.x,point.y]});
  }
  if(closed)segments.push({command:'Z',values:[]});
  return serializePath(segments);
}
