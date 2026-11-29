import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = (await readFile(new URL("../public/gpu-worker.js", import.meta.url), "utf8"))
  .replace(/const mod = await import[^\n]+/, "const mod = rendererModule;");

test("renderer validation errors reach the host and complete queued replies", async () => {
  const messages = [];
  const replies = [];
  const api = runInNewContext(`${source}\n({ ensureLoaded, status, queue })`, {
    self: { postMessage: (message) => messages.push(message) },
    rendererModule: { default: async () => ({ virgl: { init() {}, gpu: { capset: () => null } } }) },
    OffscreenCanvas: class { getContext() { return { isContextLost: () => false }; } },
    AbortController, performance, setTimeout, clearTimeout,
  });
  api.queue.push({ done: (reply) => replies.push(reply) });
  await assert.rejects(api.ensureLoaded(1280, 720), /capset/);
  assert.equal(api.status.state, "failed");
  assert.ok(messages.some((message) => message.t === "error" && message.error.includes("capset")));
  assert.equal(replies[0]?.code, 4608);
});
