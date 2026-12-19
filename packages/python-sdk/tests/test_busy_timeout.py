"""
A busy server's refusals are resent for up to busy_timeout (60 s), not just max_retries times (REL-33, 19 Dec 2026).
The sync client, the async client and both answer streams; the waits are recorded, not slept. Reply bodies as
src/middleware/overloadGuard.middleware.ts sends them.
"""

import asyncio
from typing import Any, Callable, Dict, List
from unittest.mock import patch

import httpx
import pytest

from piyapi_memory._retry import ResendPlan
from piyapi_memory.async_client import AsyncPiyAPIClient
from piyapi_memory.client import PiyAPIClient
from piyapi_memory.exceptions import PiyAPIError, ServerError, ServiceBusyError

MEMORY = {"id": "m1", "content": "hi", "created_at": "2026-10-19T00:00:00Z", "updated_at": "2026-10-19T00:00:00Z"}


def refusal(error: str, retry_after: int) -> httpx.Response:
    body = {"error": error, "message": "The server is at capacity.", "statusCode": 503, "retryAfter": retry_after}
    return httpx.Response(503, json=body, headers={"Retry-After": str(retry_after)})


BUSY = refusal("SERVER_BUSY", 2)
QUEUE_FULL = refusal("EMBEDDING_QUEUE_FULL", 30)
BAD_GATEWAY = httpx.Response(502, json={"error": "BAD_GATEWAY", "message": "x"})
CREATED = httpx.Response(201, json={"memory": MEMORY})
FOUND = httpx.Response(200, json={"memory": MEMORY})
ANSWER = httpx.Response(200, json={"answer": "Lisbon", "sources": []})


class World:
    """A server playing one reply per request (the last one repeating) and a clock the SDK's waits move on."""

    def __init__(self, *replies: httpx.Response) -> None:
        self.replies = replies
        self.sent = 0
        self.waits: List[float] = []

    def __call__(self, _request: httpx.Request) -> httpx.Response:
        r = self.replies[min(self.sent, len(self.replies) - 1)]
        self.sent += 1
        return httpx.Response(r.status_code, content=r.content, headers=r.headers)

    def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)

    def now(self) -> float:
        return 1000.0 + sum(self.waits)


def run_sync(world: World, call: Callable[[Any], Any], **config: Any) -> Any:
    client = PiyAPIClient(
        api_key="pk_test", base_url="http://api.test", transport=httpx.MockTransport(world), **config
    )
    return call(client)


def run_async(world: World, call: Callable[[Any], Any], **config: Any) -> Any:
    async def main() -> Any:
        client = AsyncPiyAPIClient(
            api_key="pk_test", base_url="http://api.test", transport=httpx.MockTransport(world), **config
        )
        return await call(client)

    return asyncio.run(main())


@pytest.fixture(params=[run_sync, run_async], ids=["sync", "async"])
def play(request: pytest.FixtureRequest):
    """Runs one call in either client, its waits recorded and its clock moved on by them."""
    real_sleep = asyncio.sleep

    def go(world: World, call: Callable[[Any], Any], **config: Any) -> Any:
        async def async_sleep(seconds: float) -> None:
            world.sleep(seconds)
            await real_sleep(0)

        with patch("piyapi_memory.http_client.time.sleep", world.sleep), patch(
            "piyapi_memory.async_client.asyncio.sleep", async_sleep
        ), patch("piyapi_memory._retry.time.monotonic", world.now):
            return request.param(world, call, **config)

    return go


def create(client: Any) -> Any:
    return client.create_memory("hi")


def test_a_memory_is_stored_after_twelve_refusals_in_a_row(play: Any):
    world = World(*[BUSY] * 12, CREATED)
    assert play(world, create).id == "m1"
    assert world.sent == 13 and sum(world.waits) <= 60


def test_the_refusal_comes_back_once_the_minute_is_used_up(play: Any):
    world = World(BUSY)
    with pytest.raises(ServiceBusyError) as caught:
        play(world, create)
    assert caught.value.error_code == "SERVER_BUSY" and caught.value.retry_after == 2
    assert 55 < sum(world.waits) <= 60 and world.sent > 14


def test_never_back_before_retry_after_nor_in_step_with_other_clients(play: Any):
    waits: List[float] = []
    for _ in range(20):
        world = World(BUSY, CREATED)
        play(world, create)
        waits += world.waits
    assert len(waits) == 20 and min(waits) >= 2.0 and max(waits) <= 4.0 and len(set(waits)) > 10


def test_max_retries_resends_are_made_even_when_their_waits_pass_the_minute(play: Any):
    world = World(QUEUE_FULL)
    with pytest.raises(ServiceBusyError):
        play(world, create)
    assert world.sent == 4


@pytest.mark.parametrize(
    "config,attempts",
    [
        ({"busy_timeout": 0}, 4),
        ({"busy_timeout": 0, "max_retries": 1}, 2),
        ({"max_retries": 0}, 1),
        ({"max_retries": 0, "busy_timeout": 60}, 1),
        ({"busy_timeout": -5}, 4),
    ],
)
def test_how_often_a_refused_request_is_sent(play: Any, config: Dict[str, Any], attempts: int):
    world = World(BUSY)
    with pytest.raises(ServiceBusyError):
        play(world, create, **config)
    assert world.sent == attempts


def test_a_shorter_busy_timeout(play: Any):
    world = World(BUSY)
    with pytest.raises(ServiceBusyError):
        play(world, lambda c: c.get_memory("m1"), busy_timeout=20)
    assert 15 < sum(world.waits) <= 20 and world.sent > 4


def test_refusals_are_counted_apart_from_other_failures(play: Any):
    world = World(*[BUSY] * 5, *[BAD_GATEWAY] * 3, FOUND)
    assert play(world, lambda c: c.get_memory("m1")).id == "m1"
    assert world.sent == 9
    world = World(*[BUSY] * 5, BAD_GATEWAY)
    with pytest.raises(ServerError):
        play(world, lambda c: c.get_memory("m1"))
    assert world.sent == 9


def test_a_paid_answer_is_resent_only_while_it_is_refused(play: Any):
    world = World(*[BUSY] * 6, BAD_GATEWAY)
    with pytest.raises(PiyAPIError) as caught:
        play(world, lambda c: c.ask("q"))
    assert caught.value.status_code == 502 and world.sent == 7


def test_an_answer_stream_is_opened_under_the_same_rules(play: Any):
    def sync_read(client: Any) -> Any:
        return list(client.ask_stream("q"))

    async def async_read(client: Any) -> Any:
        return [event async for event in client.ask_stream("q")]

    def read(client: Any) -> Any:
        return async_read(client) if isinstance(client, AsyncPiyAPIClient) else sync_read(client)

    world = World(*[BUSY] * 8, ANSWER)
    assert play(world, read)[-1]["answer"] == "Lisbon"
    assert world.sent == 9


def test_the_allowance_ends_even_where_the_clock_stands_still():
    plan = ResendPlan(max_retries=3)
    refused = ServiceBusyError("busy", retry_after=2, response_body={"error": "SERVER_BUSY"})
    waits = 0
    while plan.next_delay(refused, False) is not None and waits < 1000:
        waits += 1
    assert 14 < waits <= 30


def test_busy_timeout_must_be_a_number():
    with pytest.raises(ValueError):
        PiyAPIClient(api_key="pk_test", busy_timeout=float("nan"))
