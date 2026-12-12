/**
 * Email body helpers. Email HTML comes from anyone on the internet, so these work in linear
 * time with plain index scanning (no backtracking regular expressions over the document) and
 * cap their input. The resulting text is what tickets show; raw HTML is kept only for the
 * "view original email" screen, which must sanitise it before rendering.
 */

export const MAX_HTML_INPUT = 2_000_000;
export const MAX_TEXT_OUTPUT = 1_000_000;

const SKIP_CONTENT = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'xml', 'svg', 'object']);
const BLOCK = new Set([
  'p', 'div', 'tr', 'table', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre',
  'section', 'article', 'header', 'footer', 'hr', 'dl', 'dt', 'dd', 'address', 'center',
]);

const NAMED: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', euro: '€',
  pound: '£', yen: '¥', rupee: '₹', times: '×', divide: '÷', zwnj: '', zwj: '', shy: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,8});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Tidies plain text: unify newlines, drop control characters, trim lines, at most one blank line. */
export function normaliseText(s: string): string {
  const lines = s
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​﻿]/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim());
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    out.push(l);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n').slice(0, MAX_TEXT_OUTPUT);
}

/** Converts email HTML to readable text in a single linear pass. */
export function htmlToText(input: string): string {
  const html = input.length > MAX_HTML_INPUT ? input.slice(0, MAX_HTML_INPUT) : input;
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let lineOpen = false; // has text been written since the last line break?
  // Source whitespace (indentation, newlines between tags) is not layout in HTML: collapse it.
  const text = (t: string) => {
    const collapsed = t.replace(/[ \t\r\n\f]+/g, ' ');
    if (collapsed.trim()) lineOpen = true;
    parts.push(collapsed);
  };
  // Block boundaries start a new line once; <br> always does (so <br><br> leaves a blank line).
  const block = () => {
    if (lineOpen) parts.push('\n');
    lineOpen = false;
  };
  const br = () => {
    parts.push('\n');
    lineOpen = false;
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      text(html.slice(i));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break; // unterminated tag: drop the rest
    const raw = lower.slice(lt + 1, gt);
    const closing = raw.startsWith('/');
    const name = /^\/?\s*([a-z][a-z0-9:-]*)/.exec(raw.slice(0, 40))?.[1] ?? '';
    i = gt + 1;
    if (!closing && SKIP_CONTENT.has(name) && !raw.endsWith('/')) {
      const end = lower.indexOf(`</${name}`, i);
      if (end === -1) break;
      const endGt = html.indexOf('>', end);
      i = endGt === -1 ? html.length : endGt + 1;
      continue;
    }
    if (name === 'br') br();
    else if (name === 'li' && !closing) {
      block();
      parts.push('- ');
    } else if (name === 'td' || name === 'th') parts.push(closing ? ' ' : '');
    else if (BLOCK.has(name)) block();
    else if (name === 'img' && !closing) {
      const alt = /\salt\s*=\s*(?:"([^"]{0,200})"|'([^']{0,200})')/.exec(html.slice(lt, gt + 1));
      if (alt && (alt[1] ?? alt[2])) text(`[${alt[1] ?? alt[2]}]`);
    }
  }
  return normaliseText(decodeEntities(parts.join('')));
}

/**
 * Removes the quoted history from a reply when the provider didn't give us the unique part:
 * everything from a "-----Original Message-----", an Outlook "From: … Sent:" header block,
 * or an "On <date>, <name> wrote:" line, plus ">"-quoted lines.
 */
export function stripQuotedReply(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]!;
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(l)) break;
    if (/^_{10,}$/.test(l) && /^from:/i.test(lines[n + 1] ?? '')) break;
    if (/^from:\s.+/i.test(l) && /^(sent|date):\s/i.test(lines[n + 1] ?? '')) break;
    if (/^on .{4,200} wrote:$/i.test(l)) break;
    if (l.startsWith('>')) continue;
    out.push(l);
  }
  return normaliseText(out.join('\n'));
}
