import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { brainmcpCommand } from './cli-command.js';

const NPX = 'npx --yes @brainmcp/brainmcp@latest';

describe('brainmcpCommand', () => {
  it('names npx where the run leaves no brainmcp on PATH', () => {
    for (const entry of [
      '/Users/me/.npm/_npx/0a1b/node_modules/.bin/brainmcp',
      'C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\0a1b\\node_modules\\@brainmcp\\brainmcp\\dist\\index.js',
      '/Users/me/Library/Caches/pnpm/dlx/0a1b/17c/node_modules/@brainmcp/brainmcp/dist/index.js',
      '/private/tmp/bunx-501-@brainmcp/brainmcp@latest/node_modules/.bin/brainmcp',
      '/Users/me/.claude/plugins/cache/brainmcp/brainmcp/0.1.51/cli/dist/runtime/index.js',
      '/Users/me/.brainmcp/runtime/brainmcp-hook-runtime.mjs',
      '/Users/me/.brainmcp/runtime/v0.1.51/brainmcp-hook-runtime.mjs',
      // A committed project hook runs `node -e ... brainmcp-hook <host> <event>`.
      'brainmcp-hook',
    ]) {
      assert.equal(brainmcpCommand('login', entry), `${NPX} login`, entry);
    }
  });

  it('names brainmcp after a global install', () => {
    for (const entry of [
      '/usr/local/bin/brainmcp',
      'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@brainmcp\\brainmcp\\dist\\index.js',
      undefined,
    ]) {
      assert.equal(brainmcpCommand('capture enable --workspace <uuid>', entry), 'brainmcp capture enable --workspace <uuid>', String(entry));
    }
  });
});
