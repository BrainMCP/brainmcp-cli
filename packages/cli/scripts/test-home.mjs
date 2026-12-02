// Preloaded by the package `test` script into the test runner and every
// test-file process it spawns. Code that stores state or logs without an
// explicit baseDir resolves BRAINMCP_HOME, then ~/.brainmcp, so through 0.1.33
// every CLI test run appended fake orientation failures to the developer's
// real runtime.log (found 2026-10-12). Each process gets its own temporary
// HOME and BRAINMCP_HOME, which also covers ~/.codex and the other host
// configs init resolves through os.homedir(), and refuses to run if either
// still points at the real home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const realHome = path.resolve(os.userInfo().homedir);
const testHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-test-home-')));
process.on('exit', () => fs.rmSync(testHome, { recursive: true, force: true }));

process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.BRAINMCP_HOME = path.join(testHome, '.brainmcp');
delete process.env.BRAIN_HOME;
// Host plugin detection and Codex config resolve these before the home
// directory, so a developer's own setting would leak real host state in.
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const isWithin = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
if (path.resolve(os.homedir()) === realHome
  || isWithin(path.resolve(process.env.BRAINMCP_HOME), path.join(realHome, '.brainmcp'))) {
  throw new Error(`Refusing to run CLI tests: the test home ${testHome} does not isolate the real home ${realHome}.`);
}
