import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GUIDANCE_VERSION } from '@brainmcp/agent-config';
import {
  MARKER_END,
  MARKER_START,
  TOML_MARKER_END,
  TOML_MARKER_START,
} from './config.js';
import {
  parseJsonc,
  removeJsoncPath,
  removeJsonServer,
  removeMarkdownBlock,
  removeTomlBlock,
  splitTomlSections,
  tomlStructureProblem,
  upsertJsoncPath,
  upsertJsonServer,
  upsertMarkdownBlock,
  upsertTomlBlock,
} from './managed.js';

describe('managed guidance markers', () => {
  it('derives current markers from canonical guidance and upgrades prior versions in place', () => {
    assert.match(MARKER_START, new RegExp(`version=${GUIDANCE_VERSION.replaceAll('.', '\\.')}`));
    assert.match(TOML_MARKER_START, new RegExp(`version=${GUIDANCE_VERSION.replaceAll('.', '\\.')}`));

    const oldMarkdown = [
      'Keep this sentence.',
      '',
      '<!-- brainmcp:managed:start version=2026.07.10 -->',
      'old guidance',
      MARKER_END,
      '',
    ].join('\n');
    const nextMarkdownBlock = `${MARKER_START}\nnew guidance\n${MARKER_END}\n`;
    const updatedMarkdown = upsertMarkdownBlock(oldMarkdown, nextMarkdownBlock);
    assert.equal((updatedMarkdown.match(/brainmcp:managed:start/g) ?? []).length, 1);
    assert.match(updatedMarkdown, new RegExp(escapeForRegex(MARKER_START)));
    assert.doesNotMatch(updatedMarkdown, /version=2026\.07\.10/);
    assert.match(updatedMarkdown, /Keep this sentence\./);
    assert.equal(removeMarkdownBlock(updatedMarkdown), 'Keep this sentence.\n');

    const oldToml = [
      'model = "gpt-5"',
      '',
      '# brainmcp:managed:start version=2026.07.10',
      '[mcp_servers.brain]',
      'url = "https://mcp.brainmcp.ai/mcp"',
      TOML_MARKER_END,
      '',
    ].join('\n');
    const updatedToml = upsertTomlBlock(oldToml, 'codex');
    assert.equal((updatedToml.match(/brainmcp:managed:start/g) ?? []).length, 1);
    assert.match(updatedToml, new RegExp(escapeForRegex(TOML_MARKER_START)));
    assert.doesNotMatch(updatedToml, /version=2026\.07\.10/);
    assert.match(updatedToml, /\[mcp_servers\.brain\.oauth\]\nclient_id = "codex"/);
    assert.equal(removeTomlBlock(updatedToml), 'model = "gpt-5"\n');
  });

  it('removes the managed Codex block from a CRLF config without leaving a bare carriage return', () => {
    const block = upsertTomlBlock(undefined, 'codex').replace(/\n/g, '\r\n');
    const crlf = `model = "gpt-5"\r\n\r\n${block}\r\n[profiles.x]\r\nmodel = "o3"\r\n`;
    const removed = removeTomlBlock(crlf);
    assert.equal(removed, 'model = "gpt-5"\r\n\r\n[profiles.x]\r\nmodel = "o3"\r\n');
    assert.doesNotMatch(removed ?? '', /\r(?!\n)/);
    assert.equal(removeTomlBlock(`model = "gpt-5"\r\n\r\n${block}`), 'model = "gpt-5"\r\n');
  });

  it('repairs a malformed version marker but rejects ambiguous duplicates', () => {
    const malformed = `<!-- brainmcp:managed:start version=bad value -->\ntext\n${MARKER_END}`;
    const repaired = upsertMarkdownBlock(malformed, `${MARKER_START}\nnew\n${MARKER_END}\n`);
    assert.equal(repaired, `${MARKER_START}\nnew\n${MARKER_END}\n`);
    const duplicated = `${MARKER_START}\none\n${MARKER_END}\n${MARKER_START}\ntwo\n${MARKER_END}`;
    assert.throws(
      () => removeMarkdownBlock(duplicated),
      /conflicting manual BrainMCP markers/,
    );
  });

  it('repairs an unmarked Codex brain table while preserving unrelated TOML', () => {
    const existing = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.brain]',
      'command = "corrupted"',
      '',
      '[mcp_servers.brain.headers]',
      'Authorization = "remove-me"',
      '',
      '[mcp_servers.other]',
      'command = "keep"',
      '',
    ].join('\n');

    const repaired = upsertTomlBlock(existing, 'codex');

    assert.match(repaired, /model = "gpt-5"/);
    assert.match(repaired, /\[mcp_servers\.other\]\ncommand = "keep"/);
    assert.match(repaired, /brainmcp:managed:start/);
    assert.match(repaired, /\[mcp_servers\.brain\][\s\S]*https:\/\/mcp\.brainmcp\.ai\/mcp/);
    assert.match(repaired, /oauth_resource = "https:\/\/mcp\.brainmcp\.ai\/mcp"/);
    assert.match(repaired, /\[mcp_servers\.brain\.oauth\]\nclient_id = "codex"/);
    assert.doesNotMatch(repaired, /command = "corrupted"/);
    assert.doesNotMatch(repaired, /remove-me/);
    assert.equal(upsertTomlBlock(repaired, 'codex'), repaired);
  });

  it('replaces the Codex brain table however its header is spelled, and leaves lookalikes', () => {
    for (const [server, oauth] of [
      ['[mcp_servers."brain"]', '[mcp_servers."brain".oauth]'],
      ["[mcp_servers.'brain']", "[mcp_servers.'brain'.'oauth']"],
      ['[ mcp_servers . brain ]', '[ mcp_servers . brain . oauth ]'],
      ['["mcp_servers".brain]', '["mcp_servers"."brain".oauth]'],
    ]) {
      const repaired = upsertTomlBlock([
        '[mcp_servers."brain.other"]', 'command = "keep-a"', '',
        '[mcp_servers.brainstorm]', 'command = "keep-b"', '',
        server!, 'url = "stale"', '',
        oauth!, 'client_id = "stale"', '',
      ].join('\n'), 'codex');
      assert.deepEqual(splitTomlSections(repaired).map(({ name }) => name), [
        'mcp_servers."brain.other"', 'mcp_servers.brainstorm', 'mcp_servers.brain', 'mcp_servers.brain.oauth',
      ], server);
      assert.doesNotMatch(repaired, /stale/, server);
      assert.match(repaired, /keep-a[\s\S]*keep-b/, server);
      assert.equal(upsertTomlBlock(repaired, 'codex'), repaired, server);
    }
  });

  it('refuses to write a second brain table beside the managed block', () => {
    const managed = upsertTomlBlock(undefined, 'codex');
    assert.throws(() => upsertTomlBlock(`${managed}\n[mcp_servers."brain"]\nurl = "copy"\n`, 'codex'), /duplicate \[mcp_servers\.brain\]/);
  });

  it('leaves a repeated array of tables beside the managed block, which is valid TOML', () => {
    const managed = upsertTomlBlock(undefined, 'codex');
    const withArray = `${managed}\n[[mcp_servers.brain.tools]]\nname = "a"\n\n[[mcp_servers.brain.tools]]\nname = "b"\n`;
    assert.equal(upsertTomlBlock(withArray, 'codex'), withArray);
  });

  it('keeps a header it cannot read as a key exactly as written', () => {
    assert.deepEqual(splitTomlSections('[a..b]\nx = 1\n[c.]\ny = 2\n').map(({ name }) => name), ['a..b', 'c.']);
  });

  it('keeps the leading comments of the table after an unmarked Codex brain table', () => {
    const existing = [
      '[mcp_servers.brain]',
      'command = "corrupted"',
      '',
      '# Belongs to brain.headers, which is replaced too.',
      '[mcp_servers.brain.headers]',
      'Authorization = "remove-me"',
      '',
      '# Team server: keep this comment.',
      '[mcp_servers.other]',
      'command = "keep"',
      '',
    ].join('\n');
    const repaired = upsertTomlBlock(existing, 'codex');
    assert.match(repaired, /^# Team server: keep this comment\.\n\[mcp_servers\.other\]\ncommand = "keep"\n\n# brainmcp:managed:start/);
    assert.doesNotMatch(repaired, /corrupted|remove-me|Belongs to brain\.headers/);
    assert.equal(upsertTomlBlock(repaired, 'codex'), repaired);
  });

  it('splits TOML at [table] and [[array]] headers, never at a commented header', () => {
    const text = [
      'model = "gpt-5"',
      '[mcp_servers.brain] # trailing comment',
      'url = "a"',
      '# [mcp_servers.commented]',
      '  [[profiles.x]]',
      'url = "b"',
      '[mcp_servers.brain.oauth]',
      'client_id = "codex"',
    ].join('\n');
    const sections = splitTomlSections(text);
    assert.deepEqual(sections.map(({ name, isArray }) => ({ name, isArray })), [
      { name: 'mcp_servers.brain', isArray: false },
      { name: 'profiles.x', isArray: true },
      { name: 'mcp_servers.brain.oauth', isArray: false },
    ]);
    assert.equal(sections[0]!.body, '\nurl = "a"\n# [mcp_servers.commented]\n');
    assert.equal(sections[1]!.body, '\nurl = "b"\n');
    assert.equal(text.slice(sections[2]!.start, sections[2]!.end), '[mcp_servers.brain.oauth]\nclient_id = "codex"');
  });

  it('replaces Brain tables up to a following [[array]] table and keeps that table', () => {
    const existing = [
      '[mcp_servers.brain]',
      'command = "corrupted"',
      '',
      '[[profiles.x]]',
      'url = "keep"',
      '',
    ].join('\n');
    const repaired = upsertTomlBlock(existing, 'codex');
    assert.match(repaired, /^\[\[profiles\.x\]\]\nurl = "keep"$/m);
    assert.doesNotMatch(repaired, /corrupted/);
    assert.equal(upsertTomlBlock(repaired, 'codex'), repaired);
  });
});

