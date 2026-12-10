import { describe, expect, it } from 'vitest';
import { normalizeRecordingMetadata, RecordingRejected } from '../recording.js';

const NOW = () => new Date('2026-12-10T10:00:00Z');

describe('normalizeRecordingMetadata', () => {
  it('keeps the storage path and the shape of the file', () => {
    const meta = normalizeRecordingMetadata(
      { storagePath: 'recordings/tenant_a/call_1.mp3', format: 'MP3', durationSec: '61.4', sizeBytes: 51200 },
      { now: NOW }
    );
    expect(meta.storagePath).toBe('recordings/tenant_a/call_1.mp3');
    expect(meta.format).toBe('mp3');
    expect(meta.durationSec).toBe(61);
    expect(meta.sizeBytes).toBe(51200);
    expect(meta.status).toBe('STORED');
    expect(meta.capturedAt.toISOString()).toBe('2026-12-10T10:00:00.000Z');
  });

  it('refuses the audio itself', () => {
    for (const key of ['audio', 'audioBase64', 'data', 'bytes', 'file']) {
      expect(() => normalizeRecordingMetadata({ storagePath: 'a/b.mp3', [key]: 'AAAA' })).toThrow(
        RecordingRejected
      );
    }
    try {
      normalizeRecordingMetadata({ storagePath: 'a/b.mp3', audioBase64: 'AAAA' });
    } catch (err) {
      expect((err as RecordingRejected).code).toBe('AUDIO_PAYLOAD_NOT_ACCEPTED');
    }
  });

  it('refuses a URL or a traversal instead of a bucket key', () => {
    for (const bad of ['https://bucket.example/a.mp3', 'recordings/../secret', 'a/b.mp3?sig=1']) {
      expect(() => normalizeRecordingMetadata({ storagePath: bad })).toThrow(RecordingRejected);
    }
  });

  it('refuses a missing path, a silly format and a negative duration', () => {
    expect(() => normalizeRecordingMetadata({})).toThrow(RecordingRejected);
    expect(() => normalizeRecordingMetadata({ storagePath: 'a/b', format: 'mp 3!' })).toThrow(
      RecordingRejected
    );
    expect(() => normalizeRecordingMetadata({ storagePath: 'a/b', durationSec: -1 })).toThrow(
      RecordingRejected
    );
  });

  it('defaults the provider from the call', () => {
    expect(normalizeRecordingMetadata({ storagePath: 'a/b' }, { defaultProvider: 'twilio' }).provider).toBe(
      'twilio'
    );
  });
});
