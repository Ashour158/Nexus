import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('reports a named but unconfigured provider as unconfigured instead of faking it', async () => {
    const provider = createTranscriptionProvider({ TRANSCRIPTION_PROVIDER: 'deepgram' });
    expect(provider.isConfigured()).toBe(false);
    await expect(provider.transcribe({ storagePath: 'x/y.mp3' })).rejects.toBeInstanceOf(
      TranscriptionUnavailable
    );
  });
});

describe('transcription adapters', () => {
  const env = { RECORDING_BASE_URL: 'https://store.example/calls', DEEPGRAM_API_KEY: 'dg', OPENAI_API_KEY: 'ai' };
  const input = { tenantId: 'acme', storagePath: 'today/call.wav', format: 'wav' };
  afterEach(() => vi.unstubAllGlobals());

  it('reads only tenant recording keys, sending raw audio to Deepgram', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('wav')).mockResolvedValueOnce(Response.json({
      results: { channels: [{ detected_language: 'en', alternatives: [{ transcript: 'Hi', confidence: 0.91 }] }] },
    }));
    vi.stubGlobal('fetch', fetcher);
    const adapter = createTranscriptionProvider({ ...env, TRANSCRIPTION_PROVIDER: 'deepgram' });
    await expect(adapter.transcribe({ ...input, storagePath: '../other/file' })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(adapter.transcribe(input)).resolves.toEqual({ text: 'Hi', language: 'en', provider: 'deepgram', confidence: 0.91 });
    expect(fetcher.mock.calls[0][0]).toBe('https://store.example/calls/acme/today/call.wav');
    expect(fetcher.mock.calls[1][1].headers.authorization).toBe('Token dg');
    expect(await fetcher.mock.calls[1][1].body.text()).toBe('wav');
  });

  it('posts a Whisper multipart request and never fabricates confidence', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('audio')).mockResolvedValueOnce(Response.json({ text: 'Hello' }));
    vi.stubGlobal('fetch', fetcher);
    const adapter = createTranscriptionProvider({ ...env, TRANSCRIPTION_PROVIDER: 'whisper' });
    await expect(adapter.transcribe({ ...input, language: 'en' })).resolves.toMatchObject({ text: 'Hello', confidence: null });
    const form = fetcher.mock.calls[1][1].body;
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('file').name).toBe('call.wav');
  });

  it('fails closed without config or on vendor errors', async () => {
    expect(createTranscriptionProvider({ ...env, TRANSCRIPTION_PROVIDER: 'deepgram', NEXUS_EXTERNAL_PROVIDERS_ENABLED: 'false' }).isConfigured()).toBe(false);
    expect(createTranscriptionProvider({ NODE_ENV: 'production' }).isConfigured()).toBe(false);
    expect(createTranscriptionProvider({ TRANSCRIPTION_PROVIDER: 'whisper', OPENAI_API_KEY: 'ai' }).isConfigured()).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('wav')).mockResolvedValueOnce(new Response('private', { status: 429 })));
    await expect(createTranscriptionProvider({ ...env, TRANSCRIPTION_PROVIDER: 'deepgram' }).transcribe(input))
      .rejects.toThrow('Deepgram returned 429');
  });
});
