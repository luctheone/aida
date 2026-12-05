import React, {useEffect, useId, useMemo, useRef, useState} from 'react';
import {ArrowUpRight, ChevronDown, ChevronRight, FileText, Folder, FolderInput, FolderPlus, LayoutGrid, LockKeyhole, Pencil, Plus, X} from 'lucide-react';
import './repository-files.css';

const ROOT = 'repository';
const ROOT_IDS = ['personals', 'externals'];
export const LEGACY_BOARD = 'robotics-conquest';
const HINTS = {
  personals: 'Skills, habits, body & health',
  externals: 'Businesses, projects, subjects',
};
const DEMO_ROOTS = ROOT_IDS.map(id => ({id, name: id === 'personals' ? 'Personals' : 'Externals', parent_id: null}));
const LEGACY_FOLDER = {id: LEGACY_BOARD, name: 'Source drawings', parent_id: 'externals'};
const LEGACY_BOARD_ENTRY = {id: LEGACY_BOARD, name: 'Source drawings', folder_id: LEGACY_BOARD};
const UNIT_LIMIT = 50;

const protectedRecord = record => ['sensitive', 'restricted'].includes(record?.sensitivity);
const unitTitle = record => protectedRecord(record) ? 'Protected memory' : String(record?.title || 'Untitled');
const unitType = record => String(record?.type || 'Unit').replace(/^org(?:anization)?$/, 'Organization');
const byName = (a, b) => a.name.localeCompare(b.name, undefined, {numeric: true});

function folderPath(folder, folders) {
  const path = [];
  const seen = new Set();
  for (let next = folder; next && !seen.has(next.id); next = folders.get(next.parent_id)) {
    seen.add(next.id);
    path.unshift(next);
  }
  return path;
}

function RepositoryRow({icon: Icon, name, detail, onClick}) {
  return <li><button type="button" className="repository-entry" onClick={onClick}>
    <span className="repository-entry-icon"><Icon size={17}/></span>
    <span className="repository-entry-copy"><strong>{name}</strong>{detail && <small>{detail}</small>}</span>
    <ChevronRight className="repository-entry-chevron" size={13}/>
  </button></li>;
}

