"""
The abstain signal of lean context-only responses (servers from 2026-11-29): whether the memories found match the
question. It comes with ``ask(..., return_context_only=True)`` (and ``purpose="agent"``), with ``retrieve_context`` and
``format_for_llm`` in lean mode, and on the final event of a context-only ``ask_stream`` (servers from 2026-11-30).
Answers, the full pipeline and older servers send none of it.

    ctx = client.ask(question, return_context_only=True)
    content = ctx["userMessage"]
    if ctx.get("abstain_reason") == "LOW_CONFIDENCE_MATCH":
        # Keep the memories and say they may not answer (or skip the call to your model).
        content += "\\n\\nThese memories may not answer this question (none matched it closely)."

Advisory: the context is returned either way. On held-out questions the rule flagged 46 of 50 whose answer is not in
memory, and also 1 of 130 whose answer is, so do not throw the context away on it. Only ``abstained`` (no memory came
back) means nothing matched. The types describe the fields; responses stay plain dicts.
"""

from typing import Optional

try:  # Python 3.8+: typing has both
    from typing import Literal, TypedDict
except ImportError:  # pragma: no cover
    from typing_extensions import Literal, TypedDict  # type: ignore

#: "NO_MATCHING_MEMORIES": the context holds no memory. "LOW_CONFIDENCE_MATCH": its best matches are weak by
#: /search/hybrid's rule.
AbstainReason = Literal["NO_MATCHING_MEMORIES", "LOW_CONFIDENCE_MATCH"]


class AnswerSlotGap(TypedDict):
    """What the question asks for that no result holds (servers from 8 Dec 2026 that run the answer-slot check,
    SEARCH_ANSWER_SLOT=on; it is off by default): ``missing`` is "person" (a relative or role after "my"/"our" appears
    in no result) or "value" (the kind of value asked for, such as a phone number, email, blood group, amount, age,
    job, university, hotel or identifier (a serial, account, policy or order number), is missing); ``asked`` names
    it."""

    missing: Literal["person", "value"]
    asked: str


class _LeanRelevanceOptional(TypedDict, total=False):
    #: What the question asks for that no result holds, when that alone made ``abstain`` true (SEARCH_ANSWER_SLOT=on).
    answer_slot: AnswerSlotGap


class LeanRelevance(_LeanRelevanceOptional):
    """The numbers behind ``abstain``. The results read are lean's first three and its closest vector match; the
    floors are /search/hybrid's (similarity 0.55, and 0.65 without keyword evidence; a keyword score of 0.85 or more
    overrides both), on bge-small cosines."""

    #: Best vector similarity of the results read, for the question as /search/hybrid embeds it; None when unscored.
    top_similarity: Optional[float]
    #: Best keyword score (0-1) of the results read; None when unscored.
    top_keyword_score: Optional[float]
    #: The results that matched by keyword hold two of the question's content words; None when unscored.
    keyword_evidence: Optional[bool]
    #: "ranking": lean's own ranking. "search": a small namespace, sent whole, was searched for the signal only.
    #: "none": no scores (a search leg failed, or the signal's search failed or took over 750 ms); then only an empty
    #: context abstains.
    scored_by: Literal["ranking", "search", "none"]


class AbstainSignal(TypedDict, total=False):
    """The signal's fields on a lean context-only response."""

    #: True when the context holds no memory or its best matches are weak.
    abstain: bool
    #: Why ``abstain`` is true; None when it is false.
    abstain_reason: Optional[AbstainReason]
    #: The numbers behind ``abstain``.
    relevance: LeanRelevance
