// Ephemeral graph-view geometry. It never reads/writes the board coordinates,
// stores record bodies, invents relationships, or changes the encrypted vault.
const list=value=>Array.isArray(value)?value:[];
const protectedRecord=record=>['sensitive','restricted'].includes(record?.sensitivity);
const safeTitle=(record,kind)=>protectedRecord(record)?kind==='source'?'Protected original':'Protected memory':String(record?.title||'Untitled');

export function buildRepositoryGraph({records=[],nodes=[],edges=[],folder='memories',protectedSourceIds=new Set()}={}){
  const sources=folder==='sources'?records:[],sourceById=new Map(sources.map(source=>[source.id,source]));
  const memories=folder==='sources'?nodes.filter(node=>list(node.source_ids).some(id=>sourceById.has(id))):records;
  const items=[...memories.map(record=>({record,kind:'memory'})),...sources.map(record=>({record,kind:'source'}))];
  const seen=new Set(),points=[];
  for(const {record,kind} of items){
    if(typeof record?.id!=='string')continue;
    const id=`${kind}:${record.id}`;if(seen.has(id))continue;seen.add(id);
    points.push({id,recordId:record.id,kind,title:safeTitle(record,kind),protected:protectedRecord(record),type:protectedRecord(record)?'protected':String(record.type||record.format||'memory')});
  }
  const byMemoryId=new Map(memories.map(node=>[node.id,node]));
  const links=folder==='sources'?memories.flatMap(node=>protectedRecord(node)?[]:list(node.source_ids).filter(id=>sourceById.has(id)&&!protectedRecord(sourceById.get(id))).map(sourceId=>({id:`citation:${node.id}:${sourceId}`,source:`memory:${node.id}`,target:`source:${sourceId}`})))
    :edges.filter(edge=>edge?.status!=='archived'&&!protectedRecord(edge)&&byMemoryId.has(edge.from_id)&&byMemoryId.has(edge.to_id)&&!protectedRecord(byMemoryId.get(edge.from_id))&&!protectedRecord(byMemoryId.get(edge.to_id))&&!list(edge.source_ids).some(id=>protectedSourceIds.has(id)))
      .map(edge=>({id:`edge:${edge.id}`,source:`memory:${edge.from_id}`,target:`memory:${edge.to_id}`}));
  const linkIds=new Set();
  const validLinks=links.filter(link=>{if(!seen.has(link.source)||!seen.has(link.target)||linkIds.has(link.id))return false;linkIds.add(link.id);return true});
  const neighbors=new Map(points.map(point=>[point.id,new Set()]));
  for(const link of validLinks){neighbors.get(link.source).add(link.target);neighbors.get(link.target).add(link.source);}
  return {nodes:points,links:validLinks,neighbors};
}

export function seedGraphPositions(nodes=[],cached=new Map()){
  const golden=Math.PI*(3-Math.sqrt(5));
  return nodes.map((node,index)=>{
    const saved=cached.get(node.id),radius=18*Math.sqrt(index+.5),angle=index*golden;
    return {...node,x:Number.isFinite(saved?.x)?saved.x:Math.cos(angle)*radius,y:Number.isFinite(saved?.y)?saved.y:Math.sin(angle)*radius,vx:0,vy:0};
  });
}

export function graphFitCamera(nodes,size,padding=30){
  if(!nodes.length||!Number.isFinite(size?.width)||!Number.isFinite(size?.height)||size.width<=0||size.height<=0)return {x:0,y:0,zoom:1};
  const xs=nodes.map(node=>node.x).filter(Number.isFinite),ys=nodes.map(node=>node.y).filter(Number.isFinite);
  if(!xs.length||!ys.length)return {x:0,y:0,zoom:1};
  const left=Math.min(...xs),right=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);
  const zoom=Math.max(.035,Math.min(2,(Math.max(1,size.width-padding*2))/Math.max(80,right-left),(Math.max(1,size.height-padding*2))/Math.max(80,bottom-top)));
  return {zoom,x:size.width/2-(left+right)/2*zoom,y:size.height/2-(top+bottom)/2*zoom};
}

