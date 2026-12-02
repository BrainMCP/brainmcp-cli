import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import {
  GUIDANCE_VERSION,
  ANSWER_GROUNDING_GUIDANCE,
  ANSWER_GROUNDING_BRIEF_GUIDANCE,
  buildInstalledInstructionBlock,
  buildAgentSkillMarkdown,
} from '../../agent-config/src/index.ts';

// Pack through the real lifecycle, then run outside the monorepo with only Node
// built-ins. Every installed host file and runtime stays in disposable fixtures.
const packageRoot = resolve(import.meta.dirname, '..');
const fixture = await mkdtemp(join(tmpdir(), 'brainmcp-package-proof-'));
try {
  execFileSync('npm', ['pack', '--offline', '--json', '--cache', join(fixture, 'cache'), '--pack-destination', fixture], {
    cwd: packageRoot, stdio: 'pipe',
  });
  const tarballs = (await readdir(fixture)).filter((name) => name.endsWith('.tgz'));
  assert.equal(tarballs.length, 1);
  await mkdir(join(fixture, 'unpacked'));
  execFileSync('tar', ['-xzf', join(fixture, tarballs[0]), '-C', join(fixture, 'unpacked')]);
  // The package declares MIT, which requires the notice to travel with every copy.
  assert.match(await readFile(join(fixture, 'unpacked/package/LICENSE'), 'utf8'), /^MIT License\n/);
  await writeFile(join(fixture, 'expected.json'), JSON.stringify({
    guidanceVersion: GUIDANCE_VERSION,
    grounding: ANSWER_GROUNDING_GUIDANCE,
    groundingBrief: ANSWER_GROUNDING_BRIEF_GUIDANCE,
    block: buildInstalledInstructionBlock(),
    skill: buildAgentSkillMarkdown(),
  }));
  execFileSync(process.execPath, ['--input-type=module', '--eval', `await (${smoke.toString()})()`, fixture], {
    cwd: fixture, stdio: 'inherit',
  });
} finally {
  await rm(fixture, { recursive: true, force: true });
}

async function smoke() {
  const { default: assert } = await import('node:assert/strict');
  const fs = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const fixture = process.argv[1];
  const packed = join(fixture, 'unpacked/package');
  const load = (file) => import(pathToFileURL(join(packed, file)).href);
  const expected = JSON.parse(await fs.readFile(join(fixture, 'expected.json'), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(join(packed, 'package.json'), 'utf8'));
  const guidance = await load('dist/agent-config.js');
  const { initAll, remove } = await load('dist/commands/index.js');
  assert.equal(guidance.GUIDANCE_VERSION, expected.guidanceVersion);
  assert.equal(guidance.ANSWER_GROUNDING_GUIDANCE, expected.grounding);
  assert.equal(guidance.ANSWER_GROUNDING_BRIEF_GUIDANCE, expected.groundingBrief);
  assert.equal(guidance.buildInstalledInstructionBlock(), expected.block);
  assert.equal(guidance.buildAgentSkillMarkdown(), expected.skill);
  await assert.rejects(fs.access(join(packed, 'dist/types/agent-config-stub.js')));
  await assert.rejects(fs.access(join(packed, 'dist/types/api-client-stub.js')));

  async function files(dir) {
    const result = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) result.push(...await files(path));
      else result.push(path);
    }
    return result;
  }

  for (const scope of ['project', 'user']) {
    const root = join(fixture, scope, 'project');
    const home = join(fixture, scope, 'home');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const messages = [];
    const options = { root, home, env: {}, scope, yes: true, output: (message) => messages.push(message) };
    await initAll(options);
    // Backups of changed files live under the brain home (0.1.40), never beside the file.
    const backupsDir = join(home, '.brainmcp', 'backups');
    const installed = (await files(join(fixture, scope))).filter((path) => !path.startsWith(backupsDir));
    assert.deepEqual(installed.filter((path) => path.includes('.brainmcp.bak-')), [], `${scope}: legacy backup beside a file`);
    for (const path of await files(backupsDir).catch(() => [])) {
      assert.ok(path.endsWith('.bak') || path.endsWith('manifest.json'), path);
    }
    let blocks = 0;
    for (const path of installed) {
      if (path.endsWith('.md') || path.endsWith('.mdc')) {
        const text = await fs.readFile(path, 'utf8');
        if (text.includes('brainmcp:managed:start')) {
          assert.ok(text.includes(expected.block), path);
          assert.ok(text.includes(expected.groundingBrief), `${path}: answer grounding missing`);
          blocks++;
        }
      }
    }
    assert.ok(blocks >= 5, `${scope}: only ${blocks} managed blocks`);
    assert.ok(messages.join('\n').includes('infer the best authorized workspace'));
    const runtime = join(home, '.brainmcp/runtime', `v${manifest.version}`, 'brainmcp-hook-runtime.mjs');
    const runtimeText = await fs.readFile(runtime, 'utf8');
    assert.ok(runtimeText.includes('Several plausible candidates are not a reason to stop and ask'));
    assert.ok(runtimeText.includes(expected.groundingBrief), 'bundled hook grounding missing');
    // Hook commands name the version-independent shim, which runs this release's runtime.
    const shim = await fs.readFile(join(home, '.brainmcp/runtime', 'brainmcp-hook-runtime.mjs'), 'utf8');
    assert.ok(shim.includes(`import("./v${manifest.version}/brainmcp-hook-runtime.mjs")`), 'hook runtime shim does not run this release');
    const before = new Map(await Promise.all(installed.map(async (path) => [path, await fs.readFile(path, 'utf8')])));
    await initAll(options);
    for (const [path, content] of before) assert.equal(await fs.readFile(path, 'utf8'), content, path);
    // Release the shared .mcp.json owners first, before the clients whose AGENTS.md
    // must remain while a portable/generic Brain connection still exists.
    const removalOrder = ['claude-code', 'copilot', ...guidance.BRAINMCP_GLOBAL_CLIENTS.filter((client) => client !== 'claude-code' && client !== 'copilot')];
    for (const client of removalOrder) await remove({ ...options, client });
    for (const path of await files(join(fixture, scope))) {
      if (!path.endsWith('.md') && !path.endsWith('.mdc')) continue;
      assert.ok(!(await fs.readFile(path, 'utf8')).includes('brainmcp:managed:start'), path);
    }
  }
  console.log(`Packed ${manifest.name}@${manifest.version}: canonical guidance ${expected.guidanceVersion}, bundled Skill renderer, all six hosts in project/user scopes, hooks, repeat init, and removal passed.`);
}
