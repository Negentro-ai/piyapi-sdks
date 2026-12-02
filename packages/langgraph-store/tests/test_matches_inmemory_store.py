"""Differential check: PiyAPIStore (on the fake memory-files server) answers like LangGraph's own InMemoryStore.

The installed langgraph ships no store conformance suite (langgraph-checkpoint-conformance covers checkpointers
only), so the same ops run against both stores and the answers are compared. Search without a query is compared
as a set: InMemoryStore returns insertion order, PiyAPIStore newest first. Search with a query is not compared:
InMemoryStore needs an embedding index and PiyAPI ranks server-side.
"""

import random

import pytest
from fake_piyapi import API_KEY, FakePiyAPI
from langgraph.store.memory import InMemoryStore

from piyapi_langgraph import PiyAPIStore

NAMESPACES = [
    ("users",),
    ("users", "u1"),
    ("users", "u1", "prefs"),
    ("users", "u2"),
    ("users", "u2", "prefs"),
    ("teams", "t1"),
    ("teams", "t1", "users", "u1"),
    ("odd", "sp ace", "per%cent", "sl/ash", "~tilde"),
]
KEYS = ["a", "b", "x/y", " lead", "..", "\U0001f600", "k.json"]
FILTERS = [
    None,
    {"kind": "food"},
    {"stars": {"$gte": 3}},
    {"kind": "tool", "stars": {"$lt": 4}},
    {"meta": {"lang": "en"}},
]
PREFIXES = [(), ("users",), ("users", "u1"), ("teams",), ("odd",), ("missing",)]
LIST_ARGS = [
    {},
    {"prefix": ("users",)},
    {"prefix": ("users",), "max_depth": 2},
    {"prefix": ("users", "*", "prefs")},
    {"suffix": ("prefs",)},
    {"suffix": ("*", "u1")},
    {"prefix": ("teams",), "suffix": ("u1",)},
    {"max_depth": 1},
    {"max_depth": 3, "limit": 3, "offset": 1},
    {"limit": 2},
    {"offset": 5},
]


def _ops(rng):
    ops = []
    for ns in NAMESPACES:
        for key in KEYS:
            if rng.random() < 0.6:
                value = {
                    "kind": rng.choice(["food", "tool", "note"]),
                    "stars": rng.randint(1, 5),
                    "meta": {"lang": rng.choice(["en", "fr"])},
                    "key": key,
                }
                ops.append(("put", ns, key, value))
    for _ in range(15):  # overwrites and deletes, including deletes of missing items
        ns, key = rng.choice(NAMESPACES), rng.choice(KEYS)
        ops.append(("put", ns, key, None if rng.random() < 0.5 else {"kind": "note", "stars": 2, "meta": {}}))
    return ops


def _apply(store, ops):
    for _, ns, key, value in ops:
        if value is None:
            store.delete(ns, key)
        else:
            store.put(ns, key, value)


def _as_set(items):
    return sorted((i.namespace, i.key, repr(sorted(i.value.items()))) for i in items)


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_answers_match_inmemory_store(seed):
    rng = random.Random(seed)
    ops = _ops(rng)
    reference = InMemoryStore()
    server = FakePiyAPI()
    store = PiyAPIStore(api_key=API_KEY, base_url="https://api.test", namespace="diff", transport=server.transport)
    _apply(reference, ops)
    _apply(store, ops)

    for ns in NAMESPACES:
        for key in KEYS + ["never"]:
            want, got = reference.get(ns, key), store.get(ns, key)
            assert (want is None) == (got is None), (ns, key)
            if want is not None:
                assert (got.value, got.key, got.namespace) == (want.value, want.key, want.namespace)

    for prefix in PREFIXES:
        for flt in FILTERS:
            want = reference.search(prefix, filter=flt, limit=1000)
            got = store.search(prefix, filter=flt, limit=1000)
            assert _as_set(got) == _as_set(want), (prefix, flt)
            assert len(store.search(prefix, filter=flt, limit=3, offset=2)) == len(want[2:5])

    for kwargs in LIST_ARGS:
        assert store.list_namespaces(**kwargs) == reference.list_namespaces(**kwargs), kwargs
    store.close()


async def test_async_answers_match_inmemory_store():
    ops = _ops(random.Random(7))
    reference = InMemoryStore()
    server = FakePiyAPI()
    store = PiyAPIStore(
        api_key=API_KEY, base_url="https://api.test", namespace="diff", async_transport=server.transport
    )
    for _, ns, key, value in ops:
        if value is None:
            await reference.adelete(ns, key)
            await store.adelete(ns, key)
        else:
            await reference.aput(ns, key, value)
            await store.aput(ns, key, value)
    for prefix in PREFIXES:
        assert _as_set(await store.asearch(prefix, limit=1000)) == _as_set(await reference.asearch(prefix, limit=1000))
    for kwargs in LIST_ARGS:
        assert await store.alist_namespaces(**kwargs) == await reference.alist_namespaces(**kwargs), kwargs
    await store.aclose()
