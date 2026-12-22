#!/usr/bin/env python3
"""Generate artifacts, strictly validate routes, and stage _site/ for static deployment."""

import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SITE_DIR = ROOT / "_site"
STAGE_ENTRIES = [
    "index.html",
    "app.js",
    "styles.css",
    "colors.js",
    "vendor",
    "by-date",
    "generated",
]


def main():
    subprocess.run([sys.executable, str(ROOT / "scripts" / "update_tracks.py")], check=True)
    subprocess.run([sys.executable, str(ROOT / "scripts" / "validate_tracks.py")], check=True)

    if SITE_DIR.exists():
        shutil.rmtree(SITE_DIR)
    SITE_DIR.mkdir(parents=True)

    for entry in STAGE_ENTRIES:
        src = ROOT / entry
        dst = SITE_DIR / entry
        if not src.exists():
            continue
        if src.is_dir():
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)

    print(f"Staged static site into {SITE_DIR.relative_to(ROOT)}/.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
