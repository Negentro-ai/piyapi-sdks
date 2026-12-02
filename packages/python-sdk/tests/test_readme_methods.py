"""Every client call shown in the SDK's README exists, and base URLs ending in /api/v1 work.

Why (2026-11-12): PyPI ``piyapi-memory`` 0.2.0 lacked ``ask`` while the README documented it, and a base URL ending in
``/api/v1`` produced ``/api/v1/api/v1/...`` (the TypeScript SDK already stripped it).
"""

import re
from pathlib import Path

import pytest

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient
from piyapi_memory.http_client import DEFAULT_BASE_URL, normalize_base_url

README = Path(__file__).resolve().parent.parent / "README.md"
FENCE = re.compile(r"```(?:python|py)\s*\n(.*?)```", re.S)
CALL = re.compile(r"\bclient\.([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\s*\(")


def documented_calls(code: str):
    """``client.x(`` and ``client.x.y(`` calls in a code block, comments skipped."""
    no_comments = re.sub(r"#.*$", "", code, flags=re.M)
    return {f"{a}.{b}" if b else a for a, b in CALL.findall(no_comments)}


def _exists(cls, call: str) -> bool:
    first, _, second = call.partition(".")
    attr = getattr(cls, first, None)
    if not second:
        return callable(attr)
    # Sub-clients are created per instance; look for a property or attribute on the class, then its type hints.
    if attr is None:
        return False
    target = attr.fget.__annotations__.get("return") if isinstance(attr, property) else type(attr)
    return target is not None and callable(getattr(target, second, None))


def test_parses_calls_without_comments():
    code = 'client.ask("q")\nclient.create_memory(content="x")\n# client.gone()\n'
    assert documented_calls(code) == {"ask", "create_memory"}


def test_every_documented_call_exists():
    blocks = FENCE.findall(README.read_text(encoding="utf-8"))
    assert blocks, "README has no python code blocks"
    missing = sorted(
        {
            call
            for block in blocks
            for call in documented_calls(block)
            if not (_exists(PiyAPIClient, call) or _exists(AsyncPiyAPIClient, call))
        }
    )
    assert missing == [], f"README documents client calls this build lacks: {missing}"


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        (None, DEFAULT_BASE_URL),
        ("", DEFAULT_BASE_URL),
        ("https://api.piyapi.cloud", "https://api.piyapi.cloud"),
        ("https://api.piyapi.cloud/", "https://api.piyapi.cloud"),
        ("https://api.piyapi.cloud/api/v1", "https://api.piyapi.cloud"),
        ("https://api.piyapi.cloud/api/v1/", "https://api.piyapi.cloud"),
        ("  http://localhost:8000/api/v1  ", "http://localhost:8000"),
        ("http://localhost:8000/proxy/api/v1", "http://localhost:8000/proxy"),
    ],
)
def test_normalize_base_url(given, expected):
    assert normalize_base_url(given) == expected


def test_client_uses_the_normalised_base_url():
    # The async client gets the same normaliser in the media release (async_client.py is edited there).
    sync = PiyAPIClient(api_key="sk_test_x", base_url="https://api.piyapi.cloud/api/v1/")
    assert sync._http.base_url == "https://api.piyapi.cloud"
