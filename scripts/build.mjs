import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';

const files = [
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/styles.css', 'styles.css', 'text/css'],
];
const assets = Object.fromEntries(files.map(([url, name, mime]) => [url, {
  content: readFileSync(new URL('../public/' + name, import.meta.url), 'utf8'),
  type: mime + '; charset=utf-8',
}]));
await build({
  entryPoints: ['worker/index.mjs'], outfile: 'dist/server/index.js', platform: 'browser',
  bundle: true, format: 'esm', legalComments: 'inline',
  plugins: [{ name: 'embedded-assets', setup(builder) {
    builder.onResolve({ filter: /^site:assets$/ }, () => ({ path: 'assets', namespace: 'embedded-assets' }));
    builder.onLoad({ filter: /.*/, namespace: 'embedded-assets' }, () => ({
      contents: 'export const assets = ' + JSON.stringify(assets), loader: 'js',
    }));
  } }],
});
mkdirSync('dist/.openai', { recursive: true });
copyFileSync('.openai/hosting.json', 'dist/.openai/hosting.json');
