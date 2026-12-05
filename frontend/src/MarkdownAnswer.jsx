import React,{useEffect,useRef,useState} from 'react';
import {Copy,CopyCheck,SquareCheck,Square} from 'lucide-react';
import {codeLabel,inlineTokens,parseMarkdown} from './markdownBlocks.mjs';
import './markdown-answer.css';

// The wrapper denies navigation, popups and downloads, so an answer's link cannot open here. A copy
// control is what the current rules allow; a failed write says so instead of pretending.
async function writeClipboard(value) {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; } } catch {}
  try {
    const scratch = document.createElement('textarea');
    scratch.value = value; scratch.setAttribute('readonly', '');
    Object.assign(scratch.style, { position:'fixed', top:'-1000px', opacity:'0' });
    document.body.appendChild(scratch); scratch.select();
    const copied = document.execCommand('copy');
    scratch.remove();
    return copied;
  } catch { return false; }
}

function useCopy() {
  const [state, setState] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async value => {
    clearTimeout(timer.current);
    setState(await writeClipboard(value) ? 'copied' : 'blocked');
    timer.current = setTimeout(() => setState(''), 1900);
  };
  return { state, copy };
}

function Spans({text}) {
  return inlineTokens(text).map((span, index) => {
    if (span.kind === 'code') return <code key={index}>{span.text}</code>;
    if (span.kind === 'strong') return <strong key={index}><Spans text={span.text}/></strong>;
    if (span.kind === 'em') return <em key={index}><Spans text={span.text}/></em>;
    if (span.kind === 'link') return <LinkSpan key={index} span={span}/>;
    return <React.Fragment key={index}>{span.text}</React.Fragment>;
  });
}

function LinkSpan({span}) {
  const { state, copy } = useCopy();
  return <a className="md-link" href={span.href} title={`${span.href} — AIDA opens no external pages`}
    onClick={event => { event.preventDefault(); void copy(span.href); }}>
    <Spans text={span.text}/>{state === 'copied' && <span className="md-link-note">address copied</span>}
    {state === 'blocked' && <span className="md-link-note">copy blocked</span>}
  </a>;
}

function CodeBlock({block}) {
  const { state, copy } = useCopy();
  const Icon = state === 'copied' ? CopyCheck : Copy;
  return <div className="md-code" data-lang={block.lang || ''}>
    <div className="md-code-rail">
      <span>{codeLabel(block.lang)}</span>
      <button type="button" onClick={() => void copy(block.text)} aria-label={`Copy the ${codeLabel(block.lang)} block`}>
        <Icon size={11}/>{state === 'copied' ? 'Copied' : state === 'blocked' ? 'Copy blocked' : 'Copy'}
      </button>
    </div>
    <pre><code>{block.text}</code></pre>
  </div>;
}

function Table({block}) {
  return <div className="md-table-wrap">
    <table className="md-table">
      <thead><tr>{block.head.map((cell, index) =>
        <th key={index} data-align={block.align[index] || ''}><Spans text={cell}/></th>)}</tr></thead>
      <tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, index) =>
        <td key={index} data-align={block.align[index] || ''}><Spans text={cell}/></td>)}</tr>)}</tbody>
    </table>
  </div>;
}

function List({block}) {
  // The indent is Markdown's own leading space, carried as a custom property so a task row can pull
  // its box back onto the text column without an inline margin fighting the stylesheet.
  const depth = item => ({ '--md-indent': `${item.indent >= 2 ? 15 : 0}px` });
  return block.ordered
    ? <ol className="md-list">{block.items.map((item, index) =>
      <li key={index} style={depth(item)}><Spans text={item.text}/></li>)}</ol>
    : <ul className="md-list">{block.items.map((item, index) => item.kind === 'task'
      ? <li key={index} className="md-task" data-checked={String(item.checked)} style={depth(item)}>
        {item.checked ? <SquareCheck size={12}/> : <Square size={12}/>}<span><Spans text={item.text}/></span></li>
      : <li key={index} style={depth(item)}><Spans text={item.text}/></li>)}</ul>;
}

const HEADING_TAG = { 1: 'h2', 2: 'h3', 3: 'h4' };

const render = (block, index) => {
  if (block.kind === 'heading') {
    const Tag = HEADING_TAG[block.level] || 'h4';
    return <Tag key={index} className="md-heading"><Spans text={block.text}/></Tag>;
  }
  if (block.kind === 'code') return <CodeBlock key={index} block={block}/>;
  if (block.kind === 'list') return <List key={index} block={block}/>;
  if (block.kind === 'table') return <Table key={index} block={block}/>;
  if (block.kind === 'quote') return <blockquote key={index}><Spans text={block.text}/></blockquote>;
  if (block.kind === 'rule') return <hr key={index}/>;
  return <p key={index}><Spans text={block.text}/></p>;
};

export default function MarkdownAnswer({ text, className = '' }) {
  const blocks = parseMarkdown(text);
  // A line break inside a paragraph is a soft wrap in Markdown, so the block keeps flowing rather
  // than preserving the responder's own column width.
  return <div className={`md-answer ${className}`.trim()}>{blocks.map(render)}</div>;
}
