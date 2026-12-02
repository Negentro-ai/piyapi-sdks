"""
PiyAPIStore (LangGraph BaseStore over /api/v1/memory-files) against the in-memory stand-in for the API
(packages/python-sdk/tests/fake_memory_files.py; no network). The same operations run on LangGraph's own
InMemoryStore, and the results are compared, so the adapter keeps the store contract (get, put, delete, filtered
search with offset/limit, list_namespaces with prefix/suffix/max_depth). Skips without `langgraph`.
"""

import asyncio
import importlib.util
import os
from typing import Any, List

import pytest

pytest.importorskip("langgraph")

from langgraph.store.base import BaseStore, Item, SearchItem  # noqa: E402
from langgraph.store.memory import InMemoryStore  # noqa: E402

from piyapi_memory import AsyncPiyAPIClient, PiyAPIClient  # noqa: E402
from piyapi_langchain.store import PiyAPIStore  # noqa: E402

# A source distribution carries its own copy (pyproject.toml, sdist force-include); a checkout uses the Python SDK's.
_HERE = os.path.dirname(__file__)
_FAKE = next(
    path
    for path in (
        os.path.join(_HERE, "fake_memory_files.py"),
        os.path.join(_HERE, "..", "..", "python-sdk", "tests", "fake_memory_files.py"),
    )
    if os.path.exists(path)
)
_spec = importlib.util.spec_from_file_location("fake_memory_files", _FAKE)
assert _spec and _spec.loader
_fake_module = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_fake_module)
FakeMemoryFiles = _fake_module.FakeMemoryFiles

BASE_URL = "https://api.test.piyapi.io"


def make_store(fake: Any, use_async: bool = False) -> PiyAPIStore:
    if use_async:
        client = AsyncPiyAPIClient(api_key="sk", base_url=BASE_URL, max_retries=0, transport=fake.transport())
        return PiyAPIStore(async_client=client, namespace="graph")
    client = PiyAPIClient(api_key="sk", base_url=BASE_URL, max_retries=0, transport=fake.transport())
    return PiyAPIStore(client, namespace="graph")


DATA = [
    (("users", "42", "prefs"), "drink", {"kind": "tea", "strength": 3}),
    (("users", "42", "prefs"), "food", {"kind": "curry", "strength": 5}),
    (("users", "7", "prefs"), "drink", {"kind": "coffee", "strength": 4}),
    (("users", "7", "notes"), "n1", {"text": "likes jazz", "tags": ["music"]}),
    (("docs",), "readme", {"text": "hello", "nested": {"lang": "en"}}),
    (("weird/label", "with~tilde", "ünï code"), "key with spaces/and.dots", {"ok": True}),
]


def fill(store: BaseStore) -> None:
    for ns, key, value in DATA:
        store.put(ns, key, value)


def keys(items: List[Any]) -> List[Any]:
    return sorted((it.namespace, it.key) for it in items)


def test_is_a_langgraph_store() -> None:
    assert isinstance(make_store(FakeMemoryFiles()), BaseStore)


def test_put_get_delete_round_trip() -> None:
    fake = FakeMemoryFiles()
    store = make_store(fake)
    fill(store)
    for ns, key, value in DATA:
        item = store.get(ns, key)
        assert isinstance(item, Item)
        assert (item.namespace, item.key, item.value) == (ns, key, value)
    assert store.get(("users", "42", "prefs"), "missing") is None
    store.put(("users", "42", "prefs"), "drink", {"kind": "water"})
    assert store.get(("users", "42", "prefs"), "drink").value == {"kind": "water"}
    store.delete(("users", "42", "prefs"), "drink")
    assert store.get(("users", "42", "prefs"), "drink") is None
    store.delete(("users", "42", "prefs"), "drink")  # deleting twice is fine
    # Every item is one file under /memories/langgraph in the PiyAPI namespace.
    assert all(ns == "graph" and path.startswith("/memories/langgraph/") for ns, path in fake.files)


