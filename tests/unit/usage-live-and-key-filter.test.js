import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RAW_A = "sk-machine1-keyaaa-0001";
const RAW_B = "sk-machine1-keybbb-0002";
let dir, db, keyA;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-live-"));
  process.env.DATA_DIR = dir;
  db = await import("../../src/lib/db/index.js");
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  const adapter = await getAdapter();
  for (const [id, key, name] of [["a", RAW_A, "Same"], ["b", RAW_B, "Same"]]) {
    adapter.run("INSERT INTO apiKeys(id, key, name, isActive, createdAt) VALUES(?, ?, ?, 1, ?)", [id, key, name, new Date().toISOString()]);
  }
  keyA = "a";
  for (const apiKey of [RAW_A, RAW_A, RAW_B]) {
    await db.saveRequestUsage({ provider: "openai", model: "m", apiKey, tokens: { prompt_tokens: apiKey === RAW_A ? 10 : 7, completion_tokens: 1 }, timestamp: new Date(Date.now() - Math.random() * 1000).toISOString() });
  }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("live requests per API key", () => {
  it("counts parallel requests per key and clears them once finished", async () => {
    const one = db.trackPendingRequest("m", "openai", "c1", true, false, RAW_A);
    const two = db.trackPendingRequest("m", "openai", "c1", true, false, RAW_A);
    const other = db.trackPendingRequest("m", "openai", "c1", true, false, RAW_B);
    expect((await db.getActiveRequests()).activeByApiKey.map((k) => k.count)).toEqual([2, 1]);
    expect(db.getConnectionPendingRequests("c1")).toBe(3);

    one.finish();
    one.finish(); // a second finish must not release another request
    expect((await db.getActiveRequests()).activeByApiKey.map((k) => k.count)).toEqual([1, 1]);
    two.finish();
    other.finish(true);
    expect((await db.getActiveRequests()).activeByApiKey).toEqual([]);
    expect(db.getConnectionPendingRequests("c1")).toBe(0);
  });
});

describe("usage stats", () => {
  it("combines the key filter with a client time zone", async () => {
    const stats = await db.getUsageStats("7d", keyA, "Asia/Jakarta");
    expect(stats.totalRequests).toBe(2);
    expect(stats.totalPromptTokens).toBe(20);
    expect(stats.activeByApiKey).toEqual([]);
  });

  it("keeps same-named keys apart and never exposes a raw key", async () => {
    for (const tz of [null, "Asia/Jakarta"]) {
      const stats = await db.getUsageStats("7d", null, tz);
      expect(new Set(Object.values(stats.byApiKey).map((k) => k.keyId)).size).toBe(2);
      const json = JSON.stringify(stats);
      expect(json).not.toContain(RAW_A);
      expect(json).not.toContain(RAW_B);
    }
  });

  it("returns null for an unknown key", async () => {
    expect(await db.getUsageStats("7d", "missing")).toBeNull();
  });
});
