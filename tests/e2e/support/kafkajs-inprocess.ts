/**
 * An in-process stand-in for the `kafkajs` package, aliased in over the real one
 * by tests/e2e/vitest.config.ts.
 *
 * WHY THIS EXISTS. The core loop's two cross-service handoffs travel on Kafka:
 * finance-service writes `quote.accepted` to its outbox, outbox-relay drains it
 * to `nexus.finance.quotes`, and crm-service's quote-projection consumer turns
 * it into the read model the deal screen shows. Proving those handoffs needs a
 * broker, and a CI runner has no broker (see .github/workflows/ci.yml: the test
 * job brings up Postgres only).
 *
 * WHAT IS REAL AND WHAT IS NOT. Everything above this file is the real code:
 * NexusProducer builds the real envelope (eventId, timestamp, source, headers),
 * the real OutboxRelay polls the real OutboxMessage table and marks rows SENT,
 * the real NexusConsumer does its own idempotency and tenant-ALS handling, and
 * every consumer module is the one the service boots in production. Only the
 * wire is in-process: topics are arrays, consumer groups are objects, and a
 * publish is delivered to every consumer that subscribed to that topic. Nothing
 * in a service's producer or consumer wiring is replaced, which is what makes a
 * missing consumer a real red result rather than a harness artifact.
 *
 * WHAT IT DOES NOT PROVE: broker durability, partition ordering, offset
 * commits, or consumer-group rebalancing. Those are Kafka's, not the product's,
 * and they are out of scope for a walk that is asserting handoffs.
 */

type Headers = Record<string, Buffer | string | undefined>;

interface WireMessage {
  topic: string;
  key: string | null;
  value: Buffer;
  headers: Headers;
  offset: string;
  partition: number;
  timestamp: string;
}

interface ConsumerState {
  groupId: string;
  topics: Set<string>;
  cursor: Map<string, number>;
  eachBatch: ((payload: any) => Promise<void>) | null;
  running: boolean;
  draining: Promise<void> | null;
  clientId: string;
}

/**
 * State lives on globalThis, not in module scope. Vite can load this file twice
 * (once through the `kafkajs` alias used by @nexus/kafka, once through the
 * relative import the suite uses), and two brokers would mean a publish landing
 * in one while the assertions read the other. One process, one broker.
 */
const state = ((
  globalThis as unknown as { __nexusE2EBroker?: {
    topics: Map<string, WireMessage[]>;
    consumers: Set<ConsumerState>;
    subscriptions: Array<{ groupId: string; topic: string }>;
  } }
).__nexusE2EBroker ??= {
  topics: new Map(),
  consumers: new Set(),
  subscriptions: [],
});
const topics = state.topics;
const consumers = state.consumers;
const subscriptions = state.subscriptions;

function topicLog(topic: string): WireMessage[] {
  let rows = topics.get(topic);
  if (!rows) {
    rows = [];
    topics.set(topic, rows);
  }
  return rows;
}

function drain(state: ConsumerState): Promise<void> {
  if (state.draining) return state.draining;
  state.draining = (async () => {
    // Keep going until every subscribed topic is caught up: a handler may
    // publish another event (the relay does exactly that), and the walk should
    // not need a sleep to see the second hop.
    for (let guard = 0; guard < 50; guard += 1) {
      let didWork = false;
      for (const topic of state.topics) {
        const rows = topicLog(topic);
        const from = state.cursor.get(topic) ?? 0;
        if (from >= rows.length) continue;
        const batch = rows.slice(from);
        state.cursor.set(topic, rows.length);
        didWork = true;
        await state.eachBatch!({
          batch: { topic, partition: 0, highWatermark: String(rows.length), messages: batch },
          resolveOffset: () => undefined,
          heartbeat: async () => undefined,
          isRunning: () => state.running,
          isStale: () => false,
          commitOffsetsIfNecessary: async () => undefined,
        });
      }
      if (!didWork) break;
    }
  })().finally(() => {
    state.draining = null;
  });
  return state.draining;
}

export const CompressionTypes = { None: 0, GZIP: 1, Snappy: 2, LZ4: 3, ZSTD: 4 };
export const logLevel = { NOTHING: 0, ERROR: 1, WARN: 2, INFO: 4, DEBUG: 5 };

export class Kafka {
  constructor(private readonly config: { clientId?: string } = {}) {}

