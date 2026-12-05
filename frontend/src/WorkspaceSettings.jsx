import React,{useState} from 'react';
import PersonalityEditor from './PersonalityEditor';
import OrbWardrobe from './OrbWardrobe';
import ModelPowerControl from './ModelPowerControl';
import AgentPermissions from './AgentPermissions';
import AgentPresence from './AgentPresence';
import {Activity,ArrowUpRight,BookOpen,ChevronRight,Download,Folder,Moon,RefreshCw,Scan,ShieldCheck,Shirt,Sparkles,Upload} from 'lucide-react';

export default function WorkspaceSettings({onImport,onSources,onAudit,onBackup,onDataFolder,onAttention,onRefresh,onLeaveDemo,sourceCount=0,busy=false,apiClient,demo=false,deployed=false,workspaceGeneration,workbench,presence,initialView='general'}){
  const [view,setView]=useState(initialView),[personalityOpened,setPersonalityOpened]=useState(false);
  const rows=[
    [Sparkles,'Personality','Voice, judgment and system prompt',()=>{setPersonalityOpened(true);setView('personality')}],
    ...(workbench?.available?[[ShieldCheck,'Permissions','Coding folder, browser and computer use',()=>setView('permissions')]]:[]),
    [Moon,'Unattended work','What keeps going when you step away',()=>setView('presence')],
    [Shirt,'Orb wardrobe','A little character. All pieces free.',()=>setView('wardrobe')],
    [Upload,'Import','Conversations and notes',onImport],
    [BookOpen,'Original sources',`${sourceCount} saved records`,onSources],
    [Activity,'History','Changes to your memory',onAudit],
    ...(deployed?[]:[[Download,'Back up','Encrypted copy on this Mac',onBackup]]),
    ...(onDataFolder?[[Folder,'Data folder','Open in Finder',onDataFolder]]:[]),
    [Scan,'Attention','Saved dates and open questions',onAttention],
    [RefreshCw,'Refresh','Reload saved changes',onRefresh],
  ];
  return <div className="workspace-settings"><div className="workspace-settings-list" hidden={view!=='general'}>{!deployed&&<ModelPowerControl apiClient={apiClient} workspaceGeneration={workspaceGeneration} demo={demo}/>}{rows.map(([Icon,title,description,action])=><button key={title} onClick={action} disabled={busy||!action}><Icon size={15}/><span><strong>{title}</strong><small>{description}</small></span><ChevronRight size={12}/></button>)}</div><div className="workspace-settings-shortcuts" hidden={view!=='general'}><span><kbd>⌘ K</kbd>Find in memory</span><span><kbd>⌘ 1</kbd>Desk</span><span><kbd>⌘ 2</kbd>Board</span></div><div className="workspace-settings-bottom" hidden={view!=='general'}><p><ShieldCheck size={12}/>Memory stays encrypted{deployed?' in this deployment.':' on this Mac.'}</p>{demo&&onLeaveDemo&&<button className="desk-open-record" onClick={onLeaveDemo}><ArrowUpRight size={14}/><span>Leave the fictional example</span></button>}</div>{view==='permissions'&&<AgentPermissions apiClient={apiClient} workspaceGeneration={workspaceGeneration} demo={demo} workbench={workbench} onBack={()=>setView('general')}/>} {view==='presence'&&<AgentPresence deployed={deployed} presence={presence} apiClient={apiClient} onBack={()=>setView('general')}/>} {view==='wardrobe'&&<div className="workspace-wardrobe-pane"><OrbWardrobe demo={demo} onBack={()=>setView('general')}/></div>}{personalityOpened&&<div className="workspace-personality-pane" hidden={view!=='personality'}><PersonalityEditor apiClient={apiClient} demo={demo} workspaceGeneration={workspaceGeneration} onBack={()=>setView('general')}/></div>}</div>;
}
