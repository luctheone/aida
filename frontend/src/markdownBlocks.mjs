// The agent's answers arrive as Markdown, and a transcript that shows raw fences is not a working
// surface. This parses an answer into blocks without a library and without HTML, because the text
// comes from a responder: it is content to render, never markup to trust.
const FENCE = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9+#._-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.+)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;

const clean = value => String(value ?? '');

/** A table row's cells. An escaped pipe stays inside its cell instead of ending it. */
function cells(line) {
  const body = clean(line).trim().replace(/^\|/, '').replace(/\|$/, '');
  const out = [];
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === '|') { current += '|'; i += 1; continue; }
    if (ch === '|') { out.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  out.push(current.trim());
  return out;
}

/** The `|---|:--:|` row that tells a table header from a line that merely contains a pipe. */
function isDelimiterRow(line) {
  if (!clean(line).includes('|')) return false;
  const parts = cells(line);
  return parts.length > 0 && parts.every(part => /^:?-+:?$/.test(part));
}

function alignment(line) {
  return cells(line).map(part => (part.startsWith(':') && part.endsWith(':') ? 'center'
    : part.endsWith(':') ? 'right' : part.startsWith(':') ? 'left' : ''));
}

const isTableStart = (lines, index) => clean(lines[index]).includes('|') && isDelimiterRow(clean(lines[index + 1] ?? ''));

/** One pass over the lines. An unclosed fence still becomes a code block, so a streamed answer
 *  keeps its shape instead of flashing as prose and reflowing when the closing ticks land. */
export function parseMarkdown(input) {
  const lines = clean(input).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = line.match(FENCE);
    if (fence) {
      const marker = fence[1][0];
      const lang = clean(fence[2]).toLowerCase();
      const body = [];
      index += 1;
      while (index < lines.length && !(lines[index].trim().startsWith(marker.repeat(3)) && lines[index].match(FENCE))) {
        body.push(lines[index]); index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', lang, text: body.join('\n').replace(/\n+$/, '') });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ kind: 'heading', level: Math.min(3, heading[1].length), text: heading[2].trim() });
      index += 1; continue;
    }
    if (RULE.test(line)) { blocks.push({ kind: 'rule' }); index += 1; continue; }
    const quote = line.match(QUOTE);
    if (quote) {
      const body = [quote[1]];
      index += 1;
      while (index < lines.length && lines[index].match(QUOTE)) body.push(lines[index].match(QUOTE)[1]), index += 1;
      blocks.push({ kind: 'quote', text: body.join('\n') });
      continue;
    }
    if (isTableStart(lines, index)) {
      const head = cells(line);
      const align = alignment(lines[index + 1]);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        const row = cells(lines[index]);
        rows.push(head.map((_, column) => row[column] ?? ''));
        index += 1;
      }
      blocks.push({ kind: 'table', head, align, rows });
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const items = [];
      const numberedFirst = NUMBERED.test(line);
      const sameKind = row => (NUMBERED.test(row) || BULLET.test(row)) && NUMBERED.test(row) === numberedFirst;
      while (index < lines.length && sameKind(lines[index])) {
        const numbered = lines[index].match(NUMBERED);
        const bullet = lines[index].match(BULLET);
        const raw = numbered ? numbered[3] : bullet[2];
        const indent = clean(numbered ? numbered[1] : bullet[1]).length;
        const task = raw.match(TASK);
        items.push(task
          ? { kind: 'task', checked: task[1].toLowerCase() === 'x', indent, text: task[2] }
          : { kind: numbered ? 'ordered' : 'bullet', indent, text: raw });
        index += 1;
      }
      blocks.push({ kind: 'list', ordered: numberedFirst, items });
      continue;
    }
    const body = [line];
    index += 1;
    while (index < lines.length && lines[index].trim() && !lines[index].match(FENCE) &&
      !lines[index].match(HEADING) && !RULE.test(lines[index]) && !lines[index].match(QUOTE) &&
      !BULLET.test(lines[index]) && !NUMBERED.test(lines[index]) && !isTableStart(lines, index)) {
      body.push(lines[index]); index += 1;
    }
    blocks.push({ kind: 'paragraph', text: body.join('\n') });
  }
  return blocks;
}

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*|\*([^*\n]+?)\*|__([^_\n]+?)__|_([^_\n]+?)_|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const SAFE_HREF = /^https?:\/\/\S+$/i;
const UNSAFE = /<[^>]*>/g;

/** Inline spans only. A tag in the responder's text is stripped rather than rendered, and a link
 *  is clickable only when it is an http(s) address; anything else stays visible as written. */
export function inlineTokens(input) {
  const text = clean(input).replace(UNSAFE, '');
  const spans = [];
  let cursor = 0;
  INLINE.lastIndex = 0;
  let match;
  while ((match = INLINE.exec(text))) {
    if (match.index > cursor) spans.push({ kind: 'text', text: text.slice(cursor, match.index) });
    if (match[1] != null) spans.push({ kind: 'code', text: match[1] });
    else if (match[2] != null) spans.push({ kind: 'strong', text: match[2] });
    else if (match[3] != null) spans.push({ kind: 'em', text: match[3] });
    else if (match[4] != null) spans.push({ kind: 'strong', text: match[4] });
    else if (match[5] != null) spans.push({ kind: 'em', text: match[5] });
    else if (SAFE_HREF.test(match[7])) spans.push({ kind: 'link', text: match[6], href: match[7] });
    else spans.push({ kind: 'text', text: `[${match[6]}](${match[7]})` });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) spans.push({ kind: 'text', text: text.slice(cursor) });
  return spans;
}

const LANGUAGE_NAMES = {
  js: 'JavaScript', jsx: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript', py: 'Python', python: 'Python',
  sh: 'Shell', bash: 'Shell', zsh: 'Shell', json: 'JSON', yaml: 'YAML', yml: 'YAML', md: 'Markdown',
  html: 'HTML', css: 'CSS', sql: 'SQL', toml: 'TOML', diff: 'Diff', txt: 'Text',
};

/** A short label for a code block's rail, in the words a reader would use. */
export function codeLabel(lang) {
  const key = clean(lang).toLowerCase();
  if (!key) return 'code';
  return LANGUAGE_NAMES[key] || key[0].toUpperCase() + key.slice(1);
}
