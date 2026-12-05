"""Icecat owner-manual lookup, loaded from the repo's scripts/ directory."""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from types import ModuleType

from manual_finder.config import Settings

_SCRIPT = Path(__file__).resolve().parents[4] / "scripts" / "icecat_appliance_lookup.py"


_cache: dict[Path, ModuleType | None] = {}


def _load() -> ModuleType | None:
    if _SCRIPT not in _cache:
        _cache[_SCRIPT] = _load_uncached()
    return _cache[_SCRIPT]


def _load_uncached() -> ModuleType | None:
    if not _SCRIPT.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location("icecat_appliance_lookup", _SCRIPT)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        # dataclasses look the module up in sys.modules while the script executes.
        sys.modules[spec.name] = mod
        try:
            spec.loader.exec_module(mod)
        except BaseException:
            sys.modules.pop(spec.name, None)
            raise
        return mod
    except Exception as exc:  # noqa: BLE001 - optional integration
        print(f"icecat: script failed to load ({type(exc).__name__})", file=sys.stderr)
        return None


def try_icecat(brand: str, model: str, run_dir: Path, settings: Settings) -> Path | None:
    if not (settings.icecat_api_token and settings.icecat_content_token):
        return None
    mod = _load()
    if mod is None:
        return None
    # The script reads its tokens from the environment; set them only around the call.
    env = {
        "ICECAT_API_TOKEN": settings.icecat_api_token,
        "ICECAT_CONTENT_TOKEN": settings.icecat_content_token,
    }
    previous = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        dest = run_dir / "icecat"
        outcome = mod.resolve_owner_manual(
            brand, model, dest, log_path=run_dir / "icecat.jsonl"
        )
    except Exception:  # noqa: BLE001
        return None
    finally:
        for k, v in previous.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    if outcome.destination and Path(outcome.destination).is_file():
        return Path(outcome.destination)
    return None


def support_url(brand: str, model: str) -> str:
    mod = _load()
    if mod is not None:
        try:
            return mod.manufacturer_support_url(brand, model)
        except Exception:  # noqa: BLE001
            pass
    from urllib.parse import quote

    return "https://www.google.com/search?q=" + quote(f'{brand.strip()} "{model.strip()}" owner manual')
