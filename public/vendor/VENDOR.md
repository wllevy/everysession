# Vendored libraries

- `preact-htm.mjs`: htm 3.1.1 `preact/standalone.module.js`, bundled Preact and hooks. Source: https://unpkg.com/htm@3.1.1/preact/standalone.module.js . Apache-2.0 (htm), MIT (Preact).
- `markdown-it.min.js`: markdown-it 15.0.3 browser distribution. Source: https://unpkg.com/markdown-it@15.0.3/dist/browser/markdown-it.umd.min.js . MIT.
- `katex.min.mjs`: KaTeX 0.19.1, MIT. Source: https://registry.npmjs.org/katex/-/katex-0.19.1.tgz . Minified with `npx terser@5.47.1 package/dist/katex.mjs --module -c -m -o katex.min.mjs`. Only MathML output is used.
- Icon paths in `../js/icons.js`: selected Lucide icons (https://lucide.dev), ISC.

Libraries are checked into the repository and served locally. No CDN access or build is required at runtime. License texts are in `LICENSES.txt`.
