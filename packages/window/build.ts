import { build, type BuildOptions } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const src = join(here, 'src');
const dist = join(here, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

const common: BuildOptions = { bundle: true, logLevel: 'warning', sourcemap: 'linked' };

await Promise.all([
  build({ ...common, entryPoints: [join(src, 'main.ts')], outfile: join(dist, 'main.js'), platform: 'node', format: 'esm', target: 'node24', external: ['electron'] }),
  build({ ...common, entryPoints: [join(src, 'preload.ts')], outfile: join(dist, 'preload.cjs'), platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
  build({
    ...common,
    entryPoints: [join(src, 'renderer', 'main.tsx')],
    outfile: join(dist, 'renderer.js'),
    platform: 'browser',
    format: 'esm',
    target: 'chrome140',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
]);
for (const file of ['index.html', 'styles.css']) copyFileSync(join(src, 'renderer', file), join(dist, file));
copyFileSync(join(here, '..', '..', 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), join(dist, 'xterm.css'));
