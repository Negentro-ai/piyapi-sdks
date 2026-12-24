"""Extra searches for a question, in other words than the user's (``also_search`` on ``PiyAPIMemoryBlock``).

A request often depends on something it does not name, so no search with its own words finds it. A model can guess what
is missing from the question alone, before it sees any memory. The prompt and the reading of the reply are those of
``piyapi_memory.searches_first`` in the PiyAPI Python SDK, whose gain was measured.
"""

import re
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

# Searches the server takes per request, and the characters (UTF-16 units) it takes per search.
MAX_ALSO_SEARCH = 4
MAX_ALSO_SEARCH_CHARS = 300
# A question of up to this many words may only make sense with the message before it ("When was that?").
SHORT_QUESTION_WORDS = 8

_PROMPT = """You can search a person's past conversations with an assistant. {earlier}They now ask:

"{request}"

Write three short search queries, in other words than the question, that would find things they said earlier which you \
would need in order to answer them well: facts about them, their work, possessions, plans or tastes, or the events the \
question is about. One per line, no numbering, nothing else."""


def head_utf16(text: str, limit: int) -> str:
    """The start of ``text``, at most ``limit`` UTF-16 units (JavaScript's String.length), no character cut in two."""
    return text.encode("utf-16-le", "ignore")[: 2 * limit].decode("utf-16-le", "ignore")


def clean_searches(texts: Any, query: str = "") -> list[str]:
    """Searches as the server accepts them: trimmed, cut to 300 characters, without blanks, repeats and the question
    itself, at most four. Anything that is not a string is dropped, so a bad list never fails the lookup."""
    seen, out = {query.strip().lower()}, []
    items = [texts] if isinstance(texts, str) else texts if isinstance(texts, (list, tuple)) else []
    for raw in items:
        text = head_utf16(raw.strip(), MAX_ALSO_SEARCH_CHARS).strip() if isinstance(raw, str) else ""
        if text and text.lower() not in seen and len(out) < MAX_ALSO_SEARCH:
            seen.add(text.lower())
            out.append(text)
    return out


def searches_prompt(query: str, history: Sequence[str] = ()) -> str:
    """The prompt that asks a model for three searches. For a short question the user's message before it goes along,
    so that "When was that?" can be searched."""
    before = history[-1].strip() if history and len(query.split()) <= SHORT_QUESTION_WORDS else ""
    earlier = f'Earlier in this chat they said:\n\n"{head_utf16(before, MAX_ALSO_SEARCH_CHARS)}"\n\n' if before else ""
    return _PROMPT.format(earlier=earlier, request=query)


def parse_searches(reply: str) -> list[str]:
    """The searches in a model's reply: one per line, without list marks, quotes, code fences, an opening line such as
    "Here are three queries:", empty lines and repeats."""
    lines = []
    for line in re.split(r"\r?\n", reply):
        text = re.sub(r"^(?:[-*•]|[0-9]{1,2}[.)])\s+", "", line.strip())
        text = re.sub(r"^[\"'“`]+|[\"'”`]+$", "", text).strip()
        if not text.endswith(":"):
            lines.append(text)
    return clean_searches(lines)


def write_searches(llm: Any) -> Callable[[str, Sequence[str]], Awaitable[list[str]]]:
    """An ``also_search`` that lets a LlamaIndex LLM of yours write the searches: one short extra model call per user
    message, with your key, before the memories are looked up. A small, fast model is enough::

        PiyAPIMemoryBlock(namespace="user-123", also_search=write_searches(OpenAI(model="gpt-5-nano")))
    """

    async def also_search(query: str, history: Sequence[str]) -> list[str]:
        return parse_searches(str(await llm.acomplete(searches_prompt(query, history))))

    return also_search
