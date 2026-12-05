"""Settings loaded from .env, real environment variables and explicit overrides.

smolagents final_answer_checks (verified against installed smolagents 1.26.0,
agents.py `MultiStepAgent._validate_final_answer`):
  * Each check is called as `check(final_answer, memory, agent=self)`, i.e.
    `(final_answer, memory, agent=...)` -- `agent` is passed as a keyword.
    Checks must accept `agent` (or **kwargs).
  * Checks run in list order, only when a step produced a final answer.
  * Return False (or any falsy value): the `assert` fails with an EMPTY message,
    so the agent sees only "Check <name> failed with error: " -- no reason.
  * Raise an exception: it is caught and re-raised as
    AgentError(f"Check {name} failed with error: {e}"), so the exception's
    message text IS preserved.
  * Either way the AgentError is stored as `action_step.error`; the step is not
    marked final and the run continues. ActionStep.to_messages() puts
    "Error:\\n<str(error)>\\nNow let's retry..." into the next model input.
    So to give the agent a reason, RAISE with a descriptive message
    (do not return False).
  * Exception: AgentGenerationError propagates and aborts the run; checks
    should not raise that.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, fields
from pathlib import Path

from dotenv import load_dotenv

DEFAULT_ENV_FILE = Path(__file__).resolve().parents[2] / ".env"
DEFAULT_MANUALS_DIR = Path(__file__).resolve().parents[4] / "manuals"  # <repo>/manuals
VALID_PROVIDERS = {"serpapi", "keenable", "keenable+fetch"}


@dataclass(frozen=True)
class Settings:
    agent_model: str
    judge_model: str
    search_provider: str
    openai_api_key: str | None
    serpapi_api_key: str | None
    keenable_api_key: str | None
    icecat_api_token: str | None
    icecat_content_token: str | None
    langsmith_api_key: str | None
    langsmith_project: str
    langsmith_endpoint: str
    manuals_dir: Path

    def __repr__(self) -> str:
        parts = []
        for f in fields(self):
            v = getattr(self, f.name)
            if f.name.endswith(("_key", "_token")) and v is not None:
                v = "***"
            parts.append(f"{f.name}={v!r}")
        return f"Settings({', '.join(parts)})"


_ENV = {
    "agent_model": ("MANUAL_FINDER_AGENT_MODEL", "gpt-5-mini"),
    "judge_model": ("MANUAL_FINDER_JUDGE_MODEL", "gpt-5-mini"),
    "search_provider": ("MANUAL_FINDER_SEARCH_PROVIDER", "serpapi"),
    "openai_api_key": ("OPENAI_API_KEY", None),
    "serpapi_api_key": ("SERPAPI_API_KEY", None),
    "keenable_api_key": ("KEENABLE_API_KEY", None),
    "icecat_api_token": ("ICECAT_API_TOKEN", None),
    "icecat_content_token": ("ICECAT_CONTENT_TOKEN", None),
    "langsmith_api_key": ("LANGSMITH_API_KEY", None),
    "langsmith_project": ("LANGSMITH_PROJECT", "manual-finder"),
    "langsmith_endpoint": ("LANGSMITH_ENDPOINT", "https://api.smith.langchain.com"),
    "manuals_dir": ("MANUAL_FINDER_MANUALS_DIR", str(DEFAULT_MANUALS_DIR)),
}


def load_settings(env_file: Path | None = None, **overrides: str | None) -> Settings:
    """Precedence: overrides > real environment > env file > defaults."""
    load_dotenv(env_file if env_file is not None else Path(".env"), override=False)
    values: dict[str, str | None] = {}
    for name, (var, default) in _ENV.items():
        values[name] = os.environ.get(var) or default
    for name, v in overrides.items():
        if name not in _ENV:
            raise ValueError(f"unknown setting: {name}")
        if v is not None:
            values[name] = v
    if values["search_provider"] not in VALID_PROVIDERS:
        raise ValueError(
            f"search_provider must be one of {sorted(VALID_PROVIDERS)}, got {values['search_provider']!r}"
        )
    values["manuals_dir"] = Path(values["manuals_dir"])  # type: ignore[arg-type]
    return Settings(**values)  # type: ignore[arg-type]