function UnitList({units, expanded, onToggle, onOpen, query}) {
  const [limit, setLimit] = useState(UNIT_LIMIT);
  const id = useId();
  return <section className="repository-units">
    <button type="button" className="repository-units-toggle" onClick={onToggle} aria-expanded={expanded} aria-controls={id}>
      {expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
      <span>Units</span><small>{units.length}</small>
    </button>
    {expanded && <div id={id}>
      {units.length > 0 ? <ul className="repository-entry-list">
        {units.slice(0, limit).map(record => <RepositoryRow
          key={record.id}
          icon={protectedRecord(record) ? LockKeyhole : FileText}
          name={unitTitle(record)}
          detail={protectedRecord(record) ? 'Protected record' : unitType(record)}
          onClick={() => onOpen(record.id, 'memory')}
        />)}
      </ul> : <p className="repository-quiet">{query ? 'No matching units.' : 'This board is empty. Add a record on the board to create a unit.'}</p>}
      {limit < units.length && <button type="button" className="repository-action" onClick={() => setLimit(value => value + UNIT_LIMIT)}>Show more units</button>}
    </div>}
  </section>;
}

function EntryForm({form, onCancel, onSaved}) {
  const [value, setValue] = useState(form.value || '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const isMove = Boolean(form.destinations);
  async function save(event) {
    event.preventDefault();
    if (pending || !value.trim()) return;
    setPending(true);
    setError('');
    try {
      await form.save(value.trim());
      if (!mounted.current) return;
      onSaved?.(value.trim());
      onCancel();
    } catch (failure) {
      if (!mounted.current) return;
      setError(failure?.message || 'Could not save this change.');
      setPending(false);
    }
  }
  return <form className="repository-entry-form" onSubmit={save}>
    <label htmlFor={id}>{form.label}</label>
    <div>
      {isMove ? <select id={id} value={value} onChange={event => setValue(event.target.value)} disabled={pending} autoFocus>
        <option value="">Choose a folder</option>
        {form.destinations.map(folder => <option key={folder.id} value={folder.id}>{folder.path}</option>)}
      </select> : <input id={id} value={value} onChange={event => setValue(event.target.value)} disabled={pending} maxLength={100} autoFocus/>}
      <button type="submit" disabled={pending || !value.trim()}>{pending ? 'Saving…' : form.verb}</button>
      <button type="button" className="repository-form-close" onClick={onCancel} disabled={pending} aria-label="Cancel repository change"><X size={14}/></button>
    </div>
    {error && <p role="alert">{error}</p>}
  </form>;
}

export default function RepositoryFiles({repository, nodes, folderId, boardId, unitsOpen, query, navigate, onOpen, onOpenBoard, onCreateFolder, onCreateBoard, onRenameFolder, onRenameBoard, onMoveFolder, onMoveBoard}) {
  const [form, setForm] = useState(null);
  const folders = repository?.folders || (nodes.length ? [...DEMO_ROOTS, LEGACY_FOLDER] : DEMO_ROOTS);
  const boards = repository?.boards || (nodes.length ? [LEGACY_BOARD_ENTRY] : []);
  const foldersById = useMemo(() => new Map(folders.map(folder => [folder.id, folder])), [folders]);
  const folder = foldersById.get(folderId);
  const board = boards.find(item => item.id === boardId && item.folder_id === folder?.id);
  const path = folderPath(folder, foldersById);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matches = text => text.toLocaleLowerCase().includes(normalizedQuery);
  const childFolders = folder
    ? folders.filter(child => child.parent_id === folder.id && matches(child.name)).sort(byName)
    : ROOT_IDS.map(id => foldersById.get(id)).filter(child => child && matches(child.name));
  const childBoards = folder
    ? boards.filter(child => child.folder_id === folder.id && matches(child.name)).sort(byName)
    : [];
  const units = board ? nodes.filter(node => (node.board_id || LEGACY_BOARD) === board.id && matches(unitTitle(node)))
    .sort((a, b) => unitTitle(a).localeCompare(unitTitle(b), undefined, {numeric: true})) : [];
  const selectedKey = `${folder?.id || ROOT}:${board?.id || ''}`;
  const displayedForm = form?.key === selectedKey ? form : null;
  const enter = (id, nextBoard = null) => {
    setForm(null);
    navigate({folder: id, board: nextBoard, unitsOpen: false, query: ''});
  };
  const toggleUnits = () => navigate({unitsOpen: !(unitsOpen || normalizedQuery), ...(normalizedQuery ? {query: ''} : {})});
  function rename() {
    const item = board || folder;
    const action = board ? onRenameBoard : onRenameFolder;
    setForm({key: selectedKey, label: board ? 'Board name' : 'Folder name', verb: 'Save', value: item.name, save: name => action({id: item.id, name})});
  }
  function move() {
    const item = board || folder;
    const currentParent = board ? board.folder_id : folder.parent_id;
    const destinations = folders.filter(target => target.id !== currentParent).map(target => ({
      id: target.id,
      ancestors: folderPath(target, foldersById),
    })).filter(target => board || !target.ancestors.some(ancestor => ancestor.id === item.id))
      .map(target => ({id: target.id, path: target.ancestors.map(ancestor => ancestor.name).join(' / ')}))
      .sort((a, b) => a.path.localeCompare(b.path));
    setForm({key: selectedKey, label: board ? 'Move board to' : 'Move folder to', verb: 'Move', destinations,
      save: destination => board ? onMoveBoard({id: item.id, folder_id: destination}) : onMoveFolder({id: item.id, parent_id: destination}),
      onSaved: destination => board && enter(destination, board.id),
    });
  }
  const canRename = board ? Boolean(onRenameBoard) : Boolean(folder?.parent_id && onRenameFolder);
  const canMove = board ? Boolean(onMoveBoard) : Boolean(folder?.parent_id && onMoveFolder);

  return <main className="repository-content repository-file-browser">
    <nav className="repository-breadcrumb repository-file-path" aria-label="Repository path">
      {path.length > 0 ? <button type="button" onClick={() => enter(ROOT)}>Repository</button> : <span aria-current="location">Repository</span>}
      {path.map((step, index) => <React.Fragment key={step.id}>
        <ChevronRight size={10} aria-hidden="true"/>
        {index < path.length - 1 || board ? <button type="button" title={step.name} onClick={() => enter(step.id)}>{step.name}</button> : <span title={step.name} aria-current="location">{step.name}</span>}
      </React.Fragment>)}
      {board && <><ChevronRight size={10} aria-hidden="true"/><span title={board.name} aria-current="location">{board.name}</span></>}
    </nav>
    <div className="repository-file-scroll">
      {folder && <div className="repository-file-actions">
        {board && onOpenBoard && <button type="button" className="repository-action is-primary" onClick={() => onOpenBoard(board.id)}><LayoutGrid size={13}/>Open board<ArrowUpRight size={12}/></button>}
        {!board && onCreateFolder && <button type="button" className="repository-action" onClick={() => setForm({key: selectedKey, label: 'Folder name', verb: 'Create', save: name => onCreateFolder({name, parent_id: folder.id})})}><FolderPlus size={13}/>New folder</button>}
        {!board && onCreateBoard && <button type="button" className="repository-action" onClick={() => setForm({key: selectedKey, label: 'Board name', verb: 'Create', save: name => onCreateBoard({name, folder_id: folder.id})})}><Plus size={13}/>New board</button>}
        {canRename && <button type="button" className="repository-action is-icon" aria-label={board ? 'Rename board' : 'Rename folder'} title={board ? 'Rename board' : 'Rename folder'} onClick={rename}><Pencil size={13}/></button>}
        {canMove && <button type="button" className="repository-action is-icon" aria-label={board ? 'Move board' : 'Move folder'} title={board ? 'Move board' : 'Move folder'} onClick={move}><FolderInput size={13}/></button>}
      </div>}
      {displayedForm && <EntryForm key={`${selectedKey}:${displayedForm.label}:${displayedForm.verb}`} form={displayedForm} onSaved={displayedForm.onSaved} onCancel={() => setForm(null)}/>}
      {board ? <UnitList key={board.id} units={units} expanded={unitsOpen || Boolean(normalizedQuery)} onToggle={toggleUnits} onOpen={onOpen} query={normalizedQuery}/>
        : <>
          <ul className={`repository-entry-list ${folder ? '' : 'is-root'}`} aria-label={folder ? `${folder.name} contents` : 'Repository sections'}>
            {childFolders.map(child => <RepositoryRow key={`folder:${child.id}`} icon={Folder} name={child.name} detail={folder ? null : HINTS[child.id]} onClick={() => enter(child.id)}/>)}
            {childBoards.map(child => <RepositoryRow key={`board:${child.id}`} icon={LayoutGrid} name={child.name} detail="Board" onClick={() => enter(folder.id, child.id)}/>)}
          </ul>
          {!childFolders.length && !childBoards.length && <p className="repository-quiet">{normalizedQuery ? 'No matching folders or boards.' : 'Create a folder or board to get started.'}</p>}
        </>}
    </div>
  </main>;
}
