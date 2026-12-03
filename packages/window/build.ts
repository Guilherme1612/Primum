import { build as bundle, type BuildOptions } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const src = join(here, 'src');
const dist = join(here, 'dist');

// A release bundle has no test knob and no stand-in Agent: esbuild folds away each place
// that reads PRIMUM_RELEASE (see the server's test-knobs.ts).
export const release: BuildOptions = { define: { 'globalThis.PRIMUM_RELEASE': 'true' }, minifySyntax: true };

// `node build.ts` builds the window for development and the tests.
export async function build(forRelease = false): Promise<void> {
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist);

  const common: BuildOptions = { bundle: true, logLevel: 'warning', sourcemap: 'linked' };

  await Promise.all([
    bundle({ ...common, ...(forRelease ? release : {}), entryPoints: [join(src, 'main.ts')], outfile: join(dist, 'main.js'), platform: 'node', format: 'esm', target: 'node24', external: ['electron'] }),
    bundle({ ...common, entryPoints: [join(src, 'preload.ts')], outfile: join(dist, 'preload.cjs'), platform: 'node', format: 'cjs', target: 'node24', external: ['electron'] }),
    bundle({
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
}

if (import.meta.main) await build();
