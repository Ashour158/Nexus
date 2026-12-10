import { describe, expect, it } from 'vitest';
import {
  createTranscriptionProvider,
  StubTranscriptionProvider,
  STUB_TRANSCRIPT,
  TranscriptionUnavailable,
} from '../transcription.js';

describe('transcription provider', () => {
  it('defaults to the stub', () => {
    const provider = createTranscriptionProvider({});
    expect(provider.name).toBe('stub');
    expect(provider.isConfigured()).toBe(true);
  });

  it('returns a stable transcript for a stored recording', async () => {
    const provider = new StubTranscriptionProvider();
    const first = await provider.transcribe({ storagePath: 'recordings/a.mp3' });
    const second = await provider.transcribe({ storagePath: 'recordings/a.mp3' });
    expect(first.text).toBe(STUB_TRANSCRIPT);
    expect(second).toEqual(first);
    expect(first.provider).toBe('stub');
    expect(first.confidence).toBeGreaterThan(0);
  });

  it('accepts injected text so a test can score a specific conversation', async () => {
    const provider = new StubTranscriptionProvider('Hello, next step is Tuesday.');
    expect((await provider.transcribe({ storagePath: 'x/y.mp3' })).text).toBe(
      'Hello, next step is Tuesday.'
    );
  });

  it('reports a named but unimplemented provider as unconfigured instead of faking it', async () => {
    const provider = createTranscriptionProvider({ TRANSCRIPTION_PROVIDER: 'deepgram' });
    expect(provider.isConfigured()).toBe(false);
    await expect(provider.transcribe({ storagePath: 'x/y.mp3' })).rejects.toBeInstanceOf(
      TranscriptionUnavailable
    );
  });
});
