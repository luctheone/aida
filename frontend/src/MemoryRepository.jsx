import React, {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {BookOpen, ChevronRight, Folder, GitBranch, List, LockKeyhole, Maximize2, Search, X} from 'lucide-react';
import AidaSigil from './AidaSigil';
import RepositoryFiles, {LEGACY_BOARD} from './RepositoryFiles';
import RepositoryNetwork from './RepositoryNetwork';
import {InstrumentButton, InstrumentSegments} from './DashboardControls';
import './memory-repository.css';

const EMPTY = [];
const DEFAULT_UI = {folder: 'repository', view: 'files', query: ''};
const protectedRecord = record => ['sensitive', 'restricted'].includes(record?.sensitivity);
const list = value => Array.isArray(value) ? value : EMPTY;
const titleOf = (record, kind) => protectedRecord(record)
  ? (kind === 'source' ? 'Protected original' : 'Protected memory')
  : String(record?.title || 'Untitled');
const typeOf = (record, kind) => kind === 'source'
  ? String(record?.format || 'Original record')
  : String(record?.type || 'Memory').replace(/^org(?:anization)?$/, 'Organization');
const excerpt = record => String(record.display_summary || record.body || '')
  .replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 130);

export default function MemoryRepository({deployed = false, state = {}, repository = state.repository, onSelect, onSource, onClose, onExpand, onOpenBoard, onCreateFolder, onCreateBoard, onRenameFolder, onRenameBoard, onMoveFolder, onMoveBoard, presentation = 'dialog', uiState, onUiStateChange, active = true, cacheScope}) {
  const embedded = presentation === 'panel';
  const [localUi, setLocalUi] = useState(DEFAULT_UI);
  const ui = uiState || localUi;
  const view = ui.view || 'files';
  const query = ui.query || '';
  const graphFolder = ui.graphFolder || (ui.folder === 'sources' ? 'sources' : 'memories');
  const navigate = patch => (onUiStateChange || setLocalUi)(previous => ({...previous, ...patch}));
  const dialog = useRef(null);
  const search = useRef(null);
  const closeRef = useRef(onClose);
  const id = useId();
  closeRef.current = onClose;
  const nodes = list(state.nodes), edges = list(state.edges), sources = list(state.sources);
  const protectedSourceIds = useMemo(() => new Set(sources.filter(protectedRecord).map(source => source.id)), [sources]);
  const graphRecords = useMemo(() => {
    if (view !== 'graph') return EMPTY;
    const kind = graphFolder === 'sources' ? 'source' : 'memory';
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return (kind === 'source' ? sources : nodes).filter(record => {
      const title = titleOf(record, kind);
      const text = protectedRecord(record) ? title : `${title} ${typeOf(record, kind)} ${excerpt(record)}`;
      return words.every(word => text.toLocaleLowerCase().includes(word));
    }).sort((a, b) => titleOf(a, kind).localeCompare(titleOf(b, kind)));
  }, [graphFolder, sources, nodes, query, view]);
  const open = useCallback((recordId, kind) => {
    onClose?.();
    if (kind === 'source') onSource?.(recordId);
    else onSelect?.(recordId, nodes.find(node => node.id === recordId)?.board_id || LEGACY_BOARD);
  }, [nodes, onClose, onSource, onSelect]);
  function openBoard(boardId) {
    onClose?.();
    onOpenBoard?.(boardId);
  }
  useEffect(() => {
    if (embedded) return;
    const previous = document.activeElement;
    search.current?.focus();
    const key = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]')]
        .filter(element => element.getClientRects().length);
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [embedded]);

  const searchLabel = view === 'graph' ? 'Find a memory or source' : ui.board ? 'Find a unit' : 'Find a folder or board';
  return <div className={embedded ? 'repository-panel' : 'memory-repository-backdrop'} onMouseDown={event => !embedded && event.target === event.currentTarget && onClose?.()}>
    <section ref={dialog} className={`memory-repository ${embedded ? 'is-panel' : ''}`} role={embedded ? 'region' : 'dialog'} aria-modal={embedded ? undefined : true} aria-label={embedded ? 'Memory repository' : undefined} aria-labelledby={embedded ? undefined : id}>
      {!embedded && <header className="repository-header">
        <span className="repository-brand"><AidaSigil size={26}/><h2 id={id}>Memory repository</h2></span>
        <InstrumentButton icon={X} label="Close memory repository" onClick={onClose}/>
      </header>}
      <div className="repository-toolbar">
        <label className="repository-search">
          <Search size={14}/>
          <input ref={search} aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={event => navigate({query: event.target.value})} onKeyDown={event => {
            if (view === 'graph' && event.key === 'Enter' && graphRecords.length) {
              event.preventDefault();
              open(graphRecords[0].id, graphFolder === 'sources' ? 'source' : 'memory');
            }
          }}/>
          {query && <button type="button" aria-label="Clear memory search" onClick={() => { navigate({query: ''}); search.current?.focus(); }}><X size={12}/></button>}
        </label>
        <InstrumentSegments label="Memory view" options={[
          {value: 'files', label: <><List size={12}/>Files</>},
          {value: 'graph', label: <><GitBranch size={12}/>Graph</>},
        ]} value={view} onChange={next => navigate({view: next, query: ''})}/>
      </div>
      <div className="repository-body">
        {view === 'files' ? <RepositoryFiles
          repository={repository} nodes={nodes} folderId={ui.folder} boardId={ui.board} unitsOpen={ui.unitsOpen}
          query={query} navigate={navigate} onOpen={open} onOpenBoard={onOpenBoard && openBoard}
          onCreateFolder={onCreateFolder} onCreateBoard={onCreateBoard} onRenameFolder={onRenameFolder} onRenameBoard={onRenameBoard}
          onMoveFolder={onMoveFolder} onMoveBoard={onMoveBoard}
        /> : <>
          <nav className="repository-folders" aria-label="Memory graph sections">
            <button type="button" aria-current={graphFolder === 'memories' ? 'page' : undefined} onClick={() => navigate({graphFolder: 'memories', query: ''})}><Folder size={14}/><span>Memories</span><small>{nodes.length}</small></button>
            <button type="button" aria-current={graphFolder === 'sources' ? 'page' : undefined} onClick={() => navigate({graphFolder: 'sources', query: ''})}><BookOpen size={14}/><span>Sources</span><small>{sources.length}</small></button>
          </nav>
          <main className="repository-content">
            <div className="repository-breadcrumb"><span>{graphFolder === 'sources' ? 'Sources' : 'Memories'}</span><ChevronRight size={10}/><span>{query ? `${graphRecords.length} matches` : `${graphRecords.length} records`}</span></div>
            <RepositoryNetwork records={graphRecords} nodes={nodes} edges={edges} folder={graphFolder} onOpen={open} protectedSourceIds={protectedSourceIds} cacheScope={cacheScope || state} cacheKey={query.trim().toLocaleLowerCase()} active={active}/>
          </main>
        </>}
      </div>
      <footer className="repository-footer"><LockKeyhole size={10}/><span>{deployed?'Encrypted · in this deployment':'Encrypted · on this Mac'}</span>{embedded ? <InstrumentButton icon={Maximize2} label="Expand memory repository" onClick={onExpand}/> : <kbd>esc</kbd>}</footer>
    </section>
  </div>;
}
