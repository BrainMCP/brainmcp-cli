import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

const packageRoot = path.resolve(import.meta.dirname, '..');
const distDir = path.resolve(packageRoot, 'dist');

// Workspace source packages are vendored into dist: `tsc` compiles against the
// emit-only stubs below (see `paths` in tsconfig.build.json), and this script
// rewrites the emitted bare specifiers to the bundled canonical modules.
const workspaceModules = [
  {
    specifier: '@brainmcp/types/rule-triggers',
    sourcePath: path.resolve(packageRoot, '../types/src/rule-triggers.ts'),
    stubPath: './types/rule-triggers-stub.js',
    outputName: 'rule-triggers.js',
    stubEmits: ['rule-triggers-stub.js', 'rule-triggers-stub.js.map', 'rule-triggers-stub.d.ts'],
  },
  {
    specifier: '@brainmcp/types/rule-delivery',
    sourcePath: path.resolve(packageRoot, '../types/src/rule-delivery.ts'),
    stubPath: './types/rule-delivery-stub.js',
    outputName: 'rule-delivery.js',
    stubEmits: ['rule-delivery-stub.js', 'rule-delivery-stub.js.map', 'rule-delivery-stub.d.ts'],
  },
  {
    specifier: '@brainmcp/agent-config',
    sourcePath: path.resolve(packageRoot, '../agent-config/src/index.ts'),
    stubPath: './types/agent-config-stub.js',
    outputName: 'agent-config.js',
    stubEmits: ['agent-config-stub.js', 'agent-config-stub.js.map', 'agent-config-stub.d.ts'],
  },
  {
    specifier: '@brainmcp/api-client',
    sourcePath: path.resolve(packageRoot, '../api-client/src/index.ts'),
    stubPath: './types/api-client-stub.js',
    outputName: 'api-client.js',
    stubEmits: ['api-client-stub.js', 'api-client-stub.js.map', 'api-client-stub.d.ts'],
  },
];

for (const module of workspaceModules) {
  const source = await readFile(module.sourcePath, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  await writeFile(path.resolve(distDir, module.outputName), output);
}

async function rewriteImports(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteImports(fullPath);
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;
    const contents = await readFile(fullPath, 'utf8');
    let rewritten = contents;
    for (const module of workspaceModules) {
      const relativeToModule = path
        .relative(path.dirname(fullPath), path.resolve(distDir, module.outputName))
        .replaceAll(path.sep, '/');
      const replacement = `'${relativeToModule.startsWith('.') ? relativeToModule : `./${relativeToModule}`}'`;
      for (const quoted of [
        `'${module.specifier}'`,
        `"${module.specifier}"`,
        `'${module.stubPath}'`,
        `"${module.stubPath}"`,
      ]) {
        rewritten = rewritten.replaceAll(quoted, replacement);
      }
    }
    if (rewritten !== contents) await writeFile(fullPath, rewritten);
  }
}

await rewriteImports(distDir);

// The TypeScript build maps workspace packages to these emit-only stubs. Runtime
// imports are rewritten to the bundled canonical modules above, so shipping the
// stubs is both unnecessary and misleading when inspecting the tarball.
await Promise.all(
  workspaceModules.flatMap((module) =>
    module.stubEmits.map((file) =>
      rm(path.resolve(distDir, 'types', file), { force: true }),
    ),
  ),
);
