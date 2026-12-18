#!/usr/bin/env python3
"""Generate fs.json, the read-only file tree behind the terminal's ls/cd/cat/tree.

Reuses gen-sitemap.py's git lastmod helper. Enumerates Git-tracked and
untracked non-ignored files (falling back to a filesystem walk), so local-only
ignored sources never appear in the public terminal tree. Skips dot folders
(.git, .github), scripts/, archive/, tools/, node_modules/, fs.json itself,
the IndexNow key file (<32-hex>.txt at the site root), and binaries over 512 KiB.
Format: {"v":1,"root":{"t":"d","c":{"name":{"t":"f","s":bytes,"m":"ISO time"},...}}}
"""
import datetime as dt
import importlib.util
import json
import os
import re
import subprocess
import sys

sys.dont_write_bytecode = True  # importing gen-sitemap.py must not leave __pycache__ in the repo
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_spec = importlib.util.spec_from_file_location("gen_sitemap", os.path.join(ROOT, "scripts", "gen-sitemap.py"))
gen_sitemap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gen_sitemap)

SKIP_DIRS = {"scripts", "archive", "node_modules", "tools"}
SKIP_FILES = {"fs.json"}
# IndexNow verification file at the site root (public, but not site content)
INDEXNOW_KEY_RE = re.compile(r"^[0-9a-f]{32}\.txt$")
TEXT_EXT = {".md", ".txt", ".html", ".xml", ".css", ".js", ".json", ".yml", ".svg"}
MAX_BINARY = 512 * 1024


def git_files():
    try:
        result = subprocess.run(
            ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            cwd=ROOT,
            capture_output=True,
            check=True,
        )
        return sorted(rel for rel in result.stdout.decode("utf-8").split("\0") if rel)
    except (OSError, subprocess.CalledProcessError, UnicodeDecodeError):
        return None


def walk_files():
    files = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        rel_dir = os.path.relpath(dirpath, ROOT)
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS)
        for name in sorted(filenames):
            if name.startswith("."):
                continue
            files.append(os.path.normpath(os.path.join(rel_dir, name)).replace(os.sep, "/"))
    return sorted(files)


def build():
    root = {"t": "d", "c": {}}
    skipped = []
    files = git_files()
    if files is None:
        files = walk_files()
    for rel in files:
        parts = rel.split("/")
        if any(part.startswith(".") for part in parts):
            continue
        if any(part in SKIP_DIRS for part in parts[:-1]):
            continue
        if len(parts) == 1 and (parts[0] in SKIP_FILES or INDEXNOW_KEY_RE.match(parts[0])):
            continue
        abs_path = os.path.join(ROOT, *parts)
        if not os.path.isfile(abs_path):
            continue
        size = os.path.getsize(abs_path)
        if os.path.splitext(parts[-1])[1].lower() not in TEXT_EXT and size > MAX_BINARY:
            skipped.append((rel, size))
            continue
        node = root
        for part in parts[:-1]:
            node = node["c"].setdefault(part, {"t": "d", "c": {}})
        entry = {"t": "f", "s": size}
        mtime = gen_sitemap.lastmod(rel)
        if mtime:
            entry["m"] = mtime
        node["c"][parts[-1]] = entry
    prune(root)
    return root, skipped


def prune(node):
    """Drop empty directories; a directory's mtime is its newest child's."""
    for name in list(node["c"]):
        child = node["c"][name]
        if child["t"] == "d":
            prune(child)
            if not child["c"]:
                del node["c"][name]
    times = [child["m"] for child in node["c"].values() if child.get("m")]
    if times:
        node["m"] = max(times, key=lambda value: dt.datetime.fromisoformat(value))


def main():
    root, skipped = build()
    data = json.dumps({"v": 1, "root": root}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    with open(os.path.join(ROOT, "fs.json"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(data + "\n")
    print(f"fs.json: {len(data) + 1} bytes", file=sys.stderr)
    for rel, size in skipped:
        print(f"  skipped {rel} ({size} bytes binary)", file=sys.stderr)


if __name__ == "__main__":
    main()
