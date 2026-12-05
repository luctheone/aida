export const YOU_ROOT='you';

export function youFolders(repository={}) {
  const folders=repository?.folders||[],ids=new Set([YOU_ROOT]);
  let changed=true;
  while(changed){changed=false;for(const folder of folders)if(ids.has(folder.parent_id)&&!ids.has(folder.id)){ids.add(folder.id);changed=true}}
  return folders.filter(folder=>ids.has(folder.id));
}

// Protected records never supply navigation previews.
export function buildYouAtlas(repository, nodes=[]) {
  const folders=youFolders(repository),byId=new Map(folders.map(folder=>[folder.id,folder]));
  const childrenByFolder=new Map(),boardsByFolder=new Map(),paths=new Map(),folderStats=new Map(),boardStats=new Map();
  for(const folder of folders){
    const siblings=childrenByFolder.get(folder.parent_id)||[];
    siblings.push(folder);childrenByFolder.set(folder.parent_id,siblings);
    const path=[],seen=new Set();let cursor=folder;
    while(cursor&&cursor.id!==YOU_ROOT&&!seen.has(cursor.id)){
      seen.add(cursor.id);path.unshift(cursor);cursor=byId.get(cursor.parent_id);
    }
    paths.set(folder.id,path);
  }
  const boards=(repository?.boards||[]).filter(board=>byId.has(board.folder_id));
  for(const board of boards){
    const siblings=boardsByFolder.get(board.folder_id)||[];
    siblings.push(board);boardsByFolder.set(board.folder_id,siblings);
    boardStats.set(board.id,{nodeCount:0,preview:''});
  }
  for(const node of nodes||[]){
    const stats=boardStats.get(node.board_id);
    if(!stats||node.status==='archived')continue;
    stats.nodeCount++;
    if(!stats.preview&&['public','private'].includes(node.sensitivity)){
      const title=typeof node.title==='string'?node.title.replace(/\s+/g,' ').trim():'';
      stats.preview=title.length>88?`${title.slice(0,87)}…`:title;
    }
  }
  for(const folder of folders){
    const seen=new Set(),pending=[folder],stats={areaCount:0,boardCount:0,nodeCount:0,preview:''};
    // Only this area's own boards supply its optional preview, not its children.
    stats.preview=(boardsByFolder.get(folder.id)||[]).map(board=>boardStats.get(board.id).preview).find(Boolean)||'';
    while(pending.length){
      const item=pending.pop();if(seen.has(item.id))continue;seen.add(item.id);
      for(const board of boardsByFolder.get(item.id)||[]){stats.boardCount++;stats.nodeCount+=boardStats.get(board.id).nodeCount}
      pending.push(...(childrenByFolder.get(item.id)||[]));
    }
    stats.areaCount=seen.size-1;folderStats.set(folder.id,stats);
  }
  return {folders,byId,boards,childrenByFolder,boardsByFolder,boardStats,paths,folderStats,collections:childrenByFolder.get(YOU_ROOT)||[]};
}

export function searchYouAreas(atlas, query='') {
  const terms=query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if(!terms.length)return [];
  return atlas.folders.filter(folder=>folder.id!==YOU_ROOT&&terms.every(term=>(atlas.paths.get(folder.id)||[]).map(item=>item.name).join(' / ').toLocaleLowerCase().includes(term)));
}

export function boardViewContext(repository,boardId) {
  const board=repository?.boards?.find(item=>item.id===boardId);
  if(!board)return null;
  const folders=youFolders(repository),personal=folders.some(folder=>folder.id===board.folder_id);
  return {id:board.id,name:board.name,personal,protected:personal||['sensitive','restricted'].includes(board.sensitivity)};
}
