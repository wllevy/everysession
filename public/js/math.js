import { renderToString } from '../vendor/katex.min.mjs';

const limit = 16384;
const delimiters = { '\\[': '\\]', $$: '$$', '[': ']' };

// Some transcripts have lost the backslashes on \[ and \]. Only accept bare
// brackets on lines of their own, and require TeX inside to avoid eating lists.
function block(state, start, end, silent) {
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  const line = (n) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]).trimEnd();
  const first = line(start);
  const open = first === '[' ? '[' : first.slice(0, 2);
  const close = delimiters[open];
  if (!close) return false;
  for (let n = start; n < end; n++) {
    if (state.eMarks[n] - state.bMarks[start] > limit || state.sCount[n] < state.blkIndent)
      return false;
    const last = line(n);
    if (n === start && first === open) continue;
    const body = n === start ? last.slice(open.length) : last;
    if (open !== '[' && body.includes(close) && body.indexOf(close) !== body.length - close.length)
      return false;
    if (open === '[' ? last !== close : !last.endsWith(close)) {
      if (!last) return false;
      continue;
    }
    const raw = state.getLines(start, n + 1, state.blkIndent, false).trim();
    const tex = raw.slice(open.length, -close.length).trim();
    if (!tex) return false;
    if (open === '[') {
      const command = /(?:^|[^\\])\\[a-zA-Z]+/.test(tex);
      const equation = tex.includes('=') && /[_^]/.test(tex);
      if ((!command && !equation) || /^["']/.test(tex)) return false;
    }
    if (silent) return true;
    const token = state.push('math_display', 'math', 0);
    token.content = tex;
    token.markup = raw;
    token.map = [start, n + 1];
    state.line = n + 1;
    return true;
  }
  return false;
}

function inline(state, silent) {
  const { src, pos, posMax } = state;
  if (src[pos] !== '\\' && src[pos] !== '$') return false;
  const open = src.slice(pos, pos + 2);
  const single = src[pos] === '$' && open !== '$$';
  const close = single ? '$' : open === '\\(' ? '\\)' : delimiters[open];
  if (!close) return false;
  const start = pos + close.length;
  if (single && /\s/.test(src[start])) return false;
  for (let i = start; i < Math.min(posMax, pos + limit); i++) {
    if (src[i] === '\n') return false;
    if (src.startsWith(close, i)) {
      const end = i + close.length;
      // Prices ($5 to $10) and shell paths ($HOME/bin:$PATH) aren't math.
      if (end > posMax || (single && (/\s/.test(src[i - 1]) || /\w/.test(src[end] || ''))))
        return false;
      const tex = src.slice(start, i).trim();
      if (!tex) return false;
      if (!silent) {
        const display = !single && open !== '\\(';
        const token = state.push(display ? 'math_display' : 'math_inline', 'math', 0);
        token.content = tex;
        token.markup = src.slice(pos, end);
      }
      state.pos = end;
      return true;
    }
    if (src[i] === '\\') i++;
  }
  return false;
}

function typeset(tex, displayMode) {
  return renderToString(tex, {
    displayMode,
    output: 'mathml',
    trust: false,
    throwOnError: true,
    strict: 'ignore',
    maxExpand: 500,
    maxSize: 12,
  });
}

// A wide gap between complete equations is a natural wrapping point on a
// phone. If the separator is inside a group, typeset the whole expression.
function display(tex) {
  const parts = tex.split(/(?<=[,;])\s*\\qquad\b\s*/);
  if (parts.length > 1 && parts.every((part) => part.includes('='))) {
    try {
      return parts.map((part) => typeset(part, true)).join('');
    } catch {
      // The parts may depend on each other (e.g. an aligned environment).
    }
  }
  return typeset(tex, true);
}

export function installMath(md) {
  md.block.ruler.before('fence', 'math_display', block, {
    alt: ['paragraph', 'blockquote', 'list'],
  });
  md.inline.ruler.before('escape', 'math_inline', inline);
  function render(tokens, idx) {
    const { content, type, markup } = tokens[idx];
    try {
      return type === 'math_display'
        ? '<span class="math-display">' + display(content) + '</span>'
        : typeset(content, false);
    } catch {
      // Incomplete streaming replies and unsupported macros stay readable.
      return '<code class="math-source">' + md.utils.escapeHtml(markup) + '</code>';
    }
  }
  md.renderer.rules.math_inline = md.renderer.rules.math_display = render;
}
