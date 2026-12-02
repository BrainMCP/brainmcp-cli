import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatTranscriptSummary,
  readTranscriptSummary,
  TRANSCRIPT_SUMMARY_MAX_CHARS,
  TRANSCRIPT_SUMMARY_MAX_TURNS,
  TRANSCRIPT_SUMMARY_TURN_MAX_CHARS,
  transcriptTurnReplies,
} from './transcript-summary.js';

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLines(file: string, lines: unknown[]): string {
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

// Synthetic lines in the Claude Code shapes the reader recognizes (keys only).
const claudePrompt = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
const claudeText = (text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', ...extra, message: { role: 'assistant', model: 'fixture-model', content: [{ type: 'text', text }] } });
const claudeToolUse = () =>
  ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/secret/input.ts' } }] } });
const claudeToolResult = () =>
  ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output secret' }] } });

// Synthetic lines in the Codex rollout shapes the reader recognizes (keys only).
const codexStarted = () => ({ timestamp: 't', type: 'event_msg', payload: { type: 'task_started' } });
const codexUser = (text: string) =>
  ({ timestamp: 't', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const codexAssistant = (text: string, phase: string) => ({ timestamp: 't', type: 'response_item',
  payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] } });
const codexComplete = (last: string | null) =>
  ({ timestamp: 't', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: last } });

describe('transcriptTurnReplies', () => {
  it('keeps the closing assistant text of each Claude Code turn and nothing the user or tools wrote', () => {
    const lines = [
      claudePrompt('First prompt with a secret'),
      claudeText('Looking at the files.'),
      claudeToolUse(),
      claudeToolResult(),
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }] } },
      claudeText('Fixed the parser.'),
      claudeText('Subagent progress', { isSidechain: true }),
      claudeText('Meta note', { isMeta: true }),
      claudeText('API Error: overloaded', { isApiErrorMessage: true }),
      { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
      { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued...' } },
      claudePrompt('Second prompt'),
      claudeText('Added the tests.'),
      { type: 'system', content: 'ignored' },
      'not json',
    ].map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
    assert.deepEqual(transcriptTurnReplies(lines), ['Fixed the parser.', 'Added the tests.']);
  });

  it('reads Codex rollouts: the final answer, else the task_complete message', () => {
    const lines = [
      codexStarted(),
      codexUser('Prompt one'),
      codexAssistant('Checking the schema.', 'commentary'),
      codexAssistant('Schema checked; the field is optional.', 'final_answer'),
      codexComplete('Schema checked; the field is optional.'),
      codexStarted(),
      codexUser('Prompt two'),
      codexAssistant('Running tests.', 'commentary'),
      codexComplete('All tests pass.'),
      codexStarted(),
      codexUser('Prompt three, interrupted'),
    ].map((line) => JSON.stringify(line));
    assert.deepEqual(transcriptTurnReplies(lines), ['Schema checked; the field is optional.', 'All tests pass.']);
  });

  it('keeps the reply of a turn that began before the lines did', () => {
    const lines = [claudeText('Tail of an earlier turn.'), claudePrompt('Next'), claudeText('Done.')].map((line) => JSON.stringify(line));
    assert.deepEqual(transcriptTurnReplies(lines), ['Tail of an earlier turn.', 'Done.']);
  });
});

describe('formatTranscriptSummary', () => {
  it('keeps the newest turns, oldest first, under a header', () => {
    const replies = ['one', 'two', 'three', 'four', 'five'];
    const formatted = formatTranscriptSummary(replies)!;
    assert.equal(formatted.turns, TRANSCRIPT_SUMMARY_MAX_TURNS);
    assert.equal(formatted.summary, 'Closing assistant message of the latest 3 turns, oldest first:\n\n[1] three\n\n[2] four\n\n[3] five');
    assert.equal(formatTranscriptSummary(['only'])!.summary, 'Closing assistant message of the latest turn:\n\nonly');
    assert.equal(formatTranscriptSummary([]), undefined);
    assert.equal(formatTranscriptSummary(['  ', '\n']), undefined);
  });

  it('clips each reply and the whole summary by code points', () => {
    const long = '界'.repeat(TRANSCRIPT_SUMMARY_TURN_MAX_CHARS + 50);
    const formatted = formatTranscriptSummary([long, long, long])!;
    assert.ok(Array.from(formatted.summary).length <= TRANSCRIPT_SUMMARY_MAX_CHARS);
    // Three clipped replies do not fit, so the oldest is dropped.
    assert.equal(formatted.turns, 2);
    assert.ok(formatted.summary.includes(`${'界'.repeat(TRANSCRIPT_SUMMARY_TURN_MAX_CHARS - 1)}…`));
    assert.equal(formatted.summary.includes('�'), false);
  });
});

describe('readTranscriptSummary', () => {
  it('summarizes a Claude Code transcript file', (t) => {
    const file = writeLines(path.join(tempDir(t), 'session.jsonl'),
      [claudePrompt('Do it'), claudeToolUse(), claudeToolResult(), claudeText('Did it.')]);
    assert.deepEqual(readTranscriptSummary(file), { summary: 'Closing assistant message of the latest turn:\n\nDid it.', turns: 1 });
  });

  it('reads only the tail and drops the partial line it starts inside', (t) => {
    const file = writeLines(path.join(tempDir(t), 'rollout.jsonl'), [
      codexStarted(), codexAssistant(`Old turn ${'x'.repeat(4_000)}`, 'final_answer'), codexComplete(null),
      codexStarted(), codexAssistant('New turn.', 'final_answer'), codexComplete(null),
    ]);
    const result = readTranscriptSummary(file, { maxTailBytes: 1_000 });
    assert.deepEqual(result, { summary: 'Closing assistant message of the latest turn:\n\nNew turn.', turns: 1 });
  });

  it('refuses what is not an absolute path to a regular .jsonl file, by class', (t) => {
    const dir = tempDir(t);
    const real = writeLines(path.join(dir, 'real.jsonl'), [claudePrompt('p'), claudeText('reply')]);
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(real, link);
    fs.mkdirSync(path.join(dir, 'folder.jsonl'));
    fs.writeFileSync(path.join(dir, 'empty.jsonl'), '');
    const toolsOnly = writeLines(path.join(dir, 'tools.jsonl'), [claudePrompt('p'), claudeToolUse(), claudeToolResult()]);
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'not_absolute'],
      ['relative/session.jsonl', 'not_absolute'],
      [path.join(dir, 'notes.txt'), 'not_jsonl'],
      [path.join(dir, 'missing.jsonl'), 'missing'],
      [link, 'not_regular_file'],
      [path.join(dir, 'folder.jsonl'), 'not_regular_file'],
      [path.join(dir, 'empty.jsonl'), 'empty'],
      [toolsOnly, 'no_assistant_text'],
    ];
    for (const [input, failure] of cases) assert.deepEqual(readTranscriptSummary(input), { failure }, String(input));
  });
});
