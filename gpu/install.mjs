#!/usr/bin/env node
// Boots arch.ext4 + omarchy.img under Node using unkernel's SDK, mounts
// ./stage at /mnt/stage:ro over 9p/vsock (requires kwtty.service in arch.ext4),
// runs /mnt/stage/setup.sh streaming output live, syncs, and powers off cleanly.
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { createKernel, nodeFs } from "./pkg/package/dist/node.mjs";

const DIR = new URL(".", import.meta.url).pathname;
const logFile = createWriteStream(join(DIR, "build.log"));
const emit = (chunk) => {
  process.stdout.write(chunk);
  logFile.write(chunk);
};

const vm = await createKernel({
  worker: true,
  cpus: 4,
  memoryMiB: 3072,
  distro: join(DIR, "arch.ext4"),
  disks: [{ kind: "file", path: join(DIR, "omarchy.img") }],
  net: { kind: "net", backend: { kind: "direct" }, hostLoopback: true },
  mounts: {
    "/mnt/stage": { fs: nodeFs(join(DIR, "stage")), readOnly: true, timeout: 120000 },
  },
  log: (m) => emit(`[host] ${m}\n`),
});

// Stream kernel / systemd boot console to build.log (and keep stdout clean once setup starts)
let setupStarted = false;
vm.onOutput((bytes) => {
  logFile.write(bytes);
  if (!setupStarted) process.stdout.write(bytes);
});

const timeout = setTimeout(() => {
  emit("\n[install] timed out after 2 hours\n");
  vm.stop({ code: 124, reason: "timeout" });
}, 7200 * 1000);

try {
  emit("\n[install] waiting for guest kwtty + /mnt/stage mount...\n");
  const proc = await vm.spawn("/bin/bash", ["/mnt/stage/setup.sh"], {
    user: "root",
    pty: false,
    timeout: 180000,
  });
  setupStarted = true;
  emit("\n[install] running /mnt/stage/setup.sh...\n");

  const pipe = async (stream) => {
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      emit(value);
    }
  };
  await Promise.all([pipe(proc.stdout), pipe(proc.stderr)]);
  const end = await proc.ended;
  emit(`\n[install] setup.sh finished: ${JSON.stringify(end)}\n`);

  if (end.type !== "exit" || end.code !== 0) {
    throw new Error(`setup.sh failed: ${JSON.stringify(end)}`);
  }

  emit("[install] syncing disks and powering off...\n");
  await vm.exec("/usr/bin/sync", [], { user: "root", timeout: 60000 });
  await vm.sync({ timeout: 30000 });
  vm.exec("/usr/bin/systemctl", ["poweroff"], { user: "root", timeout: 10000 }).catch(() => {});
  const exitRes = await vm.exited;
  emit(`[install] guest exited: ${JSON.stringify(exitRes)}\n`);
  clearTimeout(timeout);
  logFile.end();
  process.exit(0);
} catch (err) {
  emit(`\n[install] ERROR: ${err?.stack ?? err}\n`);
  clearTimeout(timeout);
  await vm.stop({ code: 1, reason: String(err) }).catch(() => {});
  logFile.end();
  process.exit(1);
}
