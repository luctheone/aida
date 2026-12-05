import React from 'react';
import guideText from '../../personality/donna-inspired-personality.md?raw';
import './personality-guide.css';

// This is a bundled, public authored guide. Render text as React children rather
// than HTML; only the small set of Markdown features used by the guide is read.
const blocks=guideText.trim().split(/\n\s*\n/);

function httpsLink(value){
  try{
    const url=new URL(value);
    return url.protocol==='https:'&&!url.username&&!url.password?url.href:null;
  }catch{return null;}
}

function inline(text,onOpenPrompt){
  const output=[],tokens=/\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let cursor=0;
  for(const match of text.matchAll(tokens)){
    if(match.index>cursor)output.push(text.slice(cursor,match.index));
    const key=match.index;
    if(match[1]){
      const destination=match[2],href=httpsLink(destination);
      if(destination==='default-system-prompt.md')output.push(<button key={key} type="button" className="personality-guide-prompt-link" onClick={onOpenPrompt}>{match[1]}</button>);
      else if(href&&window.aidaDesktop?.isNative)output.push(<span key={key} className="personality-guide-source">{match[1]}<small>{href}</small></span>);
      else if(href)output.push(<a key={key} href={href} target="_blank" rel="noopener noreferrer">{match[1]}</a>);
      else output.push(<span key={key}>{match[1]}</span>);
    }else if(match[3])output.push(<strong key={key}>{match[3]}</strong>);
    else output.push(<em key={key}>{match[4]}</em>);
    cursor=match.index+match[0].length;
  }
  if(cursor<text.length)output.push(text.slice(cursor));
  return output;
}

export default function PersonalityGuide({onOpenPrompt}){
  return <section className="personality-guide" aria-label="Personality guide">
    <p className="personality-guide-explanation">Full guide and examples. The compact system prompt is what AIDA uses for replies.</p>
    <article className="personality-guide-content" aria-label="Full AIDA personality guide" tabIndex={0}>
      {blocks.map((block,index)=>{
        const heading=block.match(/^(#{1,3})\s+(.+)$/);
        if(heading){const Heading=`h${heading[1].length+1}`;return <Heading key={index}>{inline(heading[2],onOpenPrompt)}</Heading>;}
        return <p key={index}>{inline(block.replace(/\n/g,' '),onOpenPrompt)}</p>;
      })}
    </article>
  </section>;
}
