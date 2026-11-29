#!/usr/bin/env python3
"""Resize oversized guest wallpapers without changing the rootfs archive order."""

import copy
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
import tempfile


def is_wallpaper(name):
    path = PurePosixPath(name)
    parts = path.parts
    if path.suffix.lower() not in {".webp", ".png", ".jpg", ".jpeg"}:
        return False
    theme = parts[:4] == ("usr", "share", "omarchy", "themes")
    current = len(parts) > 7 and parts[0] == "home" and parts[2:7] == (
        ".local", "state", "omarchy", "current", "theme"
    )
    return (theme or current) and "backgrounds" in parts[:-1]


def optimize_archive(archive):
    archive = Path(archive)
    resized = 0
    with tempfile.TemporaryDirectory(prefix=".wallpapers-", dir=archive.parent) as work:
        work = Path(work)
        output = work / "rootfs.tar"
        with tarfile.open(archive, "r|") as source, tarfile.open(output, "w|", format=tarfile.PAX_FORMAT) as target:
            for entry in source:
                stream = source.extractfile(entry) if entry.isfile() else None
                if stream is not None and is_wallpaper(entry.name):
                    image = work / ("wallpaper" + PurePosixPath(entry.name).suffix)
                    image.write_bytes(stream.read())
                    dimensions = subprocess.check_output([
                        "magick", "identify", "-ping", "-format", "%w %h", str(image)
                    ], text=True).split()
                    width, height = map(int, dimensions)
                    if width > 1920 or height > 1080:
                        scaled = work / ("scaled" + image.suffix)
                        subprocess.run([
                            "magick", str(image), "-resize", "1920x1080>",
                            "-strip", "-quality", "90", str(scaled)
                        ], check=True)
                        entry = copy.copy(entry)
                        entry.pax_headers = dict(entry.pax_headers)
                        entry.pax_headers.pop("size", None)
                        entry.size = scaled.stat().st_size
                        with scaled.open("rb") as image_stream:
                            target.addfile(entry, image_stream)
                        resized += 1
                        continue
                    with image.open("rb") as image_stream:
                        target.addfile(entry, image_stream)
                else:
                    target.addfile(entry, stream)
        os.replace(output, archive)
    print(f"[pack] Resized {resized} wallpapers to fit 1920x1080 in {archive.name}")


if __name__ == "__main__":
    for archive in sys.argv[1:]:
        optimize_archive(archive)
