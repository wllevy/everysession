import { realpathSync, statSync, readFileSync } from 'node:fs';
import { resolve, sep, extname } from 'node:path';
import { ASSET_BASE } from '../public/js/release.js';
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
};
export function serveStatic(root, pathname, req, res) {
  let path;
  try {
    if (pathname.startsWith('/assets/')) {
      if (!pathname.startsWith(ASSET_BASE + '/')) return false;
      pathname = pathname.slice(ASSET_BASE.length);
    }
    path = realpathSync(
      resolve(root, '.' + decodeURIComponent(pathname === '/' ? '/index.html' : pathname)),
    );
    if (!path.startsWith(realpathSync(root) + sep) || !types[extname(path)]) return false;
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    res.setHeader('Content-Type', types[extname(path)] + '; charset=utf-8');
    // Keep Cloudflare's zone-wide browser TTL from retaining old app modules.
    // Browser copies may still revalidate with Last-Modified; CDNs must bypass.
    res.setHeader('Cache-Control', 'private, no-cache, max-age=0, must-revalidate');
    res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
    res.setHeader('CDN-Cache-Control', 'no-store');
    const html = extname(path) === '.html';
    const modified = new Date(
      html
        ? Math.max(
            stat.mtimeMs,
            statSync(new URL('../public/js/release.js', import.meta.url)).mtimeMs,
          )
        : stat.mtimeMs,
    ).toUTCString();
    res.setHeader('Last-Modified', modified);
    if (req.headers['if-modified-since'] === modified) {
      res.writeHead(304);
      res.end();
    } else
      res.end(
        html
          ? readFileSync(path, 'utf8').replaceAll('__ASSET_BASE__', ASSET_BASE)
          : readFileSync(path),
      );
    return true;
  } catch {
    return false;
  }
}
