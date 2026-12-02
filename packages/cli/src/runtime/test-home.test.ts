import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getBrainHome, resolveStateDir } from './storage.js';

// scripts/test-home.mjs isolates every test process. Without it, logging
// without a baseDir wrote fake orient failures into the real runtime.log.
// Each check runs before anything resolves state, so a failure writes nothing.
describe('test runs never reach the real home', () => {
  const realHome = path.resolve(os.userInfo().homedir);
  const realBrainHome = path.join(realHome, '.brainmcp');
  const outsideRealBrainHome = (target: string) => {
    const relative = path.relative(realBrainHome, path.resolve(target));
    return relative.startsWith('..') || path.isAbsolute(relative);
  };

  it('resolves the home and the BrainMCP home to a temporary directory', () => {
    assert.notEqual(path.resolve(os.homedir()), realHome);
    assert.ok(outsideRealBrainHome(getBrainHome()), getBrainHome());
    assert.ok(outsideRealBrainHome(resolveStateDir()), resolveStateDir());
  });

  it('stays isolated when a test clears BRAINMCP_HOME', (t) => {
    const saved = process.env.BRAINMCP_HOME;
    t.after(() => {
      if (saved === undefined) delete process.env.BRAINMCP_HOME;
      else process.env.BRAINMCP_HOME = saved;
    });
    delete process.env.BRAINMCP_HOME;
    assert.ok(outsideRealBrainHome(getBrainHome()), getBrainHome());
    assert.ok(outsideRealBrainHome(resolveStateDir()), resolveStateDir());
  });
});
