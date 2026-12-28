import { execFileSync } from 'node:child_process';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const packageRoot = path.resolve(import.meta.dirname, '..');
const entryPath = path.resolve(packageRoot, 'src/runtime/index.ts');
const agentConfigPath = path.resolve(packageRoot, '../agent-config/src/index.ts');
// An explicit output path lets packed-runtime.test.ts bundle into its own temp
// dir instead of rewriting dist/runtime while other test files read it.
const outputPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(packageRoot, 'dist/runtime/brainmcp-hook-runtime.mjs');
const outputDir = path.dirname(outputPath);

await mkdir(outputDir, { recursive: true });

const result = await build({
  entryPoints: [entryPath],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  outfile: outputPath,
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'none',
  sourcemap: false,
  metafile: true,
  plugins: [
    {
      name: 'brainmcp-agent-config',
      setup(bundle) {
        // Runtime guidance must use the canonical implementation. The TypeScript
        // emit-only stub has empty function bodies and is never a runtime dependency.
        bundle.onResolve({ filter: /^@brainmcp\/agent-config$/ }, () => ({ path: agentConfigPath }));
      },
    },
  ],
});

const bundledInputs = Object.keys(result.metafile.inputs).map((input) => input.replaceAll('\\', '/'));
for (const required of [
  'src/runtime/background-flush.ts',
  'src/runtime/capture.ts',
  'src/runtime/orient.ts',
  'src/runtime/flush.ts',
  'src/runtime/hook-dispatcher.ts',
  'src/runtime/storage.ts',
]) {
  if (!bundledInputs.some((input) => input.endsWith(required))) {
    throw new Error(`hook runtime bundle missing ${required}`);
  }
}

// A successful bundle is not enough evidence that the emitted Node entry can
// be parsed. Keep this check in the build path so npm pack cannot contain a
// syntactically invalid runtime.
execFileSync(process.execPath, ['--check', outputPath], { stdio: 'pipe' });
await chmod(outputPath, 0o755);

console.log(
  `Successfully generated standalone runtime bundle: ${outputPath} (${bundledInputs.length} modules)`
);
