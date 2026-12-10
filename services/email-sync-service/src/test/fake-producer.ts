import type { EventPublisher } from '../services/comm-events.service.js';

export interface PublishedEvent {
  topic: string;
  type: string;
  tenantId: string;
  payload: Record<string, any>;
}

/** Records what the service would put on Kafka, so tests can assert on it. */
export class FakeProducer implements EventPublisher {
  readonly events: PublishedEvent[] = [];
  connected = true;

  isConnected(): boolean {
    return this.connected;
  }

  async publish(topic: any, event: any): Promise<void> {
    this.events.push({ topic: String(topic), type: String(event.type), tenantId: String(event.tenantId), payload: event.payload ?? {} });
  }

  byType(type: string): PublishedEvent[] {
    return this.events.filter((e) => e.type === type);
  }
}
