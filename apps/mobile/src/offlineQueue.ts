export interface QueuedMutation {
  clientRequestId: string;
  endpoint: "/v1/checkin" | "/v1/decisions" | "/v1/sensors/ingest";
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
}

export interface QueueStorage {
  load(): Promise<QueuedMutation[]>;
  save(items: QueuedMutation[]): Promise<void>;
}

export class MemoryQueueStorage implements QueueStorage {
  private items: QueuedMutation[] = [];

  async load(): Promise<QueuedMutation[]> {
    return [...this.items];
  }

  async save(items: QueuedMutation[]): Promise<void> {
    this.items = [...items];
  }
}

export class OfflineMutationQueue {
  constructor(private readonly storage: QueueStorage) {}

  async enqueue(
    endpoint: QueuedMutation["endpoint"],
    payload: Record<string, unknown>,
    clientRequestId = `mob_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
  ): Promise<QueuedMutation> {
    const items = await this.storage.load();
    const entry: QueuedMutation = {
      clientRequestId,
      endpoint,
      payload: { ...payload, clientRequestId },
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    items.push(entry);
    await this.storage.save(items);
    return entry;
  }

  async pendingCount(): Promise<number> {
    return (await this.storage.load()).length;
  }

  async flush(sender: (item: QueuedMutation) => Promise<void>): Promise<{ sent: number; remaining: number }> {
    const items = await this.storage.load();
    const remaining: QueuedMutation[] = [];
    let sent = 0;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      try {
        await sender(item);
        sent += 1;
      } catch {
        remaining.push({ ...item, attempts: item.attempts + 1 });
        // Preserve FIFO order: keep subsequent items queued until connectivity returns
        for (let j = i + 1; j < items.length; j += 1) remaining.push(items[j]);
        break;
      }
    }

    await this.storage.save(remaining);
    return { sent, remaining: remaining.length };
  }
}
