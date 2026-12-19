"""
no_model_answer (piyapi_memory/degraded.py): an /ask reply whose ``answer`` is a list of memories because no model
could answer (live test of 3 Dec 2026: 22 of 76 production answers) must be told apart from an answer. Bodies follow
the server's pipeline response (src/routes/ask.routes.ts, degradedReasons).
"""

import pytest

from piyapi_memory import NO_MODEL_ANSWER_REASONS, degraded_reasons, no_model_answer


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"degraded": True, "degradedReason": "answer_cut_at_token_limit"},
        {"degraded": True, "degradedReason": "search_leg_failed:bm25"},
        {"degraded": True, "degradedReason": "provider_request_failed:answered_by_default_model"},
        {"degraded": True, "degradedReason": "two_pass_evidence_cut_at_token_limit"},
        {"degradedReason": "model_unavailable"},  # a reason without the flag is not a flag
    ],
)
def test_a_model_answered(body):
    assert no_model_answer(body) is False


@pytest.mark.parametrize("reason", sorted(NO_MODEL_ANSWER_REASONS))
def test_no_model_answered(reason):
    assert no_model_answer({"degraded": True, "degradedReason": reason}) is True


def test_joined_reasons_are_split():
    body = {"degraded": True, "degradedReason": "search_leg_failed:dense; model_unavailable ;"}
    assert degraded_reasons(body) == ["search_leg_failed:dense", "model_unavailable"]
    assert no_model_answer(body) is True


def test_same_reasons_as_the_typescript_sdk():
    import pathlib
    import re

    ts = pathlib.Path(__file__).resolve().parents[2] / "sdk" / "src" / "degraded.ts"
    if not ts.exists():
        pytest.skip("the TypeScript SDK is not next to this package")
    block = ts.read_text().split("NO_MODEL_ANSWER_REASONS")[1].split("]);")[0]
    assert set(re.findall(r"'([a-z_:]+)'", block)) == set(NO_MODEL_ANSWER_REASONS)
