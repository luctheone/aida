import test from 'node:test';
import assert from 'node:assert/strict';
import {codeLabel,inlineTokens,parseMarkdown} from './markdownBlocks.mjs';

const kinds=input=>parseMarkdown(input).map(block=>block.kind);

test('a streamed answer keeps its shape when the closing fence has not arrived',()=>{
  assert.deepEqual(parseMarkdown('```bash\nnpm ci'),[{kind:'code',lang:'bash',text:'npm ci'}]);
  assert.deepEqual(parseMarkdown('```js\nconst a=1\n```\nafter').map(block=>block.kind),['code','paragraph']);
  assert.equal(parseMarkdown('~~~\nkeep\n~~~\n')[0].text,'keep');
  assert.equal(parseMarkdown('```py\nprint(1)\n\n```')[0].text,'print(1)');
});
test('headings rules quotes and paragraphs each become one block',()=>{
  assert.deepEqual(kinds('# t\n\nbody line\nwrapped\n\n> said\n> again\n\n---\n\n## two'),
    ['heading','paragraph','quote','rule','heading']);
  const blocks=parseMarkdown('###### tiny\n\n- item');
  assert.equal(blocks[0].level,3);
  assert.deepEqual(blocks[1].items,[{kind:'bullet',indent:0,text:'item'}]);
});
test('a bullet run and a numbered run never merge into one list',()=>{
  const blocks=parseMarkdown('- [x] done task\n- [ ] open task\n1. first\n2. second');
  assert.equal(blocks.length,2);
  assert.equal(blocks[0].ordered,false);
  assert.deepEqual(blocks[0].items,[
    {kind:'task',checked:true,indent:0,text:'done task'},
    {kind:'task',checked:false,indent:0,text:'open task'}
  ]);
  assert.equal(blocks[1].ordered,true);
  assert.deepEqual(blocks[1].items.map(item=>item.kind),['ordered','ordered']);
  assert.deepEqual(parseMarkdown('  - nested\n    - deeper')[0].items.map(item=>item.indent),[2,4]);
});
test('a table needs a delimiter row and keeps escaped pipes inside their cell',()=>{
  const [table]=parseMarkdown('| Step | Time |\n|:---|---:|\n| `build` | 4s |\n| a | a \\| b |');
  assert.deepEqual(table.head,['Step','Time']);
  assert.deepEqual(table.align,['left','right']);
  assert.deepEqual(table.rows,[['`build`','4s'],['a','a | b']]);
  assert.deepEqual(kinds('a | b\nplain line'),['paragraph']);
  assert.deepEqual(kinds('| a |\n|---|\n| short |'),['table']);
  assert.deepEqual(parseMarkdown('| a | b |\n|---|---|\n| only |')[0].rows,[['only','']]);
  assert.deepEqual(kinds('text\n| a |\n|---|\n| v |\n'),['paragraph','table']);
  assert.deepEqual(kinds('| a |\n|---|'),['table']);
});
test('inline markup produces spans, never elements',()=>{
  assert.deepEqual(inlineTokens('a <img src=x onerror=alert(1)> **b** `c` _d_'),[
    {kind:'text',text:'a  '},{kind:'strong',text:'b'},{kind:'text',text:' '},{kind:'code',text:'c'},
    {kind:'text',text:' '},{kind:'em',text:'d'}
  ]);
  assert.deepEqual(inlineTokens('see [docs](https://a.example/x/y)'),[
    {kind:'text',text:'see '},{kind:'link',text:'docs',href:'https://a.example/x/y'}
  ]);
  for(const href of ['javascript:alert(1)','data:text/html,x','file:///etc/passwd','']){
    const spans=inlineTokens(`[x](${href})`);
    assert.equal(spans.some(span=>span.kind==='link'),false,href);
    assert.equal(spans.map(span=>span.text).join(''),`[x](${href})`,href);
  }
  assert.deepEqual(inlineTokens(''),[]);
});
test('code rails are named in a reader\'s words',()=>{
  assert.equal(codeLabel('py'),'Python');
  assert.equal(codeLabel('TSX'),'TypeScript');
  assert.equal(codeLabel(''),'code');
  assert.equal(codeLabel('rust'),'Rust');
});
test('blank and whitespace-only input parse to nothing',()=>{
  assert.deepEqual(parseMarkdown(''),[]);
  assert.deepEqual(parseMarkdown('\n  \n\t\n'),[]);
  assert.deepEqual(parseMarkdown(null),[]);
});
