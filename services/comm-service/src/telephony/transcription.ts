import { externalProvidersEnabled } from '@nexus/service-utils';
import { normalizeRecordingMetadata } from './recording.js';

export interface TranscriptionInput {
  tenantId?: string;
  format?: string;
  /** Object storage key of the recording. The audio is read by the provider. */
  storagePath: string;
  language?: string;
  durationSec?: number;
}

export interface TranscriptResult {
  text: string;
  provider: string;
  language: string;
  confidence: number | null;
}

export interface TranscriptionProvider {
  readonly name: string;
  isConfigured(): boolean;
  transcribe(input: TranscriptionInput): Promise<TranscriptResult>;
}

export class TranscriptionUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptionUnavailable';
  }
}

export class TranscriptionFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptionFailed';
  }
}

/** The transcript the stub produces when no text is injected. */
export const STUB_TRANSCRIPT =
  'Hello, this is Nadia from Nexus. Thank you for taking my call. ' +
  'I am following up on the quotation we sent last week. ' +
  'Do you have five minutes to walk through the pricing? ' +
  'Great. The annual licence covers twenty users and support. ' +
  'Would next Tuesday work for a short call with our solution engineer? ' +
  'Perfect, I will send an invitation and a written summary today.';

export class StubTranscriptionProvider implements TranscriptionProvider {
  readonly name = 'stub';

  constructor(private readonly text: string = STUB_TRANSCRIPT) {}

  isConfigured(): boolean {
    return true;
  }

  async transcribe(input: TranscriptionInput): Promise<TranscriptResult> {
    if (!input.storagePath) {
      throw new TranscriptionFailed('storagePath is required');
    }
    return {
      text: this.text,
      provider: this.name,
      language: input.language ?? 'en',
      confidence: 0.92,
    };
  }
}

/**
 * A provider named in config that cannot run: every call fails loudly so the
 * route reports it, rather than silently returning the stub's words as if they
 * were the customer's.
 */
export class UnconfiguredTranscriptionProvider implements TranscriptionProvider {
  constructor(readonly name: string) {}

  isConfigured(): boolean {
    return false;
  }

  async transcribe(): Promise<TranscriptResult> {
    throw new TranscriptionUnavailable('transcription provider ' + this.name + ' is not configured');
  }
}

export interface TranscriptionEnv {
  NODE_ENV?: string;
  NEXUS_EXTERNAL_PROVIDERS_ENABLED?: string;
  TRANSCRIPTION_PROVIDER?: string;
  TRANSCRIPTION_STUB_TEXT?: string;
  DEEPGRAM_API_KEY?: string;
  OPENAI_API_KEY?: string;
  RECORDING_BASE_URL?: string;
  RECORDING_READ_TOKEN?: string;
}

const MAX_BYTES = 25_000_000;

class AudioTranscriptionProvider implements TranscriptionProvider {
  constructor(
    readonly name: 'deepgram' | 'whisper',
    private readonly key: string,
    private readonly base: string,
    private readonly readToken?: string,
  ) {}

  isConfigured() { return true; }

  private async readAudio(input: TranscriptionInput) {
    const { storagePath, format } = normalizeRecordingMetadata({ ...input });
    const tenant = input.tenantId;
    if (!tenant || !/^[A-Za-z0-9_-]+$/.test(tenant)) throw new TranscriptionFailed('Invalid recording tenant');
    // The recorder stores keys relative to the tenant directory. Never follow
    // a user-provided URL or forward recording credentials across redirects.
    const url = this.base + '/' + tenant + '/' + storagePath;
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: this.readToken ? { authorization: 'Bearer ' + this.readToken } : {},
    });
    if (!res.ok || !res.body) throw new TranscriptionFailed('Recording unavailable');
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new TranscriptionFailed('Recording exceeds 25 MB');
      }
      chunks.push(new Uint8Array(value));
    }
    if (!size) throw new TranscriptionFailed('Recording is empty');
    return new Blob(chunks, { type: format === 'mp3' ? 'audio/mpeg' : 'audio/' + format });
  }

  async transcribe(input: TranscriptionInput): Promise<TranscriptResult> {
    try {
      const audio = await this.readAudio(input);
      const language = input.language?.trim();
      const init = { method: 'POST', signal: AbortSignal.timeout(120_000), redirect: 'error' } as const;
      if (this.name === 'deepgram') {
        const params = new URLSearchParams({ model: 'nova-3', smart_format: 'true' });
        if (language) params.set('language', language);
        else params.set('detect_language', 'true');
        const res = await fetch('https://api.deepgram.com/v1/listen?' + params, {
          ...init, headers: { authorization: 'Token ' + this.key }, body: audio,
        });
        if (!res.ok) throw new TranscriptionFailed('Deepgram returned ' + res.status);
        const channel = (await res.json()).results?.channels?.[0];
        const first = channel?.alternatives?.[0];
        if (!first?.transcript?.trim()) throw new TranscriptionFailed('No speech detected');
        return { text: first.transcript.trim(), provider: this.name, language: channel.detected_language ?? language ?? 'und',
          confidence: typeof first.confidence === 'number' ? first.confidence : null };
      }
      const form = new FormData();
      form.set('file', audio, 'call.' + (input.format || 'mp3'));
      form.set('model', 'whisper-1');
      form.set('response_format', 'verbose_json');
      if (language) form.set('language', language.split('-')[0]);
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        ...init, headers: { authorization: 'Bearer ' + this.key }, body: form,
      });
      if (!res.ok) throw new TranscriptionFailed('Whisper returned ' + res.status);
      const data = await res.json();
      if (!data.text?.trim()) throw new TranscriptionFailed('No speech detected');
      // Whisper has no utterance-level confidence field.
      return { text: data.text.trim(), provider: this.name, language: data.language ?? language ?? 'und', confidence: null };
    } catch (err) {
      if (err instanceof TranscriptionFailed) throw err;
      throw new TranscriptionFailed('Unable to transcribe recording');
    }
  }
}

export function createTranscriptionProvider(env: TranscriptionEnv = process.env): TranscriptionProvider {
  const name = env.TRANSCRIPTION_PROVIDER?.trim().toLowerCase() || (env.NODE_ENV === 'production' ? 'disabled' : 'stub');
  if (name === 'stub') return new StubTranscriptionProvider(env.TRANSCRIPTION_STUB_TEXT || undefined);
  if (!externalProvidersEnabled({ ...env })) return new UnconfiguredTranscriptionProvider(name);
  const vendor = name === 'openai' ? 'whisper' : name;
  const key = (vendor === 'deepgram' ? env.DEEPGRAM_API_KEY : env.OPENAI_API_KEY)?.trim();
  const base = env.RECORDING_BASE_URL?.trim().replace(/\/+$/, '');
  if ((vendor === 'deepgram' || vendor === 'whisper') && key && base && URL.canParse(base)) {
    const url = new URL(base);
    if (url.protocol === 'https:' && !url.search && !url.hash && !url.username && !url.password) {
      return new AudioTranscriptionProvider(vendor, key, base, env.RECORDING_READ_TOKEN);
    }
  }
  return new UnconfiguredTranscriptionProvider(name);
}
