// Mock voice input: a quick download, then every recording says the same thing.
import type { VoiceStatus } from '@bizzi/protocol';
import type { MockHost, MockModule } from './host.ts';

const SIZE = 671_724_799;

export class MockVoice implements MockModule {
  private readonly host: MockHost;
  /** Bytes received, per machine. */
  private readonly received = new Map<string, number>();

  constructor(host: MockHost) {
    this.host = host;
  }

  handles(method: string): boolean {
    return method.startsWith('voice.');
  }

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    const { id } = this.host.requireOnline(params.machineId);
    if (method === 'voice.transcribe') {
      await this.host.sleep(600);
      return { text: 'The composer in packages/ui should get a mic button next to the send button.' };
    }
    if (method === 'voice.uninstall') this.received.delete(id);
    if (method === 'voice.install') this.received.set(id, 1);
    const n = this.received.get(id);
    if (n !== undefined && method === 'voice.status') this.received.set(id, Math.min(SIZE, n + SIZE / 4));
    const now = this.received.get(id);
    const state: VoiceStatus['state'] = now === undefined ? 'missing' : now >= SIZE ? 'ready' : 'downloading';
    return { voice: { state, model: 'Parakeet v3', sizeBytes: SIZE, ...(state === 'downloading' ? { receivedBytes: now } : {}) } satisfies VoiceStatus };
  }
}
