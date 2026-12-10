import { defineConfig } from 'tsup';

import pkg from './package.json' with { type: 'json' };

export default defineConfig({
  define: { __LOOL_VERSION__: JSON.stringify(pkg.version) },
  entry: [
    'src/index.ts',
    'src/reader-bt.ts',
    'src/bin/lool-readout.ts',
    'src/bin/lool-trainer.ts',
    'src/bin/lool-station-clock.ts',
  ],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node26',
  splitting: false,
  outDir: 'dist',
  // outExtension: explicit .mjs/.cjs so package.json bin and
  // exports paths resolve to actual files on disk. Shebang handling for the bin entry
  // may extend this later, but the extension contract is locked here.
  outExtension({ format }) {
    return { js: format === 'esm' ? '.mjs' : '.cjs' };
  },
  // IN-001: the CJS bundle parses `import.meta.url`
  // (from the createRequire shim in SerialTransport.ts) but doesn't reach it at
  // runtime — the fix guards via `typeof import.meta`. esbuild warns
  // anyway. Silence only this specific warning so genuine future warnings stay
  // visible.
  esbuildOptions(options) {
    options.logOverride = {
      ...options.logOverride,
      'empty-import-meta': 'silent',
    };
  },
});
