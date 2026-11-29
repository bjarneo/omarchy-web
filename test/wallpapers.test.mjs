import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const available = ["python3", "magick"].every((command) => spawnSync(command, ["--version"]).status === 0);

test("wallpaper optimization preserves archive order, metadata, links, and other images", { skip: !available }, async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "omarchy-wallpapers-"));
  try {
    execFileSync("magick", ["-size", "2560x1440", "xc:orange", join(dir, "large.png")]);
    execFileSync("python3", ["-c", `
import io, pathlib, sys, tarfile
p = pathlib.Path(sys.argv[1])
data = (p / "large.png").read_bytes()
with tarfile.open(p / "rootfs.tar", "w") as out:
    for name in ["usr/share/omarchy/themes/test/backgrounds/wall.png", "home/omarchy/.local/state/omarchy/current/theme/backgrounds/wall.png", "usr/share/other/image.png"]:
        entry = tarfile.TarInfo(name)
        entry.size, entry.mode, entry.mtime = len(data), 0o640, 123456
        out.addfile(entry, io.BytesIO(data))
    link = tarfile.TarInfo("wallpaper-link")
    link.type, link.linkname = tarfile.LNKTYPE, "usr/share/omarchy/themes/test/backgrounds/wall.png"
    out.addfile(link)
`, dir]);
    execFileSync("python3", ["gpu/optimize-wallpapers.py", join(dir, "rootfs.tar")]);
    const result = execFileSync("python3", ["-c", `
import json, pathlib, struct, sys, tarfile
with tarfile.open(pathlib.Path(sys.argv[1]) / "rootfs.tar") as source:
    rows = []
    for entry in source:
        size = list(struct.unpack(">II", source.extractfile(entry).read()[16:24])) if entry.isfile() else None
        rows.append({"name": entry.name, "dimensions": size, "mode": entry.mode, "mtime": entry.mtime, "link": entry.linkname})
    print(json.dumps(rows))
`, dir], { encoding: "utf8" });
    const entries = JSON.parse(result);
    assert.deepEqual(entries.map((entry) => entry.dimensions), [[1920, 1080], [1920, 1080], [2560, 1440], null]);
    assert.equal(entries[0].mode, 0o640);
    assert.equal(entries[0].mtime, 123456);
    assert.equal(entries[3].link, entries[0].name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