@pytest.mark.parametrize(
    "prefix,flt,limit,offset",
    [
        (("users",), None, 10, 0),
        (("users",), {"kind": "tea"}, 10, 0),
        # (InMemoryStore raises on $gte over items without the field, so stay where every item has it.)
        (("users", "42"), {"strength": {"$gte": 4}}, 10, 0),
        (("users", "42"), {"strength": {"$lt": 5}, "kind": {"$ne": "coffee"}}, 10, 0),
        ((), {"nested": {"lang": "en"}}, 10, 0),
        ((), {"tags": ["music"]}, 10, 0),
        ((), None, 2, 1),
        (("nobody",), None, 10, 0),
    ],
)
def test_search_without_query_matches_in_memory_store(prefix: Any, flt: Any, limit: int, offset: int) -> None:
    ours, theirs = make_store(FakeMemoryFiles()), InMemoryStore()
    fill(ours)
    fill(theirs)
    got = ours.search(prefix, filter=flt, limit=100)
    want = theirs.search(prefix, filter=flt, limit=100)
    assert keys(got) == keys(want)
    assert all(isinstance(it, SearchItem) for it in got)
    page = ours.search(prefix, filter=flt, limit=limit, offset=offset)
    assert len(page) == len(want[offset : offset + limit])


def test_search_with_query_uses_piyapi_search_under_the_prefix() -> None:
    fake = FakeMemoryFiles()
    store = make_store(fake)
    fill(store)
    hits = store.search(("users",), query="jazz")
    assert [(h.namespace, h.key) for h in hits] == [(("users", "7", "notes"), "n1")]
    assert hits[0].score == 0.5
    search_req = [r for r in fake.requests if r["path"].endswith("/search")][-1]
    assert search_req["query"]["path_prefix"] == "/memories/langgraph/users"
    assert store.search(("users",), query="jazz", filter={"text": "nope"}) == []


@pytest.mark.parametrize(
    "kwargs",
    [
        {},
        {"prefix": ("users",)},
        {"suffix": ("prefs",)},
        {"prefix": ("users", "*", "prefs")},
        {"max_depth": 2},
        {"prefix": ("users",), "max_depth": 1},
        {"limit": 2, "offset": 1},
    ],
)
def test_list_namespaces_matches_in_memory_store(kwargs: Any) -> None:
    ours, theirs = make_store(FakeMemoryFiles()), InMemoryStore()
    fill(ours)
    fill(theirs)
    assert ours.list_namespaces(**kwargs) == theirs.list_namespaces(**kwargs)


def test_async_methods_with_an_async_client() -> None:
    fake = FakeMemoryFiles()
    store = make_store(fake, use_async=True)

    async def run() -> None:
        await store.aput(("a", "b"), "k", {"v": 1})
        assert (await store.aget(("a", "b"), "k")).value == {"v": 1}
        assert keys(await store.asearch(("a",))) == [(("a", "b"), "k")]
        assert await store.alist_namespaces() == [("a", "b")]
        await store.adelete(("a", "b"), "k")
        assert await store.aget(("a", "b"), "k") is None

    asyncio.run(run())
    with pytest.raises(RuntimeError):
        store.get(("a",), "k")


def test_async_methods_fall_back_to_the_sync_client_in_a_thread() -> None:
    store = make_store(FakeMemoryFiles())

    async def run() -> None:
        await store.aput(("x",), "k", {"v": 2})
        assert (await store.aget(("x",), "k")).value == {"v": 2}

    asyncio.run(run())


def test_a_file_that_is_not_an_item_is_ignored() -> None:
    fake = FakeMemoryFiles()
    store = make_store(fake)
    fill(store)
    # Other memory files in the namespace (the memory tool's, say) do not break listing or search.
    fake.files[("graph", "/memories/langgraph/users/notes.txt")] = {
        "id": "x", "path": "/memories/langgraph/users/notes.txt", "content": "jazz", "version": 1,
        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
    }
    fake.files[("graph", "/memories/langgraph/users/bad.json")] = {
        "id": "y", "path": "/memories/langgraph/users/bad.json", "content": "not json", "version": 1,
        "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
    }
    assert len(store.search(("users",), limit=100)) == 4
    assert [h.key for h in store.search(("users",), query="jazz")] == ["n1"]
