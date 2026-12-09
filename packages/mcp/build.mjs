// Bundle the MCP entry points into self-contained ESM files under dist/, so they
// run under plain `node` (and later `npx @pentos/mcp`): the workspace packages
// (@pentos/agent, @pentos/shared) export TypeScript sources and use
// extensionless imports, which Node cannot load directly.
import { build } from 'esbuild';
import { chmod, rm } from 'node:fs/promises';

await rm(new URL('./dist', import.meta.url), { recursive: true, force: true });
await build({
  entryPoints: { stdio: 'src/stdio.ts', 'serve-http': 'src/serve-http.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  // CommonJS dependencies bundled into ESM still call require() for Node builtins
  banner: { js: "import { createRequire as __pentosCreateRequire } from 'node:module'; const require = __pentosCreateRequire(import.meta.url);" },
});
await chmod(new URL('./dist/stdio.js', import.meta.url), 0o755);
await chmod(new URL('./dist/serve-http.js', import.meta.url), 0o755);
