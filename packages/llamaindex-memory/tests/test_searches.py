"""Earlier user messages and extra searches: what the block sends with a question."""

import asyncio
import importlib.util
import logging
from pathlib import Path
from typing import ClassVar

import pytest
from llama_index.core.llms import MockLLM
from llama_index.core.memory import Memory
from test_memory_block import EMOJI, FakeAPI, api, make_block, msg  # noqa: F401 - api is a fixture

from piyapi_llamaindex import write_searches
from piyapi_llamaindex.searches import clean_searches, parse_searches, searches_prompt

ASK = "/api/v1/ask"
CHAT = [
    msg("user", "I booked the dentist for Friday."),
    msg("assistant", "Good, I will keep that in mind."),
    msg("user", "When was that?"),
]


# ---- earlier user messages --------------------------------------------------------------------------------------


async def test_the_users_earlier_messages_go_along_never_the_assistants(api: FakeAPI):  # noqa: F811
    await make_block(api).aget(CHAT)
    assert api.bodies(ASK) == [
        {
            "query": "When was that?",
            "namespace": "llama-test",
            "returnContextOnly": True,
            "history": [{"role": "user", "content": "I booked the dentist for Friday."}],
            "historyInPrompt": "never",
        }
    ]


@pytest.mark.parametrize(
    ("kwargs", "expect"),
    [({}, ["5", "6", "7"]), ({"history_messages": 1}, ["7"]), ({"history_messages": 6}, list("234567"))],
)
async def test_the_newest_three_by_default_oldest_first(api: FakeAPI, kwargs, expect):  # noqa: F811
    await make_block(api, **kwargs).aget([msg("user", t) for t in "12345678"])
    assert [turn["content"] for turn in api.bodies(ASK)[0]["history"]] == expect


async def test_nothing_goes_along_when_there_is_nothing_or_it_is_turned_off(api: FakeAPI):  # noqa: F811
    await make_block(api).aget([msg("user", "  "), msg("assistant", "Hello"), msg("user", "When was that?")])
    await make_block(api, history_messages=0).aget(CHAT)
    assert [("history" in b, "historyInPrompt" in b) for b in api.bodies(ASK)] == [(False, False)] * 2


async def test_a_long_earlier_message_is_cut_without_half_a_character(api: FakeAPI):  # noqa: F811
    await make_block(api).aget([msg("user", "x" * 1999 + EMOJI * 9), msg("user", "Why?")])
    assert api.bodies(ASK)[0]["history"] == [{"role": "user", "content": "x" * 1999}]


def test_history_messages_outside_the_range_is_refused(api: FakeAPI):  # noqa: F811
    for bad in (-1, 7):
        with pytest.raises(ValueError):
            make_block(api, history_messages=bad)


# ---- extra searches ---------------------------------------------------------------------------------------------


async def test_searches_go_with_the_question_and_are_reported(api: FakeAPI):  # noqa: F811
    asked, seen = [], []

    def searches(query, history):
        asked.append((query, history))
        return ["dentist appointment", "health plans"]

    block = make_block(api, also_search=searches, on_lookup=seen.append)
    await block.aget(CHAT)
    assert api.bodies(ASK)[0]["alsoSearch"] == ["dentist appointment", "health plans"]
    assert seen[0]["also_search"] == ["dentist appointment", "health plans"]
    assert asked == [("When was that?", ["I booked the dentist for Friday."])]


async def test_one_model_call_for_all_steps_of_a_question(api: FakeAPI):  # noqa: F811
    calls = 0

    async def searches(query, history):
        nonlocal calls
        calls += 1
        return [f"search {calls}"]

    block = make_block(api, also_search=searches)
    await block.aget(CHAT)
    await block.aget([*CHAT, msg("assistant", "Let me look."), msg("tool", "calendar: empty")])
    assert calls == 1
    # The same words in another chat are another question.
    await block.aget([msg("user", "The invoice went out in March."), msg("user", "When was that?")])
    assert [b["alsoSearch"] for b in api.bodies(ASK)] == [["search 1"], ["search 1"], ["search 2"]]


async def _hangs(_query, _history):
    await asyncio.sleep(60)


async def _fails(_query, _history):
    raise RuntimeError("overloaded")


