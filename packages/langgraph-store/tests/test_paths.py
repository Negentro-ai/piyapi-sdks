import random

import pytest
from fake_piyapi import ApiError, normalize_path

from piyapi_langgraph._paths import (
    MAX_DEPTH,
    decode_label,
    encode_label,
    encode_namespace_label,
    item_path,
    parse_item_path,
    prefix_path,
)

ODD = [
    "",
    "plain",
    "a/b",
    "a\\b",
    ".",
    "..",
    "...",
    " lead",
    "trail ",
    "   ",
    "\u3000wide\u3000",
    "inner space",
    "100%",
    "x%2ey",
    "%2F%5c",
    "~",
    "~7E",
    "~41",
    "tab\tin",
    "line\nbreak",
    "nul\x00byte",
    "del\x7f",
    "c1\x85",
    "sep\u2028par\u2029",
    "na\u00efve \u2603",
    "\U0001f600 emoji",
    "lone\ud800surrogate",
    "\ufeffbom",
    "x.json",
    ".json",
    "a?b#c&d=e",
    "*",
]


@pytest.mark.parametrize("label", ODD)
def test_key_round_trips_and_passes_server_rules(label):
    path = item_path(("ns", "inner"), label)
    assert normalize_path(path) == path  # the server keeps the path exactly as sent
    assert parse_item_path(path) == (("ns", "inner"), label)


@pytest.mark.parametrize("label", ODD)
def test_namespace_label_round_trips_and_passes_server_rules(label):
    path = item_path((label, "x"), "k")
    assert normalize_path(path) == path
    assert parse_item_path(path) == ((label, "x"), "k")


def test_readable_mapping():
    assert item_path(("users", "u1"), "prefs") == "/memories/users/u1/prefs.json"
    assert item_path(("users",), "a/b") == "/memories/users/a~2Fb.json"
    assert item_path(("users",), " x ") == "/memories/users/~20x~20.json"
    assert item_path(("users",), "~") == "/memories/users/~7E.json"
    assert item_path(("caf\u00e9",), "\u00fcber") == "/memories/caf\u00e9/\u00fcber.json"
    assert prefix_path(()) == "/memories"
    assert prefix_path(("users", "u1")) == "/memories/users/u1"


def test_directory_never_collides_with_an_item_file():
    # namespace ("a",) key "b" is the file /memories/a/b.json; a namespace label "b.json" must be another name.
    assert item_path(("a",), "b") == "/memories/a/b.json"
    assert encode_namespace_label("b.json") == "b~2Ejson"
    assert item_path(("a", "b.json"), "c") == "/memories/a/b~2Ejson/c.json"


def test_random_strings_round_trip():
    rng = random.Random(20261112)  # local generator; the global seed is untouched
    alphabet = "ab~%./\\ \t\n\x00\x7f\u00e9\u2028\u3000\ufeff\U0001f600-_:*"
    for _ in range(2000):
        label = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 12)))
        assert decode_label(encode_label(label)) == label
        path = item_path(("n",), label)
        assert normalize_path(path) == path
        assert parse_item_path(path) == (("n",), label)


def test_depth_and_length_limits_raise_before_any_request():
    item_path(tuple(f"l{i}" for i in range(MAX_DEPTH - 1)), "k")  # 15 labels + key = 16 segments: allowed
    with pytest.raises(ValueError, match="at most 15 labels"):
        item_path(tuple(f"l{i}" for i in range(MAX_DEPTH)), "k")
    with pytest.raises(ValueError, match="at most 512"):
        item_path(("ns",), "k" * 600)
    # Astral characters count twice, as the server counts UTF-16 units.
    with pytest.raises(ValueError, match="at most 512"):
        item_path(("ns",), "\U0001f600" * 250)
    assert prefix_path(tuple("x" for _ in range(MAX_DEPTH))) is None


def test_foreign_paths_are_not_items():
    assert parse_item_path("/memories/notes.md") is None
    assert parse_item_path("/memories/top.json") is None  # no namespace label
    assert parse_item_path("/memories/a/notes.txt") is None
    assert parse_item_path("/other/a/b.json") is None
    assert parse_item_path(None) is None


def test_fake_server_rules_match_the_real_ones():
    for bad in ("/memories/a/../b", "/memories/a//b", "/memories/ a", "/memories/a%2e", "/memories/a\\b", "/x"):
        with pytest.raises(ApiError):
            normalize_path(bad)
