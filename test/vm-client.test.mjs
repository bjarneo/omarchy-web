import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = (await readFile(new URL("../src/scripts/vm-client.js", import.meta.url), "utf8"))
  .replace(/const \{ BaseDisk[^\n]+await import[^\n]+/, "const { BaseDisk, checkSupport, createAudioOut, createKernel, domCodeToLinux } = runtime;")
  .split("// ── Startup")[0];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function client(options = {}) {
  const elements = new Map();
  const listeners = {};
  const document = {
    activeElement: null,
    querySelector: () => element("app"),
    querySelectorAll: () => [],
    getElementById: (id) => element(id),
    createElement: () => element("created"),
    addEventListener() {},
  };
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      hidden: true, value: "", dataset: {}, style: {}, options: [],
      classList: { toggle() {}, remove() {} },
      add(option) { this.options.push(option); },
      setAttribute() {}, addEventListener(name, fn) { this[name] = fn; },
      setPointerCapture(id) { this.pointerId = id; },
      getContext: () => ({}), getBoundingClientRect: () => ({ width: 1280, height: 720, left: 0, top: 0 }),
      focus() { document.activeElement = this; }, blur() { document.activeElement = null; },
    });
    return elements.get(id);
  }
  const boots = [];
  const runtime = {
    BaseDisk: class { constructor(base) { Object.assign(this, base); } },
    createKernel(options) {
      const result = deferred();
      boots.push({ options, ...result });
      return result.promise;
    },
    createAudioOut: () => ({ close: async () => {}, resume() {} }),
    domCodeToLinux: () => 30,
  };
  const api = runInNewContext(`${source}\n({ boot, cancelBoot, markDisplayLive, toggleConsole, makeDirectChunkedDisk, getVm: () => vm, getState: () => appEl.dataset.state })`, {
    runtime, document, window: { addEventListener: (name, fn) => { listeners[name] = fn; } },
    navigator: {}, location: { href: "https://example.test/", search: "", hostname: "example.test" },
    URL, URLSearchParams, AbortController, TextDecoder, performance, crossOriginIsolated: false,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
    setInterval: (fn, ms) => setInterval(fn, ms).unref(), clearInterval,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, console: { log() {} }, ...options,
  });
  return { ...api, boots, elements, listeners, document, element };
}

function instance() {
  const exited = deferred();
  const events = [];
  return {
    exited: exited.promise, exit: exited.resolve, events,
    async stop() { events.push("stop"); }, onOutput() {},
    evdev: {
      releaseAll() { events.push("release"); },
      key(...args) { events.push(args); },
      moveTo(...args) { events.push(["move", ...args]); },
      tabletButton(...args) { events.push(["button", ...args]); },
    },
  };
}

test("cancelled kernel creation cannot replace a newer boot", async () => {
  const api = client();
  const first = api.boot();
  await api.cancelBoot();
  const second = api.boot();
  const stale = instance();
  api.boots[0].resolve(stale);
  await first;
  assert.equal(api.getVm(), null);
  assert.ok(stale.events.includes("stop"));
  const current = instance();
  api.boots[1].resolve(current);
  await second;
  assert.equal(api.getVm(), current);
  await api.cancelBoot();
});

test("errors from cancelled boots do not clear a newer boot", async () => {
  const api = client();
  const first = api.boot();
  await api.cancelBoot();
  const second = api.boot();
  const current = instance();
  api.boots[1].resolve(current);
  await second;
  api.boots[0].reject(new Error("Old boot failed"));
  await first;
  assert.equal(api.getVm(), current);
  await api.cancelBoot();
});

test("old guest exit callbacks do not stop a newer guest", async () => {
  const api = client();
  const first = api.boot();
  const old = instance();
  api.boots[0].resolve(old);
  await first;
  await api.cancelBoot();
  const second = api.boot();
  const current = instance();
  api.boots[1].resolve(current);
  await second;
  old.exit({ code: 1, kind: "error", reason: "Old guest" });
  await setImmediate();
  assert.equal(api.getVm(), current);
  await api.cancelBoot();
});

test("cleanup releases guest keys before it clears the guest", async () => {
  const api = client();
  const boot = api.boot();
  const vm = instance();
  api.boots[0].resolve(vm);
  await boot;
  await api.cancelBoot();
  assert.ok(vm.events.indexOf("release") >= 0);
  assert.ok(vm.events.indexOf("release") < vm.events.indexOf("stop"));
});

test("the console releases held guest keys", async () => {
  const api = client();
  const boot = api.boot();
  const vm = instance();
  api.boots[0].resolve(vm);
  await boot;
  api.markDisplayLive("test");
  vm.events.length = 0;
  api.toggleConsole(true);
  assert.ok(vm.events.includes("release"));
  await api.cancelBoot();
});

test("keyboard controls retain their default keyboard behavior", async () => {
  const api = client();
  const boot = api.boot();
  const vm = instance();
  api.boots[0].resolve(vm);
  await boot;
  api.markDisplayLive("test");
  api.document.activeElement = { tagName: "BUTTON" };
  let prevented = false;
  api.listeners.keydown({ key: "Enter", code: "Enter", preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, false);
  await api.cancelBoot();
});

test("large direct disk reads use one request per image chunk", async () => {
  let requests = 0;
  const api = client({
    fetch: async (_url, options) => {
      requests++;
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range).map(Number);
      return new Response(new Uint8Array(end - start + 1).fill(7), { status: 206 });
    },
  });
  const disk = api.makeDirectChunkedDisk({ totalSize: 1024 * 1024, chunkSize: 512 * 1024, chunks: ["000.bin", "001.bin"] });
  const bytes = await disk.read(0, 768 * 1024);
  assert.equal(bytes.length, 768 * 1024);
  assert.ok(bytes.every((byte) => byte === 7));
  assert.equal(requests, 2);
});

test("direct disk requests receive the boot abort signal", async () => {
  const controller = new AbortController();
  let signal;
  const api = client({
    fetch: async (_url, options) => {
      signal = options.signal;
      controller.abort();
      throw new Error("Aborted request");
    },
  });
  const disk = api.makeDirectChunkedDisk({ totalSize: 16, chunkSize: 16, chunks: ["000.bin"] }, controller.signal);
  await assert.rejects(disk.read(0, 8), /Aborted/);
  assert.equal(signal, controller.signal);
});

test("pointer capture releases cancelled drags without clearing keyboard modifiers", async () => {
  const api = client();
  const boot = api.boot();
  const vm = instance();
  api.boots[0].resolve(vm);
  await boot;
  api.markDisplayLive("test");
  const canvas = api.element("screen");
  canvas.pointerdown({ pointerId: 7, button: 0, clientX: 200, clientY: 100 });
  assert.equal(canvas.pointerId, 7);
  vm.events.length = 0;
  canvas.pointercancel();
  assert.deepEqual(vm.events, [["button", 0x110, false]]);
  await api.cancelBoot();
});

test("poweroff still stops the guest after a disk sync error", async () => {
  const api = client();
  const boot = api.boot();
  const vm = instance();
  vm.sync = async () => { throw new Error("Sync timeout"); };
  api.boots[0].resolve(vm);
  await boot;
  api.markDisplayLive("test");
  await api.element("btn-stop").click();
  assert.ok(vm.events.includes("stop"));
  await api.cancelBoot();
});