describe('TOML scanning outside BrainMCP markers', () => {
  it('keeps a Codex project table whose quoted path holds a bracket', () => {
    const existing = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.brain]',
      'command = "corrupted"',
      '',
      '[projects."/Users/dev/work[2]"]',
      'trust_level = "trusted"',
      '',
      "[projects.'/Users/dev/a]b']",
      'trust_level = "untrusted"',
      '',
    ].join('\n');
    const repaired = upsertTomlBlock(existing, 'codex');
    assert.match(repaired, /\[projects\."\/Users\/dev\/work\[2\]"\]\ntrust_level = "trusted"/);
    assert.match(repaired, /\[projects\.'\/Users\/dev\/a\]b'\]\ntrust_level = "untrusted"/);
    assert.doesNotMatch(repaired, /corrupted/);
    assert.deepEqual(splitTomlSections(repaired).map(({ name }) => name), [
      'projects."/Users/dev/work[2]"', 'projects."/Users/dev/a]b"', 'mcp_servers.brain', 'mcp_servers.brain.oauth',
    ]);
    assert.equal(upsertTomlBlock(repaired, 'codex'), repaired);
  });

  it('never reads a header inside a multi-line string or a multi-line array', () => {
    const instructions = [
      'developer_instructions = """',
      'Configure it like this:',
      '[mcp_servers.brain]',
      'url = "example"',
      '"""',
      "notes = '''",
      '[mcp_servers.other]',
      "'''",
      'matrix = [',
      '  [1]',
      ']',
    ].join('\n');
    assert.deepEqual(splitTomlSections(instructions), []);

    const existing = `${instructions}\n\n[mcp_servers.brain]\ncommand = "corrupted"\n`;
    const repaired = upsertTomlBlock(existing, 'codex');
    assert.ok(repaired.startsWith(`${instructions}\n\n# brainmcp:managed:start`), repaired);
    assert.doesNotMatch(repaired, /corrupted/);
    assert.equal(upsertTomlBlock(repaired, 'codex'), repaired);
  });

  it('reads quoted keys, escapes and trailing comments in a header', () => {
    const sections = splitTomlSections('[a."b\\"]c"] # see [d]\nx = 1\n[[e."f]g"]]\ny = 2\n');
    assert.deepEqual(sections.map(({ name, isArray }) => ({ name, isArray })), [
      { name: 'a."b\\"]c"', isArray: false },
      { name: 'e."f]g"', isArray: true },
    ]);
    assert.equal(sections[0]!.body, '\nx = 1\n');
  });

  it('refuses to write a config that would not parse, and passes one that does', () => {
    assert.equal(tomlStructureProblem('a = "x # not a comment"\nb = \'it\'\nc = [1, [2]]\nd = { e = "}" }\n# ]\n'), null);
    assert.equal(tomlStructureProblem('a = """\nnever closed\n'), 'a string that never closes');
    assert.equal(tomlStructureProblem('a = "line\nb = 1\n'), 'a string that never closes');
    assert.equal(tomlStructureProblem('a = [1, 2\n'), 'an array or inline table that never closes');
    assert.equal(tomlStructureProblem('a = 1]\n'), 'a closing bracket without an opening one');
    assert.throws(() => upsertTomlBlock('instructions = """\nnever closed\n', 'codex'), /would not parse as TOML \(a string that never closes\)/);
  });

  it('keeps blank lines inside a multi-line string, and still closes the gap a removed table leaves', () => {
    const instructions = 'developer_instructions = """\nfirst\n\n\n\nafter three blank lines\n"""\n';
    const repaired = upsertTomlBlock(`${instructions}\n\n[mcp_servers.brain]\ncommand = "x"\n\n\n\n[profiles.a]\nmodel = "o3"\n`, 'codex');
    assert.ok(repaired.startsWith(`${instructions}\n[profiles.a]\nmodel = "o3"\n\n# brainmcp:managed:start`), repaired);

    const managed = upsertTomlBlock(undefined, 'codex');
    assert.equal(removeTomlBlock(`${instructions}\n\n${managed}\n\n[profiles.a]\nx = 1\n`), `${instructions}\n[profiles.a]\nx = 1\n`);
  });

  it('reads the first header of a file that starts with a byte order mark', () => {
    assert.deepEqual(splitTomlSections('\uFEFF[mcp_servers.brain]\nurl = "x"\n[b]\n').map(({ name }) => name), ['mcp_servers.brain', 'b']);
    const repaired = upsertTomlBlock('\uFEFFmodel = "o3"\n\n[mcp_servers.brain]\ncommand = "corrupted"\n', 'codex');
    assert.ok(repaired.startsWith('\uFEFFmodel = "o3"\n\n# brainmcp:managed:start'), repaired);
    assert.doesNotMatch(repaired, /corrupted/);
  });

  it('refuses to add the brain table beside a dotted-key or inline definition of brain', () => {
    for (const existing of [
      'mcp_servers.brain.url = "x"\n',
      '"mcp_servers"."brain".url = "x"\n',
      '[mcp_servers]\nbrain = { url = "x" }\n',
      '[mcp_servers]\nbrain.url = "x"\n',
    ]) {
      assert.throws(() => upsertTomlBlock(existing, 'codex'), /already defines brain with a dotted key or an inline table/, existing);
    }
    assert.match(upsertTomlBlock('[mcp_servers]\nbrainstorm = { url = "x" }\n', 'codex'), /brainstorm = \{ url = "x" \}/);
  });

  it('refuses to drop another table someone put inside the markers', () => {
    const managed = upsertTomlBlock(undefined, 'codex');
    const withForeign = managed.replace(TOML_MARKER_END, `[profiles.mine]\nmodel = "o3"\n${TOML_MARKER_END}`);
    assert.throws(() => upsertTomlBlock(withForeign, 'codex'), /would change tables other than \[mcp_servers\.brain\]/);
  });
});

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('managed JSON/JSONC updates', () => {
  it('reports an unparseable agent config without quoting it (it can hold MCP bearer tokens)', () => {
    const fakeToken = 'brain_fake_secret_token_value_123';
    assert.throws(
      () => parseJsonc(`{ "mcpServers": { "other": { "headers": { "Authorization": Bearer ${fakeToken} } } } }`),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'Invalid JSON/JSONC configuration: the file is not valid JSON/JSONC');
        return true;
      }
    );
    assert.throws(() => parseJsonc('[]'), /the root value must be an object/);
  });

  it('adds a missing server map without reformatting unrelated client state', () => {
    const existing = [
      '{',
      '  // Keep this application state and its formatting.',
      '  "projects": {',
      '    "/tmp/example": { "trusted": true }',
      '  }',
      '}',
      '',
    ].join('\n');

    const updated = upsertJsonServer(existing, 'claude-code');

    assert.match(updated, /\/\/ Keep this application state and its formatting\./);
    assert.match(updated, /"\/tmp\/example": \{ "trusted": true \}/);
    assert.match(updated, /"mcpServers": \{/);
    assert.equal(upsertJsonServer(updated, 'claude-code'), updated);
  });

  it('rewrites a stale or corrupted brain entry to the selected client default', () => {
    const existing = [
      '{',
      '  "mcpServers": {',
      '    // Preserve this sibling exactly.',
      '    "other": { "command": "keep" },',
      '    "brain": ["corrupted"]',
      '  }',
      '}',
      '',
    ].join('\n');

    const repaired = upsertJsonServer(existing, 'cursor');
    const brain = (parseJsonc(repaired).mcpServers as Record<string, unknown>).brain;

    assert.deepEqual(brain, {
      url: 'https://mcp.brainmcp.ai/mcp',
      auth: { CLIENT_ID: 'cursor' },
    });
    assert.match(repaired, /\/\/ Preserve this sibling exactly\./);
    assert.match(repaired, /"other": \{ "command": "keep" \}/);
    assert.equal(upsertJsonServer(repaired, 'cursor'), repaired);
  });

  it('replaces another client\'s old canonical shape instead of accepting it', () => {
    const claude = upsertJsonServer(undefined, 'claude-code');
    const cursor = upsertJsonServer(claude, 'cursor');
    const brain = (parseJsonc(cursor).mcpServers as Record<string, unknown>).brain;

    assert.deepEqual(brain, {
      url: 'https://mcp.brainmcp.ai/mcp',
      auth: { CLIENT_ID: 'cursor' },
    });
  });

  it('removes only the brain entry while preserving unrelated top-level JSONC text', () => {
    const existing = [
      '{',
      '  // Keep this comment.',
      '  "theme": "dark",',
      '  "mcpServers": {',
      '    "other": { "command": "other" },',
      '    "brain": { "type": "http", "url": "https://mcp.brainmcp.ai/mcp" }',
      '  }',
      '}',
      '',
    ].join('\n');

    const updated = removeJsonServer(existing);

    assert.match(updated ?? '', /\/\/ Keep this comment\./);
    assert.match(updated ?? '', /"theme": "dark"/);
    assert.match(updated ?? '', /"other"/);
    assert.doesNotMatch(updated ?? '', /"brain"/);
  });

  it('preserves sibling server formatting, comments, and comment-like string contents on removal', () => {
    const existing = [
      '{',
      '  "mcpServers": {',
      '    // Keep this server comment and compact formatting.',
      '    "other": { "command": "other", "note": "keep // literal" },',
      '    "brain": { "type": "http", "url": "https://mcp.brainmcp.ai/mcp" }',
      '  },',
      '  "note": "keep /* literal */ and ,}"',
      '}',
      '',
    ].join('\n');

    const updated = removeJsonServer(existing);

    assert.equal(updated, [
      '{',
      '  "mcpServers": {',
      '    // Keep this server comment and compact formatting.',
      '    "other": { "command": "other", "note": "keep // literal" }',
      '  },',
      '  "note": "keep /* literal */ and ,}"',
      '}',
      '',
    ].join('\n'));
    assert.equal(parseJsonc(updated ?? '').note, 'keep /* literal */ and ,}');
  });

  it('ignores property-shaped text inside JSONC comments when locating the server map', () => {
    const existing = [
      '{',
      '  // "mcpServers": { "fake": true }',
      '  "mcpServers": {}',
      '}',
      '',
    ].join('\n');

    const updated = upsertJsonServer(existing, 'claude-code');
    const parsed = parseJsonc(updated);

    assert.match(updated, /\/\/ "mcpServers": \{ "fake": true \}/);
    assert.equal((parsed.mcpServers as Record<string, unknown>).brain !== undefined, true);
  });

  it('parses comment markers and trailing-comma patterns inside JSON strings literally', () => {
    const existing = [
      '{',
      '  "note": "https://example.test/a // keep /* this */ and ,}",',
      '}',
      '',
    ].join('\n');

    const updated = upsertJsonServer(existing, 'claude-code');

    assert.equal(
      parseJsonc(updated).note,
      'https://example.test/a // keep /* this */ and ,}'
    );
  });

  it('refuses to remove a custom manual entry that happens to use the BrainMCP endpoint', () => {
    const existing = JSON.stringify({
      mcpServers: {
        brain: {
          type: 'http',
          url: 'https://mcp.brainmcp.ai/mcp',
          headers: { 'x-custom': 'manual' },
        },
      },
    });

    assert.throws(() => removeJsonServer(existing), /manually-managed/);
  });

  it('refuses ambiguous duplicate server-map properties', () => {
    const existing = [
      '{',
      '  "mcpServers": {},',
      '  "mcpServers": {}',
      '}',
    ].join('\n');

    assert.throws(
      () => upsertJsonServer(existing, 'claude-code'),
      /Duplicate mcpServers properties/
    );
  });

  it('supports a BOM and trailing commas without losing unrelated state', () => {
    const existing = '\uFEFF' + [
      '{',
      '  "note": "keep",',
      '  "mcpServers": {',
      '    "brain": { "type": "http", "url": "https://mcp.brainmcp.ai/mcp" },',
      '  },',
      '}',
      '',
    ].join('\n');

    assert.equal(upsertJsonServer(existing, 'claude-code'), existing);
    const updated = removeJsonServer(existing);
    assert.equal(parseJsonc(updated ?? '').note, 'keep');
    assert.doesNotMatch(updated ?? '', /"brain"/);
  });

  it('treats a blank file as holding nothing to remove', () => {
    for (const blank of ['', '   ', '\n\n', '\t\r\n']) {
      assert.equal(removeJsonServer(blank), blank);
      assert.equal(removeJsonServer(blank, 'servers'), blank);
      assert.equal(removeJsoncPath(blank, ['hooks', 'SessionStart']), blank);
      assert.equal(removeJsoncPath(blank, ['hooks']), blank);
    }
    assert.equal(removeJsoncPath(undefined, ['hooks']), undefined);
  });

  it('removes a property together with its line instead of leaving a blank one', () => {
    const existing = [
      '{',
      '  "first": [',
      '    1',
      '  ],',
      '  // Keep this comment about second.',
      '  "second": { "keep": true },',
      '  "third": 3',
      '}',
      '',
    ].join('\n');
    assert.equal(removeJsoncPath(existing, ['first']), [
      '{',
      '  // Keep this comment about second.',
      '  "second": { "keep": true },',
      '  "third": 3',
      '}',
      '',
    ].join('\n'));
    assert.equal(removeJsoncPath(existing, ['third']), [
      '{',
      '  "first": [',
      '    1',
      '  ],',
      '  // Keep this comment about second.',
      '  "second": { "keep": true }',
      '}',
      '',
    ].join('\n'));
    // CRLF files lose the whole line, terminator included.
    assert.equal(removeJsoncPath('{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n', ['a']), '{\r\n  "b": 2\r\n}\r\n');
    // A property that shares its line keeps the in-line cut.
    assert.deepEqual(parseJsonc(removeJsoncPath('{ "a": 1, "b": 2 }', ['a'])), { b: 2 });
    // Removing the last remaining property leaves no indented blank line.
    const only = '{\n  "hooks": {\n    "SessionStart": []\n  }\n}\n';
    assert.equal(removeJsoncPath(only, ['hooks', 'SessionStart']), '{\n  "hooks": {\n  }\n}\n');
    assert.deepEqual(parseJsonc(removeJsoncPath(only, ['hooks', 'SessionStart'])), { hooks: {} });
  });

  it('round-trips an inserted property back to the original bytes', () => {
    const original = `${JSON.stringify({ model: 'opus', hooks: { Notification: [{ command: 'echo user' }] }, theme: 'dark' }, null, 2)}\n`;
    let updated = upsertJsoncPath(original, ['hooks', 'SessionStart'], [{ command: 'brain' }]);
    updated = upsertJsoncPath(updated, ['hooks', 'PreCompact'], [{ command: 'brain' }]);
    // Removed in insertion order, so the first removal is not the last property.
    assert.equal(removeJsoncPath(removeJsoncPath(updated, ['hooks', 'SessionStart']), ['hooks', 'PreCompact']), original);
  });

  it('inserts after a trailing comment without moving the comma into it', () => {
    // The comma used to land at the end of the text, inside the `// comment`.
    const servers = '{\n  "mcpServers": {\n    "other": { "url": "x" } // note\n  }\n}\n';
    const withServer = upsertJsonServer(servers, 'cursor');
    assert.match(withServer, /"other": \{ "url": "x" \}, \/\/ note\n {4}"brain": \{/);
    assert.deepEqual(Object.keys(parseJsonc(withServer).mcpServers as object), ['other', 'brain']);
    assert.equal(removeJsonServer(withServer), servers);

    const rootMap = upsertJsonServer('{\n  "theme": "dark" /* keep */\n}\n', 'claude-code');
    assert.match(rootMap, /"theme": "dark", \/\* keep \*\/\n {2}"mcpServers": \{/);
    assert.equal(parseJsonc(rootMap).theme, 'dark');

    // A new parent object used to be inserted where it could not be found again (TypeError).
    const hooks = '{\n  "model": "opus" // note\n}\n';
    const withHook = upsertJsoncPath(hooks, ['hooks', 'SessionStart'], [{ command: 'brain' }]);
    assert.deepEqual(parseJsonc(withHook), { model: 'opus', hooks: { SessionStart: [{ command: 'brain' }] } });
    assert.match(withHook, /"model": "opus", \/\/ note\n/);
    assert.equal(removeJsoncPath(withHook, ['hooks']), hooks);

    // An object that holds only a comment needs no separating comma.
    const commentOnly = upsertJsoncPath('{\n  "hooks": {\n    // none yet\n  }\n}\n', ['hooks', 'Stop'], []);
    assert.deepEqual(parseJsonc(commentOnly), { hooks: { Stop: [] } });
    assert.match(commentOnly, /\/\/ none yet\n {4}"Stop": \[\]/);
  });

  it('keeps the previous entry\'s trailing comment when removing the last property', () => {
    const existing = '{\n  "a": 1, // keep me\n  "b": 2\n}\n';
    assert.equal(removeJsoncPath(existing, ['b']), '{\n  "a": 1 // keep me\n}\n');
    const sameLine = '{\n  "a": 1, /* keep */ "b": 2 }\n';
    assert.equal(removeJsoncPath(sameLine, ['b']), '{\n  "a": 1 /* keep */  }\n');
    assert.deepEqual(parseJsonc(removeJsoncPath(sameLine, ['b'])), { a: 1 });
  });

  it('deletes a generated config that contains only the brain server', () => {
    const generated = upsertJsonServer(undefined, 'generic');
    assert.equal(removeJsonServer(generated), undefined);
  });

  it('removes a legacy Antigravity serverUrl-only brain entry', () => {
    const existing = JSON.stringify(
      {
        mcpServers: {
          other: { command: 'keep' },
          brain: { serverUrl: 'https://mcp.brainmcp.ai/mcp' },
        },
      },
      null,
      2
    );

    const updated = removeJsonServer(existing);
    const servers = parseJsonc(updated ?? '').mcpServers as Record<string, unknown>;
    assert.deepEqual(servers.other, { command: 'keep' });
    assert.equal(servers.brain, undefined);
  });

  it('preserves CRLF files cleanly without leaving bare CR or expanding $ replacement tokens', () => {
    const crlfDoc = '# Project\r\n\r\n<!-- brainmcp:managed:start version=1 -->\r\nold\r\n<!-- brainmcp:managed:end -->\r\n\r\nTail\r\n';
    const removed = removeMarkdownBlock(crlfDoc);
    assert.ok(removed !== undefined);
    assert.equal(/\r(?!\n)/.test(removed), false, 'no bare CR left behind');
    assert.doesNotMatch(removed, /brainmcp:managed/);
    assert.match(removed, /# Project/);
    assert.match(removed, /Tail/);

    const updated = upsertMarkdownBlock(crlfDoc, 'price is $& and $1');
    assert.equal(/\r(?!\n)/.test(updated), false, 'no bare CR left behind');
    assert.match(updated, /price is \$& and \$1/);

    const crlfToml = 'model = "gpt-5"\r\n\r\n# brainmcp:managed:start version=1\r\n[mcp_servers.brain]\r\nurl = "old"\r\n# brainmcp:managed:end\r\n\r\n[other]\r\nx = 1\r\n';
    const updatedToml = upsertTomlBlock(crlfToml, 'codex');
    assert.equal(/\r(?!\n)/.test(updatedToml), false, 'no bare CR left in TOML');
    assert.match(updatedToml, /\[other\]/);
  });
});