@pytest.mark.parametrize("fail_open", [True, False])
@pytest.mark.parametrize("searches", [_hangs, _fails, lambda _query: ["wrong signature"]])
async def test_a_failing_function_costs_only_the_searches(api: FakeAPI, caplog, searches, fail_open):  # noqa: F811
    block = make_block(api, also_search=searches, timeout=0.2, fail_open=fail_open)
    with caplog.at_level(logging.WARNING, logger="piyapi_llamaindex"):
        assert await block.aget(CHAT) == "[2026-11-01] User prefers window seats."
    assert "alsoSearch" not in api.bodies(ASK)[0]
    assert "also_search failed" in caplog.text


@pytest.mark.parametrize("nothing", [None, [], ["", "  ", "WHEN was that?", 7], 5, {}])
async def test_nothing_useful_sends_no_searches(api: FakeAPI, caplog, nothing):  # noqa: F811
    with caplog.at_level(logging.WARNING, logger="piyapi_llamaindex"):
        await make_block(api, also_search=lambda _q, _h: nothing).aget(CHAT)
    assert "alsoSearch" not in api.bodies(ASK)[0]
    assert caplog.text == ""


async def test_the_function_is_never_shown_or_dumped(api: FakeAPI):  # noqa: F811
    block = make_block(api, also_search=_fails)
    assert "also_search" not in block.model_dump()
    assert "_fails" not in repr(block)


# ---- write_searches ---------------------------------------------------------------------------------------------


class RecordingLLM(MockLLM):
    """Answers three searches and keeps the prompts."""

    prompts: ClassVar[list[str]] = []

    async def acomplete(self, prompt, **kwargs):
        self.prompts.append(prompt)
        return await super().acomplete('1. dentist appointment\n2. "friday plans"\n3. Dentist appointment')


async def test_inside_memory_a_llm_writes_the_searches(api: FakeAPI):  # noqa: F811
    llm = RecordingLLM()
    llm.prompts.clear()
    block = make_block(api, also_search=write_searches(llm))
    memory = Memory.from_defaults(session_id="s1", token_limit=30000, memory_blocks=[block])
    for message in CHAT:
        await memory.aput(message)
    await memory.aget()
    body = api.bodies(ASK)[0]
    assert body["alsoSearch"] == ["dentist appointment", "friday plans"]
    assert body["history"] == [{"role": "user", "content": "I booked the dentist for Friday."}]
    assert llm.prompts == [searches_prompt("When was that?", ["I booked the dentist for Friday."])]


def test_the_prompt_and_the_reading_are_those_of_the_python_sdk():
    sdk_src = Path(__file__).resolve().parents[2] / "python-sdk" / "src" / "piyapi_memory" / "searches_first.py"
    if not sdk_src.exists():
        pytest.skip("the Python SDK's source is not next to this package")
    spec = importlib.util.spec_from_file_location("sdk_searches_first", sdk_src)
    sdk = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sdk)
    long = "Which of the two flats we looked at in June had the better light?"
    for query in (long, "When was that?", 'Pay {this} "now"'):
        assert searches_prompt(query) == sdk.searches_prompt(query)
    assert searches_prompt(long, ["Hello"]) == sdk.searches_prompt(long)
    for reply in (
        'Here are three queries:\n1. home city\n2) "recent move"\n- home CITY\n\n• a\n* b\n```\nc',
        "x" * 299 + EMOJI,
        "",
        "one\r\ntwo\r\nthree\r\nfour\r\nfive",
    ):
        assert parse_searches(reply) == sdk.parse_searches(reply)


def test_a_short_question_takes_the_message_before_it_along():
    prompt = searches_prompt("When was that?", ["older", " I booked the dentist. "])
    assert 'Earlier in this chat they said:\n\n"I booked the dentist."' in prompt
    assert "older" not in prompt
    assert 'They now ask:\n\n"When was that?"' in prompt


def test_clean_searches_keeps_what_the_server_takes():
    assert clean_searches([" a ", "A", "b", "The Question", "c", "d", "e"], "the question") == ["a", "b", "c", "d"]
    assert clean_searches(["x" * 299 + EMOJI], "q") == ["x" * 299]
    assert clean_searches("one search", "q") == ["one search"]
