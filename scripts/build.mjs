import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
const { outputFiles: [artifact] } = await build({
  entryPoints: ['src/client.mjs'],
  write: false,
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'chrome130',
  external: ['react'],
  loader: { '.png': 'dataurl' },
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment'
});
await mkdir('lib', { recursive: true });
await writeFile('lib/client.js', `window.__ModuleLoader__.load({id:'dsh-ustc-campus',factory:require=>{const module={exports:{}};${artifact.text}\nreturn module.exports;}});\n`);
