/**
 * Recording metadata for a call.
 *
 * The audio never enters this service: a recorder writes it to object storage and
 * tells us where. What we keep is the pointer, the shape of the file and when it
 * was captured, which is what a transcript job and an audit need. Storing bytes
 * in a database column would put customer voice recordings in every backup.
 */

export type RecordingStatus = 'STORED' | 'PENDING' | 'MISSING';

export interface RecordingMetadata {
  provider: string;
  storagePath: string;
  format: string;
  durationSec?: number;
  sizeBytes?: number;
  status: RecordingStatus;
  capturedAt: Date;
}

export class RecordingRejected extends Error {
  constructor(
    readonly code:
      | 'AUDIO_PAYLOAD_NOT_ACCEPTED'
      | 'INVALID_STORAGE_PATH'
      | 'INVALID_FORMAT'
      | 'INVALID_DURATION',
    message: string
  ) {
    super(message);
    this.name = 'RecordingRejected';
  }
}

/** Keys that mean someone is trying to hand us the audio itself. */
const AUDIO_PAYLOAD_KEYS = ['audio', 'audioBase64', 'data', 'bytes', 'buffer', 'file', 'blob'];

const FORMAT_PATTERN = /^[a-z0-9]{1,10}$/i;
/** A storage key, not a signed URL: no scheme, no query string, no credentials. */
const STORAGE_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/;

export interface RecordingInput {
  provider?: string;
  storagePath?: unknown;
  format?: unknown;
  durationSec?: unknown;
  sizeBytes?: unknown;
  language?: unknown;
  /** Anything else the caller sent; inspected so an audio payload is refused. */
  [key: string]: unknown;
}

export function normalizeRecordingMetadata(
  input: RecordingInput,
  options: { now?: () => Date; defaultProvider?: string } = {}
): RecordingMetadata {
  for (const key of AUDIO_PAYLOAD_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      throw new RecordingRejected(
        'AUDIO_PAYLOAD_NOT_ACCEPTED',
        'send a storage path, not the audio: this service keeps recording metadata only'
      );
    }
  }

  const storagePath = typeof input.storagePath === 'string' ? input.storagePath.trim() : '';
  if (!storagePath) {
    throw new RecordingRejected('INVALID_STORAGE_PATH', 'storagePath is required');
  }
  if (storagePath.includes('://') || storagePath.includes('?') || storagePath.includes('..')) {
    throw new RecordingRejected(
      'INVALID_STORAGE_PATH',
      'storagePath must be a bucket key, not a URL or a relative traversal'
    );
  }
  if (!STORAGE_PATH_PATTERN.test(storagePath)) {
    throw new RecordingRejected('INVALID_STORAGE_PATH', 'storagePath has unsupported characters');
  }

  const format = typeof input.format === 'string' && input.format.trim() ? input.format.trim() : 'mp3';
  if (!FORMAT_PATTERN.test(format)) {
    throw new RecordingRejected('INVALID_FORMAT', 'format must be a short code such as mp3 or wav');
  }

  const durationSec = input.durationSec === undefined || input.durationSec === null
    ? undefined
    : Number(input.durationSec);
  if (durationSec !== undefined && (!Number.isFinite(durationSec) || durationSec < 0 || durationSec > 86400)) {
    throw new RecordingRejected('INVALID_DURATION', 'durationSec must be between 0 and 86400');
  }

  const sizeBytes = input.sizeBytes === undefined || input.sizeBytes === null
    ? undefined
    : Number(input.sizeBytes);
  if (sizeBytes !== undefined && (!Number.isFinite(sizeBytes) || sizeBytes < 0)) {
    throw new RecordingRejected('INVALID_DURATION', 'sizeBytes must be a positive number');
  }

  return {
    provider: input.provider?.trim() || options.defaultProvider || 'twilio',
    storagePath,
    format: format.toLowerCase(),
    durationSec: durationSec === undefined ? undefined : Math.round(durationSec),
    sizeBytes: sizeBytes === undefined ? undefined : Math.round(sizeBytes),
    status: 'STORED',
    capturedAt: (options.now ?? (() => new Date()))(),
  };
}
