import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasTranscript, listTranscripts, projectDirName, readTranscriptHistory } from '../src/transcript.ts';

test('hasTranscript looks for <id>.jsonl in any project under CLAUDE_CONFIG_DIR', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bizzi-claude-cfg-'));
  try {
    const env = { CLAUDE_CONFIG_DIR: dir };
    assert.equal(await hasTranscript('abc', env), false, 'no projects dir yet');
    await mkdir(join(dir, 'projects', '-tmp-a'), { recursive: true });
    await mkdir(join(dir, 'projects', '-tmp-b'), { recursive: true });
    assert.equal(await hasTranscript('abc', env), false);
    await writeFile(join(dir, 'projects', '-tmp-b', 'abc.jsonl'), '{}\n');
    assert.equal(await hasTranscript('abc', env), true);
    assert.equal(await hasTranscript('abd', env), false);
    assert.equal(await hasTranscript('../x', env), undefined, 'not an id');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const REF = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const OTHER = '4f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';

function transcript(cwd: string, lines: Record<string, unknown>[]): string {
  return lines.map((l) => JSON.stringify({ cwd, ...l })).join('\n') + '\n';
}

test('listTranscripts reads first prompt and latest title of the transcripts recorded in cwd, newest first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bizzi-claude-cfg-'));
  try {
    const env = { CLAUDE_CONFIG_DIR: dir };
    const cwd = '/Users/me/ai/mcp';
    assert.deepEqual(await listTranscripts(cwd, { limit: 10, env }), [], 'no projects dir');
    const proj = join(dir, 'projects', projectDirName(cwd));
    await mkdir(proj, { recursive: true });
    assert.equal(projectDirName(cwd), '-Users-me-ai-mcp');
    await writeFile(
      join(proj, `${REF}.jsonl`),
      transcript(cwd, [
        { type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: meta' }, timestamp: '2026-11-25T02:52:00.000Z' },
        { type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' } },
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'check my plex library' }] } },
        { type: 'ai-title', aiTitle: 'Plex food shows' },
        { type: 'ai-title', aiTitle: 'Food shows and documentaries' },
      ]),
    );
    await writeFile(join(proj, `${OTHER}.jsonl`), transcript(cwd, [{ type: 'user', message: { role: 'user', content: 'older' } }, { type: 'custom-title', customTitle: 'Mine' }]));
    await writeFile(join(proj, 'not-a-session.jsonl'), '{}\n');
    // Same project name, different real directory: left out.
    await writeFile(join(proj, '5f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b.jsonl'), transcript('/Users/me/ai.mcp', [{ type: 'user', message: { role: 'user', content: 'x' } }]));
    // Never prompted: left out.
    await writeFile(join(proj, '6f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b.jsonl'), transcript(cwd, [{ type: 'mode', mode: 'normal' }]));
    const old = new Date('2026-11-20T00:00:00Z');
    await utimes(join(proj, `${OTHER}.jsonl`), old, old);

    const list = await listTranscripts(cwd, { limit: 10, env });
    assert.deepEqual(
      list.map((s) => [s.ref, s.title, s.preview]),
      [
        [REF, 'Food shows and documentaries', 'check my plex library'],
        [OTHER, 'Mine', 'older'],
      ],
    );
    assert.equal(list[0]?.agent, 'claude');
    assert.equal(list[0]?.startedAt, '2026-11-25T02:52:00.000Z');
    assert.equal(list[1]?.updatedAt, old.toISOString());
    assert.equal((await listTranscripts(cwd, { limit: 1, env })).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readTranscriptHistory keeps prompts, replies and one line per tool call, oldest first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bizzi-claude-cfg-'));
  try {
    const env = { CLAUDE_CONFIG_DIR: dir };
    const cwd = '/w';
    assert.equal(await readTranscriptHistory(REF, { cwd, maxItems: 10, env }), undefined);
    // Found under another project too (the session moved directories).
    const proj = join(dir, 'projects', '-elsewhere');
    await mkdir(proj, { recursive: true });
    await writeFile(
      join(proj, `${REF}.jsonl`),
      transcript(cwd, [
        { type: 'user', message: { role: 'user', content: 'find a food show' }, timestamp: '2026-11-25T02:53:00.000Z' },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Looking.' }] } },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hmm' }] } },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Found Plex.' }] } },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }] } },
        { type: 'assistant', isSidechain: true, message: { id: 'm2', content: [{ type: 'text', text: 'subagent' }] } },
        { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary' } },
        { type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'Try Chef’s Table.' }] } },
      ]),
    );
    const all = await readTranscriptHistory(REF, { cwd, maxItems: 10, env });
    assert.deepEqual(all, {
      omitted: 0,
      items: [
        { kind: 'user', text: 'find a food show', at: '2026-11-25T02:53:00.000Z' },
        { kind: 'assistant', text: 'Looking.\n\nFound Plex.' },
        { kind: 'tool', name: 'Bash', toolKind: 'shell', text: 'ls -la' },
        { kind: 'assistant', text: 'Try Chef’s Table.' },
      ],
    });
    const last = await readTranscriptHistory(REF, { cwd, maxItems: 2, env });
    assert.equal(last?.omitted, 2);
    assert.deepEqual(
      last?.items.map((i) => i.kind),
      ['tool', 'assistant'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
