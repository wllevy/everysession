import { t } from './i18n/index.js';
import { installMath } from './math.js';
export const escapeHtml = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
// A line reference (file.md:33, file.ts:3:7, file.py#L10-L20) names the file.
const withoutLine = (path) =>
  path.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, '').replace(/:\d+(?:[-:]\d+)?$/, '');
export function localPath(href) {
  if (!href || /^(?:https?:|mailto:|tel:|#)/i.test(href)) return null;
  if (/^(?:javascript|data|vbscript):/i.test(href)) return null;
  return href.replace(/^(?:file:\/\/|sandbox:)/, '');
}
// Inline code naming a file, as agents usually write paths: one with a
// directory and an extension, absolute or relative to the session directory.
// Bare names (AGENTS.md) are left alone; they are often not in that directory.
export function codePath(text) {
  const path = withoutLine(String(text).trim());
  if (/[\s=]|^[a-z][\w+.-]*:\/\//i.test(path) || !/[\\/]/.test(path)) return null;
  return /[\\/][^\\/.][^\\/]*\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}$/.test(path) ? path : null;
}
export function citations(text) {
  return [...String(text).matchAll(/:codex-file-citation\{[^}]*path="([^"]+)"[^}]*\}/g)].map(
    (m) => m[1],
  );
}
export function createMarkdown(factory) {
  const md = factory({ html: false, linkify: true, breaks: true });
  installMath(md);
  const original =
    md.renderer.rules.link_open ||
    ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
  md.validateLink = (url) => !/^\s*(javascript|data|vbscript):/i.test(url);
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx],
      href = token.attrGet('href'),
      path = localPath(href);
    if (path) {
      token.attrSet('href', '#');
      token.attrSet('data-file', withoutLine(decodeSafe(path)));
      token.attrSet('class', 'file-link');
      token.attrSet('title', withoutLine(decodeSafe(path)));
    } else {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return original(tokens, idx, options, env, self);
  };
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx];
    const url = token.attrGet('src');
    const label = escapeHtml(token.content || url);
    const path = localPath(url);
    return path
      ? `<a class="file-link" href="#" data-file="${escapeHtml(withoutLine(decodeSafe(path)))}">${label}</a>`
      : `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  };
  const inlineCode = md.renderer.rules.code_inline;
  md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
    const code = inlineCode(tokens, idx, options, env, self),
      path = codePath(tokens[idx].content);
    // Inside a link the link decides; nested links are not valid HTML.
    const linked =
      tokens.slice(0, idx).filter((t) => t.type === 'link_open').length >
      tokens.slice(0, idx).filter((t) => t.type === 'link_close').length;
    return path && !linked
      ? `<a href="#" class="code-file" data-file="${escapeHtml(path)}" title="${escapeHtml(path)}">${code}</a>`
      : code;
  };
  // Code blocks get a copy button; the Markdown component handles its clicks.
  for (const type of ['fence', 'code_block']) {
    const render = md.renderer.rules[type];
    md.renderer.rules[type] = (tokens, idx, options, env, self) =>
      `<div class="code-block"><button type="button" class="copy-code" aria-label="${escapeHtml(t('copyCode'))}">${escapeHtml(t('copy'))}</button>` +
      render(tokens, idx, options, env, self) +
      '</div>';
  }
  // markdown-it's table alignment uses inline styles; use classes for strict CSP.
  for (const type of ['th_open', 'td_open'])
    md.renderer.rules[type] = (tokens, idx, options, env, self) => {
      const token = tokens[idx],
        style = token.attrGet('style');
      if (style) {
        token.attrs = token.attrs.filter(([key]) => key !== 'style');
        token.attrSet('class', 'align-' + style.replace('text-align:', ''));
      }
      return self.renderToken(tokens, idx, options);
    };
  return {
    render(text) {
      return md.render(
        String(text || '').replace(
          /:codex-file-citation\{[^}]*path="([^"]+)"[^}]*\}/g,
          (_m, path) => `[${path.replaceAll('\\', '/').split('/').at(-1)}](<${path}>)`,
        ),
      );
    },
    files(text) {
      const paths = citations(text);
      const tokens = md.parse(String(text || ''), {});
      for (const block of tokens)
        for (const t of block.children || [])
          if (t.type === 'link_open' || t.type === 'image') {
            const p = localPath(t.attrGet(t.type === 'image' ? 'src' : 'href'));
            if (p) paths.push(withoutLine(decodeSafe(p)));
          } else if (t.type === 'code_inline') {
            const p = codePath(t.content);
            if (p) paths.push(p);
          }
      return [...new Set(paths)];
    },
  };
}
const decodeSafe = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
