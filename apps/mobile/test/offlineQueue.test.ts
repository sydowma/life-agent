import { describe, expect, it } from "vitest";
import { MemoryQueueStorage, OfflineMutationQueue } from "../src/offlineQueue.js";

describe("@life-agent/mobile offline queue", () => {
  it("preserves FIFO order, retries after transient failure, and clears once delivered", async () => {
    const queue = new OfflineMutationQueue(new MemoryQueueStorage());
    const q1 = await queue.enqueue("/v1/checkin", { action: "main_done" }, "req_1");
    const q2 = await queue.enqueue("/v1/checkin", { action: "rate_A" }, "req_2");
    expect(q1.payload.clientRequestId).toBe("req_1");
    expect(q2.payload.clientRequestId).toBe("req_2");
    expect(await queue.pendingCount()).toBe(2);

    // First flush fails on item 2: item 1 delivered, item 2 stays queued
    const delivered: string[] = [];
    const first = await queue.flush(async (item) => {
      if (item.clientRequestId === "req_2") throw new Error("subway offline");
      delivered.push(item.clientRequestId);
    });
    expect(first).toEqual({ sent: 1, remaining: 1 });
    expect(delivered).toEqual(["req_1"]);

    // Second flush succeeds
    const second = await queue.flush(async (item) => {
      delivered.push(item.clientRequestId);
    });
    expect(second).toEqual({ sent: 1, remaining: 0 });
    expect(delivered).toEqual(["req_1", "req_2"]);
  });
});
