"""Emit SHA-256 and size entries for reviewed source paths in the current checkout."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ROOT_FILES = {".gitignore", "README.md", "pyproject.toml", "requirements.lock"}
REQUIRED_ASSETS = {
    "frontend/public/apple-touch-icon.png", "frontend/public/favicon.ico",
    "frontend/public/icon-192.png", "frontend/public/icon-512.png",
    "frontend/public/artwork/salt-plain.webp", "frontend/public/artwork/salt-plain-small.webp",
    "frontend/public/sw.js", "frontend/public/manifest.webmanifest",
    "scripts/model_sources.json",
}
TEXT_SUFFIXES = {".py", ".m", ".md", ".ts", ".tsx", ".css", ".js", ".html", ".json", ".svg", ".yml"}


def git_paths(*options):
    result = subprocess.check_output(["git", "ls-files", "-z", *options], cwd=ROOT)
    return {name.decode("utf-8") for name in result.split(b"\0") if name}


def approved(name: str) -> bool:
    file = Path(name)
    if name in ROOT_FILES or name in REQUIRED_ASSETS:
        return True
    if any(part.startswith(".") for part in file.parts[1:]):
        return False
    if name.startswith("frontend/src/assets/bangladesh-detail/") and name.endswith(".json.gz"):
        return True
    if name.startswith(("backend/", "frontend/src/", "scripts/", "tests/", "docs/", ".github/workflows/")):
        return file.suffix in TEXT_SUFFIXES and "fixtures/raw/" not in name
    return name in {"frontend/index.html", "frontend/package.json", "frontend/package-lock.json",
                    "frontend/tsconfig.json", "frontend/vite.config.ts", "frontend/components.json"}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-index", action="store_true",
                        help="fail when a required source file exists only in the working tree")
    strict = parser.parse_args().check_index
    indexed = git_paths("--cached")
    candidates = indexed | git_paths("--others", "--exclude-standard")
    paths = {name for name in candidates if approved(name) and (ROOT / name).is_file()}
    missing = REQUIRED_ASSETS - paths
    if missing:
        parser.error("missing required assets: " + ", ".join(sorted(missing)))
    untracked = paths - indexed
    if strict and untracked:
        parser.error("required release paths outside the Git index: " + ", ".join(sorted(untracked)))

    entries = []
    for name in sorted(paths):
        path = ROOT / name
        if path.is_symlink() or not path.resolve().is_relative_to(ROOT):
            parser.error(f"unexpected release symlink: {name}")
        data = path.read_bytes()
        entries.append({"path": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
    print(json.dumps({"files": entries, "outside_git_index": sorted(untracked)}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
