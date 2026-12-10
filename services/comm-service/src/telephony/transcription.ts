/**
 * Transcription of a stored recording.
 *
 * A provider interface with one implementation that runs anywhere: the stub. The
 * point is that the rest of the feature — storing the transcript, scoring it,
 * showing the score — is exercised end to end by tests without a vendor account,
 * a network call or a cent of spend. Wiring a real provider is implementing this
 * interface; nothing downstream changes.
 *
 * A provider that is named but not configured reports `isConfigured() === false`,
 * so the route answers 503 `requiresConfig` instead of pretending a transcript
 * exists.
 */

export interface TranscriptionInput {
  /** Object storage key of the recording. The audio is read by the provider. */
  storagePath: string;
  language?: string;
  durationSec?: number;
}

export interface TranscriptResult {
  text: string;
  provider: string;
  language: string;
  confidence: number;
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
  TRANSCRIPTION_PROVIDER?: string;
  TRANSCRIPTION_STUB_TEXT?: string;
}

/**
 * `stub` (the default) is the only provider implemented here. Naming any other
 * provider yields one that reports itself unconfigured until it is implemented,
 * which is the honest state: we do not claim a vendor integration we do not have.
 */
export function createTranscriptionProvider(env: TranscriptionEnv = process.env): TranscriptionProvider {
  const name = (env.TRANSCRIPTION_PROVIDER ?? 'stub').trim().toLowerCase();
  if (name === 'stub' || name === '') {
    return new StubTranscriptionProvider(env.TRANSCRIPTION_STUB_TEXT || undefined);
  }
  return new UnconfiguredTranscriptionProvider(name);
}