  producer() {
    const clientId = this.config.clientId ?? 'nexus-service';
    return {
      connect: async () => undefined,
      disconnect: async () => undefined,
      send: async (payload: {
        topic: string;
        messages: Array<{ key?: string | null; value: unknown; headers?: Headers }>;
      }) => {
        for (const message of payload.messages) {
          const rows = topicLog(payload.topic);
          rows.push({
            topic: payload.topic,
            key: message.key ?? null,
            value: Buffer.isBuffer(message.value)
              ? message.value
              : Buffer.from(String(message.value)),
            headers: message.headers ?? {},
            offset: String(rows.length),
            partition: 0,
            timestamp: String(Date.now()),
          });
        }
        // Deliver in the same tick, but never inside the publisher's await: a
        // consumer that throws must not fail the publish, exactly as with a
        // real broker.
        await Promise.all([...consumers].filter((c) => c.running).map(drain));
        return [{ topicName: payload.topic, partition: 0, errorCode: 0 }];
      },
      sendBatch: async (payload: {
        topicMessages: Array<{ topic: string; messages: Array<{ key?: string | null; value: unknown; headers?: Headers }> }>;
      }) => {
        for (const entry of payload.topicMessages) {
          const rows = topicLog(entry.topic);
          for (const message of entry.messages) {
            rows.push({
              topic: entry.topic,
              key: message.key ?? null,
              value: Buffer.isBuffer(message.value) ? message.value : Buffer.from(String(message.value)),
              headers: message.headers ?? {},
              offset: String(rows.length),
              partition: 0,
              timestamp: String(Date.now()),
            });
          }
        }
        await Promise.all([...consumers].filter((c) => c.running).map(drain));
        return [];
      },
      events: { CONNECT: 'producer.connect', DISCONNECT: 'producer.disconnect' },
      on: () => undefined,
      logger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }),
      clientId,
    };
  }

  consumer(options: { groupId: string }) {
    const state: ConsumerState = {
      groupId: options.groupId,
      topics: new Set(),
      cursor: new Map(),
      eachBatch: null,
      running: false,
      draining: null,
      clientId: this.config.clientId ?? 'nexus-service',
    };
    consumers.add(state);
    return {
      connect: async () => undefined,
      disconnect: async () => {
        state.running = false;
        consumers.delete(state);
      },
      subscribe: async ({ topic }: { topic: string }) => {
        state.topics.add(topic);
        subscriptions.push({ groupId: state.groupId, topic });
        if (!state.cursor.has(topic)) state.cursor.set(topic, 0);
      },
      run: async ({ eachBatch }: { eachBatch: (payload: any) => Promise<void> }) => {
        state.eachBatch = eachBatch;
        state.running = true;
        void drain(state);
      },
      stop: async () => {
        state.running = false;
      },
      events: { GROUP_JOIN: 'consumer.group_join' },
      on: () => undefined,
      logger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }),
    };
  }
}

/** Test-side controls. Not part of the kafkajs surface. */
export const inProcessBroker = {
  /** Every message published on a topic, in order. */
  published(topic?: string): Array<{ topic: string; type: string; eventId: string; tenantId: string; payload: any; source: string }> {
    const rows = topic ? topicLog(topic) : [...topics.values()].flat();
    return rows.map((row) => {
      const event = JSON.parse(row.value.toString());
      return {
        topic: row.topic,
        type: event.type,
        eventId: event.eventId,
        tenantId: event.tenantId,
        source: event.source,
        payload: event.payload,
      };
    });
  },
  /** Which consumer groups subscribed to a topic. */
  groupsFor(topic: string): string[] {
    return subscriptions.filter((s) => s.topic === topic).map((s) => s.groupId);
  },
  /** Every subscription the process has made, in order. */
  allSubscriptions(): Array<{ groupId: string; topic: string }> {
    return [...subscriptions];
  },
  /** True when at least one consumer group is listening on the topic. */
  hasConsumer(topic: string): boolean {
    return subscriptions.some((s) => s.topic === topic);
  },
  /**
   * Clears the message log only. Subscriptions are NOT cleared: a consumer that
   * started at boot is still listening, and a suite that forgot that would
   * "prove" a handoff is missing when it is not. Wiping them is what made the
   * first run of this suite report a missing quote projection that was there.
   */
  reset(): void {
    topics.clear();
    for (const consumer of consumers) {
      consumer.cursor.clear();
    }
  },
};

export default { Kafka, CompressionTypes, logLevel };
