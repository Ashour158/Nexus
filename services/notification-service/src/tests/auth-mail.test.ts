import { createServer, type AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { TOPICS } from '@nexus/kafka';
import { startNotificationRequestConsumer } from '../consumers/notification-request.consumer.js';
import { createEmailChannel } from '../channels/email.channel.js';

const kafka = vi.hoisted(() => ({ on: vi.fn(), subscribe: vi.fn(), start: vi.fn() }));
vi.mock('@nexus/kafka', async original => ({
  ...await original<typeof import('@nexus/kafka')>(),
  NexusConsumer: vi.fn(function () { return kafka; }),
}));

afterEach(() => vi.unstubAllEnvs());

it('delivers both auth outbox actions through SMTP in HTML and plain text without an in-app copy', async () => {
  // Loopback-only SMTP capture. No credentials, relay, or provider.
  const deliveries: string[] = [];
  const sink = createServer(socket => {
    socket.setEncoding('utf8');
    socket.write('220 pilot.invalid ESMTP\r\n');
    let buffer = '';
    let data: string[] | undefined;
    socket.on('data', chunk => {
      buffer += chunk;
      while (buffer.includes('\r\n')) {
        const line = buffer.slice(0, buffer.indexOf('\r\n'));
        buffer = buffer.slice(line.length + 2);
        if (data && line !== '.') data.push(line);
        else if (data) {
          deliveries.push(data.join('\n'));
          data = undefined;
          socket.write('250 OK\r\n');
        } else if (line === 'DATA') {
          data = [];
          socket.write('354 End with dot\r\n');
        } else if (line === 'QUIT') socket.end('221 Closing\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => sink.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    vi.stubEnv('SMTP_HOST', '127.0.0.1');
    vi.stubEnv('SMTP_PORT', String((sink.address() as AddressInfo).port));
    vi.stubEnv('SMTP_FROM', 'test@pilot.invalid');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASS', '');
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const email = createEmailChannel(log);
    expect(email.isConfigured()).toBe(true);
    const inApp = { send: vi.fn() };
    await startNotificationRequestConsumer({
      email, log, inApp: inApp as never, lookupOwner: vi.fn(), prefs: {} as never,
    });
    expect(kafka.subscribe).toHaveBeenCalledWith([TOPICS.NOTIFICATIONS]);
    const handle = kafka.on.mock.calls.find(([event]) => event === 'notification.requested')?.[1];
    for (const [notificationType, path] of [
      ['organization.invitation', 'accept-invitation'],
      ['password.reset', 'reset-password'],
    ]) {
      const actionUrl = 'https://pilot.invalid/' + path + '?token=synthetic';
      await handle({
        tenantId: 'pilot', source: 'auth-service', type: 'notification.requested',
        payload: { channel: 'email', to: 'test@pilot.invalid', notificationType, actionUrl,
          title: 'Test', body: 'Account action' },
      });
      const message = deliveries.at(-1)?.replace(/=\n/g, '').replace(/=3D/gi, '=');
      expect(message).toContain('To: test@pilot.invalid');
      expect(message).toContain('href="' + actionUrl + '"');
      expect(message?.split(actionUrl)).toHaveLength(3);
    }
    expect(deliveries).toHaveLength(2);
    expect(inApp.send).not.toHaveBeenCalled();
  } finally {
    sink.close();
  }
}, 15000);
