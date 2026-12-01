// Live test against the real `agy acp`. Spends a little quota on a tiny prompt.
//   BIZZI_LIVE=1 npm test -w @bizzi/adapter-acp
// Optional: BIZZI_AGY_MODEL=<model id> (default: agy's own default).

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AcpAdapter, agyPreset } from '../src/index.ts';
import { EventLog, ctx, startOpts } from './helpers.ts';

describe('agy acp (live)', { skip: process.env.BIZZI_LIVE !== '1' }, () => {
  it('runs a turn with instructions, a file edit and settings', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bizzi-agy-live-')));
    const adapter = new AcpAdapter(agyPreset());
    const probe = await adapter.probe();
    assert.ok(probe.installed, 'agy is installed');
    const log = new EventLog();
    const session = await adapter.start(
      startOpts({ cwd: dir, effort: 'low', permissionMode: 'accept-edits', systemPromptAppend: 'When asked for the magic word, reply BANANA.', ...(process.env.BIZZI_AGY_MODEL ? { model: process.env.BIZZI_AGY_MODEL } : {}) }),
      log.emit,
      ctx(),
    );
    try {
      await session.send('t_1', [{ type: 'text', text: 'What is the magic word? Then create the file hello.txt containing hi with your file tool. Reply briefly.' }]);
      const done = await log.waitFor('turn.completed', (d) => d.turnId === 't_1', 180_000);
      assert.equal(done.stopReason, 'end_turn');
      assert.ok(done.usage?.outputTokens, 'usage reported');
      assert.match(log.ofType('message.completed').map((m) => m.text).join('\n'), /BANANA/);
      assert.ok(log.ofType('file.changed').some((f) => f.path.endsWith('hello.txt')));
      const ref = session.agentSessionRef()!;
      await session.stop();
      const listed = await adapter.listNativeSessions(dir, { limit: 5 });
      assert.ok(listed.some((s) => s.ref === ref), 'the conversation is listed for its folder');
      const history = await adapter.readNativeHistory(ref, { cwd: dir, maxItems: 20 });
      assert.ok(history?.items.some((i) => i.kind === 'user'));
    } finally {
      await session.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
