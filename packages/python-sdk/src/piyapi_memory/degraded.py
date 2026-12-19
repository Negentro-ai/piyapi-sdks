"""
Whether a model wrote an ``ask`` answer (3 Dec 2026).

When no answering model could answer (an outage, a rate limit, the platform's daily budget spent, a question too
large for the model), /ask still replies 200 and ``answer`` holds a labelled list of the most relevant memories ("The
answering model is unavailable right now, so here are the memories that match your question, unanswered:"), or a
notice that no answer was found. The response then carries ``degraded: True`` and the reason in ``degradedReason``
(several reasons joined with ";"; docs/ASK_RAG.md lists them all). In a live test on 3 Dec, 22 of 76 production
answers were such lists, which a caller reading only ``answer`` takes for answers.

    r = client.ask(question)
    if no_model_answer(r):
        ...  # show r["answer"] as a list of memories, answer from r["sources"] yourself, or ask again later

Other degraded reasons (a failed search leg, an answer cut at the token limit, PiyAPI's model standing in for the
request's own key) still come with a model's answer.
"""

from typing import Any, FrozenSet, List, Mapping

NO_MODEL_ANSWER_REASONS: FrozenSet[str] = frozenset(
    {
        "model_unavailable",
        "platform_budget_exhausted",
        "platform_model_unfunded",
        "platform_model_misconfigured",
        "platform_quota_exhausted",
        "request_too_large",
        "provider_request_failed:platform_quota_exhausted",
        "provider_request_failed:request_too_large",
        "reader_echoed_question",
        "reader_echoed_question:retry_failed",
    }
)


def degraded_reasons(response: Mapping[str, Any]) -> List[str]:
    """The degraded reasons of an ask() response, split (the server joins several with ";"); [] when not degraded."""
    reason = response.get("degradedReason")
    if response.get("degraded") is not True or not isinstance(reason, str):
        return []
    return [r.strip() for r in reason.split(";") if r.strip()]


def no_model_answer(response: Mapping[str, Any]) -> bool:
    """True when no model answered: ``answer`` is a list of memories or a no-answer notice, not an answer."""
    return any(r in NO_MODEL_ANSWER_REASONS for r in degraded_reasons(response))