export function graphWorldPoint(point,camera){return {x:(point.x-camera.x)/camera.zoom,y:(point.y-camera.y)/camera.zoom};}
export function graphScreenPoint(point,camera){return {x:point.x*camera.zoom+camera.x,y:point.y*camera.zoom+camera.y};}
export function graphZoomAt(camera,point,zoom){
  const world=graphWorldPoint(point,camera),next=Math.max(.035,Math.min(5,zoom));
  return {x:point.x-world.x*next,y:point.y-world.y*next,zoom:next};
}
export function hitRepositoryNode(nodes,screen,camera,radius=10){
  const world=graphWorldPoint(screen,camera),limit=radius/camera.zoom;
  let nearest=null,distance=limit*limit;
  for(const node of nodes){const d=(node.x-world.x)**2+(node.y-world.y)**2;if(d<=distance){nearest=node;distance=d;}}
  return nearest;
}

// A small Barnes–Hut quadtree bounds repulsion work. Leaf buckets tolerate
// coincident points, and finite depth prevents a duplicate-position recursion.
function quadtree(nodes){
  const xs=nodes.map(node=>node.x),ys=nodes.map(node=>node.y);
  const left=Math.min(...xs)-1,top=Math.min(...ys)-1,side=Math.max(2,Math.max(...xs)-left+1,Math.max(...ys)-top+1);
  const make=(x,y,size)=>({x,y,size,mass:0,cx:0,cy:0,items:[],children:null});
  const root=make(left,top,side);
  function insert(cell,node,depth){
    cell.cx=(cell.cx*cell.mass+node.x)/(cell.mass+1);cell.cy=(cell.cy*cell.mass+node.y)/(cell.mass+1);cell.mass++;
    if(!cell.children&&(cell.items.length===0||depth>=18)){cell.items.push(node);return;}
    const half=cell.size/2;
    if(!cell.children){cell.children=[make(cell.x,cell.y,half),make(cell.x+half,cell.y,half),make(cell.x,cell.y+half,half),make(cell.x+half,cell.y+half,half)];for(const old of cell.items)place(old);cell.items=[];}
    place(node);
    function place(item){insert(cell.children[(item.x>=cell.x+half?1:0)+(item.y>=cell.y+half?2:0)],item,depth+1);}
  }
  for(const node of nodes)insert(root,node,0);
  return root;
}

export function repositoryForceStep(nodes,links,alpha=1){
  if(!nodes.length)return;
  const tree=quadtree(nodes),lookup=new Map(nodes.map(node=>[node.id,node]));
  for(const node of nodes){
    if(node.fixed)continue;
    node.vx-=node.x*.0035*alpha;node.vy-=node.y*.0035*alpha;
    function repel(cell){
      if(!cell.mass)return;
      const dx=node.x-cell.cx,dy=node.y-cell.cy,d2=Math.max(100,dx*dx+dy*dy);
      const inside=node.x>=cell.x&&node.x<=cell.x+cell.size&&node.y>=cell.y&&node.y<=cell.y+cell.size;
      if(cell.children&&(inside||cell.size*cell.size/d2>.64)){for(const child of cell.children)repel(child);return;}
      if(!cell.children){for(const other of cell.items){if(other===node)continue;const x=node.x-other.x,y=node.y-other.y,dist=Math.max(100,x*x+y*y);node.vx+=x/dist*38*alpha;node.vy+=y/dist*38*alpha;}return;}
      node.vx+=dx/d2*cell.mass*38*alpha;node.vy+=dy/d2*cell.mass*38*alpha;
    }
    repel(tree);
  }
  for(const link of links){
    const a=lookup.get(link.source),b=lookup.get(link.target);if(!a||!b||a===b)continue;
    const dx=b.x-a.x,dy=b.y-a.y,d=Math.max(.1,Math.hypot(dx,dy)),spring=(d-65)*.012*alpha;
    const fx=dx/d*spring,fy=dy/d*spring;
    if(!a.fixed){a.vx+=fx;a.vy+=fy;}if(!b.fixed){b.vx-=fx;b.vy-=fy;}
  }
  for(const node of nodes){if(node.fixed){node.vx=0;node.vy=0;continue;}node.vx*=.76;node.vy*=.76;node.x+=Math.max(-12,Math.min(12,node.vx));node.y+=Math.max(-12,Math.min(12,node.vy));}
}
