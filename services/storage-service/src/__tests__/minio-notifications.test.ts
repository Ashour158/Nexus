import { createRequire } from 'node:module';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { Client } from 'minio';
import { expect, it } from 'vitest';

type Respond = (response: IncomingMessage) => void;
const commonJS: typeof import('minio') = createRequire(import.meta.url)('minio');

// Both MinIO entry points use stream-json to decode a long-lived JSON Lines response.
it.each([['ESM', Client], ['CommonJS', commonJS.Client]] as const)(
  '%s bucket notifications preserve split UTF-8 records and skip heartbeats',
  async (_, MinioClient) => {
    const records = [{ key: 'ملف.pdf' }, { key: 'b.pdf' }, { key: 'c.pdf' }];
    const lines = [{ Records: records.slice(0, 2) }, { Records: null }, { Records: records.slice(2) }];
    const bytes = Buffer.from(lines.map(line => JSON.stringify(line)).join('\r\n') + '\n');
    const response = Object.assign(Readable.from(Array.from(bytes, byte => Buffer.of(byte))), {
      statusCode: 200, headers: {},
    });
    const client = new MinioClient({
      endPoint: 'storage.test',
      region: 'us-east-1',
      transport: {
        request(_url: unknown, options?: RequestOptions | Respond, callback?: Respond) {
          if (response.readableEnded) throw new Error('Expected all notifications in one response');
          const respond = typeof options === 'function' ? options : callback;
          respond?.(response as IncomingMessage);
          return new PassThrough() as unknown as ClientRequest;
        },
      },
    });

    const poller = client.listenBucketNotification('documents', '', '', ['s3:ObjectCreated:*']);
    const received: unknown[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        poller.on('error', reject);
        poller.on('notification', record => {
          received.push(record);
          if (received.length === records.length) resolve();
        });
      });
      expect(received).toEqual(records);
    } finally {
      poller.stop();
    }
  },
);
