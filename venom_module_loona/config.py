"""Read the configuration pointer supplied by the Venom deployment."""

from __future__ import annotations

import os
from pathlib import Path


def config_path() -> Path | None:
    raw = os.environ.get("LOONA_CONFIG_PATH", "").strip()
    if not raw:
        return None
    path = Path(raw).expanduser()
    if not path.is_absolute():
        raise ValueError("LOONA_CONFIG_PATH must be an absolute path in Ubuntu-Venom.")
    return path
