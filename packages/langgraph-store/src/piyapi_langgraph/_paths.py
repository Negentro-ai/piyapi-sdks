"""Mapping between LangGraph (namespace, key) pairs and PiyAPI memory-file paths.

An item ``(("users", "u1"), "prefs")`` lives at ``/memories/users/u1/prefs.json``: one path segment per namespace
label, then the key with ``.json`` appended.

PiyAPI refuses some paths (src/services/memoryFiles/paths.ts): control characters, backslashes, the encoded
traversal sequences ``%2e`` ``%2f`` ``%5c``, ``.`` and ``..`` segments, empty segments, segments that start or end
with whitespace, more than 512 characters, more than 16 segments below /memories. Labels and keys are escaped so
any string maps to an accepted path, and back:

- ``~`` (the escape character), ``/``, ``\\``, ``%``, control characters (U+0000-U+001F, U+007F-U+009F), U+2028,
  U+2029 and lone surrogates become ``~XX`` per UTF-8 byte (upper-case hex): ``a/b`` -> ``a~2Fb``;
- whitespace at the start or end of a label or key is escaped the same way: ``" x"`` -> ``~20x``;
- a namespace label that is ``.`` or ``..`` has its dots escaped (``~2E``), and an empty label is a lone ``~``;
- a namespace label ending in ``.json`` has that dot escaped, so a directory never has the name of an item file.

Everything else, including non-ASCII letters, is kept as written, so paths stay readable in the dashboard and in
Anthropic's memory tool.
"""

from __future__ import annotations

import re
from collections.abc import Sequence

MEMORY_ROOT = "/memories"
FILE_SUFFIX = ".json"
# Limits from src/config/memoryFiles.ts. The length is counted in UTF-16 code units, as the server counts it.
MAX_PATH_CHARS = 512
MAX_DEPTH = 16

# Characters String.prototype.trim() removes (the server's leading/trailing whitespace check).
_JS_WHITESPACE = frozenset(
    "\t\n\x0b\x0c\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_ALWAYS_ESCAPED = frozenset("~/\\%\u2028\u2029")
_ESCAPED_RUN = re.compile(r"(?:~[0-9A-Fa-f]{2})+")


def _needs_escape(ch: str) -> bool:
    code = ord(ch)
    return (
        ch in _ALWAYS_ESCAPED
        or code < 0x20
        or 0x7F <= code <= 0x9F
        or 0xD800 <= code <= 0xDFFF  # lone surrogate: not storable as text
    )


def _escape(ch: str) -> str:
    return "".join(f"~{b:02X}" for b in ch.encode("utf-8", "surrogatepass"))


def encode_label(label: str) -> str:
    """Escape one label or key (see the module docstring)."""
    start, end = 0, len(label)
    while start < end and label[start] in _JS_WHITESPACE:
        start += 1
    while end > start and label[end - 1] in _JS_WHITESPACE:
        end -= 1
    return "".join(_escape(ch) if (i < start or i >= end or _needs_escape(ch)) else ch for i, ch in enumerate(label))


def encode_namespace_label(label: str) -> str:
    """One namespace label as a directory name."""
    if label == "":
        return "~"
    encoded = encode_label(label)
    if encoded in (".", ".."):
        return encoded.replace(".", "~2E")
    if encoded.endswith(FILE_SUFFIX):
        return encoded[: -len(FILE_SUFFIX)] + "~2E" + FILE_SUFFIX[1:]
    return encoded


def decode_label(segment: str) -> str:
    """The label or key a path segment stands for (the inverse of the encoders above)."""
    if segment == "~":
        return ""

    def _unescape(match: re.Match[str]) -> str:
        raw = bytes.fromhex(match.group(0).replace("~", ""))
        try:
            return raw.decode("utf-8", "surrogatepass")
        except UnicodeDecodeError:
            return match.group(0)  # not written by this mapping: keep as is

    return _ESCAPED_RUN.sub(_unescape, segment)


def js_length(text: str) -> int:
    """Length in UTF-16 code units (JavaScript's String.length)."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _join(segments: Sequence[str]) -> str:
    return MEMORY_ROOT + "".join("/" + s for s in segments)


def item_path(namespace: Sequence[str], key: str) -> str:
    """The file path of an item; raises ValueError when it would break the server's depth or length limit."""
    segments = [encode_namespace_label(label) for label in namespace]
    segments.append(encode_label(key) + FILE_SUFFIX)
    if len(segments) > MAX_DEPTH:
        raise ValueError(
            f"Namespace {tuple(namespace)!r} is {len(namespace)} labels deep; PiyAPI memory files allow at most "
            f"{MAX_DEPTH - 1} labels plus the key."
        )
    path = _join(segments)
    if js_length(path) > MAX_PATH_CHARS:
        raise ValueError(
            f"The memory-file path for namespace {tuple(namespace)!r} and key {key!r} is {js_length(path)} "
            f"characters after escaping; PiyAPI allows at most {MAX_PATH_CHARS}."
        )
    return path


def prefix_path(namespace_prefix: Sequence[str]) -> str | None:
    """The directory path of a namespace prefix, or None when no item could live under it (too deep or long)."""
    if not namespace_prefix:
        return MEMORY_ROOT
    if len(namespace_prefix) >= MAX_DEPTH:
        return None
    path = _join([encode_namespace_label(label) for label in namespace_prefix])
    # An item below needs at least "/<key>.json" more.
    if js_length(path) + 1 + len(FILE_SUFFIX) > MAX_PATH_CHARS:
        return None
    return path


def parse_item_path(path: object) -> tuple[tuple[str, ...], str] | None:
    """``(namespace, key)`` for a path this mapping produces, else None (files written by other tools)."""
    if not isinstance(path, str) or not path.startswith(MEMORY_ROOT + "/"):
        return None
    segments = path[len(MEMORY_ROOT) + 1 :].split("/")
    if len(segments) < 2 or not segments[-1].endswith(FILE_SUFFIX) or "" in segments:
        return None
    key = decode_label(segments[-1][: -len(FILE_SUFFIX)])
    return tuple(decode_label(s) for s in segments[:-1]), key
