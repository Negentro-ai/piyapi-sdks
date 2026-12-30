/**
 * ask_memory when no model wrote the answer (3 Dec 2026, src/degraded.ts): /ask replies 200 with a labelled list of
 * memories in `answer` and degraded: true / degradedReason. The tool's JSON starts with `answered` and never puts that
 * list in `answer`; a model's answer (even a degraded one) only gets `answered: true`.
 * Also checks the reason list matches the TypeScript SDK's (packages/sdk/src/degraded.ts).
 * fetch is stubbed: no network. Loads the built ../dist, so run `npm run build` (tsc) first.
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';
delete process.env.PIYAPI_MCP_PROFILE;
delete process.env.PIYAPI_MCP_TOOLS;
delete process.env.PIYAPI_PROVIDER_KEY;

const { handleToolCall } = require('../dist/index.js');
const { NO_MODEL_ANSWER_REASONS } = require('../dist/degraded.js');

let reply = {};
let byokRefusal = false; // answer /ask with 412 BYOK_NOT_CONFIGURED unless it asks for context only
const bodies = [];
global.fetch = async (_url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : {};
  bodies.push(body);
  if (byokRefusal && !body.returnContextOnly) {
    return new Response(
      // The body /ask sends (src/routes/askByokRequired.ts byokNotConfiguredBody).
      JSON.stringify({
        error: 'BYOK_NOT_CONFIGURED',
        message:
          'Your plan requires your own LLM provider key. Add one in account settings, ' +
          'or call /ask with returnContextOnly=true to use your own model.',
        statusCode: 412,
      }),
      { status: 412, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

const text = (r) =>
  typeof r === 'string' ? r : r && r.content ? r.content.map((c) => c.text).join('') : String(r);

async function run() {
  console.log('[TEST] ask_memory marks answers no model wrote\n');
  const list =
    'The answering model is unavailable right now, so here are the memories that match your question, unanswered:\n\n• [2026-12-02] I bought a scooter.';

  reply = { answer: list, abstained: false, degraded: true, degradedReason: 'model_unavailable' };
  let out = text(await handleToolCall('ask_memory', { query: 'How do I get to work?' }));
  // One JSON object: a line of text before it broke every program that parsed the result (28 Dec 2026).
  let { answered, reason, note, answer, matching_memories, ...rest } = JSON.parse(out);
  assert.strictEqual(answered, false);
  assert.strictEqual(reason, 'model_unavailable');
  assert.ok(
    note.startsWith(
      "Note: PiyAPI's answering model did not answer this question (model_unavailable)."
    ),
    out
  );
  assert.ok(note.includes('it is not an answer'), out);
  assert.ok(out.startsWith('{"answered":false'), 'the reader meets it first');
  // `answer` held the list until 28 Dec 2026: a program that reads only that field took it for the answer.
  assert.strictEqual(answer, null);
  assert.strictEqual(matching_memories, list);
  assert.deepStrictEqual({ answer: list, ...rest }, reply, 'the other fields are unchanged');
  console.log('  ok: model_unavailable gets the note, the other fields unchanged');

  reply = {
    answer: list,
    degraded: true,
    degradedReason: 'search_leg_failed:bm25;platform_budget_exhausted',
  };
  out = text(await handleToolCall('ask_memory', { query: 'q' }));
  assert.ok(out.includes('(platform_budget_exhausted)'), 'only the no-answer reasons are named');
  console.log('  ok: joined reasons, only the no-answer one named');

  for (const r of [
    { answer: 'By scooter.' },
    { answer: 'By scooter.', degraded: true, degradedReason: 'answer_cut_at_token_limit' },
  ]) {
    reply = r;
    out = text(await handleToolCall('ask_memory', { query: 'q' }));
    assert.deepStrictEqual(JSON.parse(out), { answered: true, ...r }, 'only `answered` is added');
  }
  reply = { answer: 'The memories do not say.', abstained: true };
  out = text(await handleToolCall('ask_memory', { query: 'q' }));
  assert.deepStrictEqual(JSON.parse(out), { answered: false, reason: 'abstained', ...reply });
  // Two of the server's refusals carry a `reason` sentence of their own; it must not replace ours.
  reply = {
    answer: null,
    abstention: true,
    abstained: true,
    reason: 'Insufficient evidence (12%)',
  };
  out = JSON.parse(text(await handleToolCall('ask_memory', { query: 'q' })));
  assert.strictEqual(out.reason, 'abstained');
  assert.strictEqual(out.detail, 'Insufficient evidence (12%)');
  // Nothing found because a search failed is an outage, not "you never said it".
  for (const degradedReason of ['search_leg_failed:keyword', 'decrypt']) {
    reply = { answer: 'Nothing found.', abstained: true, degraded: true, degradedReason };
    out = JSON.parse(text(await handleToolCall('ask_memory', { query: 'q' })));
    assert.strictEqual(out.answered, false);
    assert.strictEqual(out.reason, degradedReason);
    assert.ok(/does not show that nothing is stored/.test(out.note), JSON.stringify(out));
    reply = { userMessage: 'Question: q', sources: [], ...reply };
    const context = text(await handleToolCall('get_memory_context', { query: 'q' }));
    assert.ok(/does not show that nothing is stored/.test(context), context);
    assert.ok(!context.includes('No stored memory matched'), context);
  }
  reply = {
    answer: 'Cut short',
    abstained: true,
    degraded: true,
    degradedReason: 'answer_cut_at_token_limit',
  };
  out = JSON.parse(text(await handleToolCall('ask_memory', { query: 'q' })));
  assert.strictEqual(out.reason, 'abstained', 'the search itself was whole');
  reply = { answer: '  ', abstained: false };
  out = JSON.parse(text(await handleToolCall('ask_memory', { query: 'q' })));
  assert.strictEqual(out.answered, false);
  assert.strictEqual(out.reason, 'empty_answer');
  for (const other of [{ success: true }, { answer: null }, { answer: { x: 1 } }]) {
    reply = other;
    out = JSON.parse(text(await handleToolCall('ask_memory', { query: 'q' })));
    assert.deepStrictEqual(out, { answered: false, reason: 'empty_answer', ...other });
  }
  console.log('  ok: model answers say answered: true; refusals, outages and empty replies do not');

  // No own key (hosted installs, 17 Dec 2026): ask_memory returns the context with a note instead of the 412.
  byokRefusal = true;
  bodies.length = 0;
  const memory = 'I bought a scooter.';
  reply = {
    systemPrompt: 'excerpts',
    userMessage: `Memories:\n${memory}\nQuestion: How do I get to work?`,
    context: memory,
    sources: [
      { id: 'm1', content: memory },
      { memoryId: 'm2', content: memory },
    ],
    relevance: { top_similarity: 0.5 },
    abstained: false,
    abstain: true,
    abstain_reason: 'LOW_CONFIDENCE_MATCH',
    latencyMs: 12,
  };
  out = text(
    await handleToolCall('ask_memory', { query: 'How do I get to work?', namespace: 'ns1' })
  );
  ({ answered, reason, note, ...rest } = JSON.parse(out));
  assert.strictEqual(out.split(memory).length - 1, 1, 'each memory is sent once');
  assert.strictEqual(answered, false);
  assert.strictEqual(reason, 'own_model_key_required');
  assert.ok(
    note.startsWith(
      'Note: this PiyAPI account writes answers only with its own model provider key'
    ),
    out
  );
  assert.ok(note.includes('PIYAPI_PROVIDER_KEY'), 'says how to get written answers');
  const asContext = text(
    await handleToolCall('get_memory_context', { query: 'How do I get to work?', namespace: 'ns1' })
  );
  bodies.pop();
  assert.deepStrictEqual(rest, {
    answer: null,
    context: asContext, // the weak-match note included
    memory_ids: ['m1', 'm2'],
    abstained: false,
    abstain: true,
    abstain_reason: 'LOW_CONFIDENCE_MATCH',
  });
  assert.strictEqual(bodies.length, 2, 'one refused /ask, one context-only /ask');
  assert.strictEqual(bodies[1].returnContextOnly, true);
  assert.strictEqual(bodies[1].namespace, 'ns1', 'same scope as the question');
  reply = { hello: 'another website' };
  await assert.rejects(
    async () => handleToolCall('ask_memory', { query: 'q' }),
    /no memory context/,
    'an answer that is not PiyAPI’s is never returned as memories'
  );
  byokRefusal = false;
  console.log('  ok: 412 BYOK_NOT_CONFIGURED gives the memory context with a note');

  const ts = path.resolve(__dirname, '../../sdk/src/degraded.ts');
  if (fs.existsSync(ts)) {
    const block = fs.readFileSync(ts, 'utf8').split('NO_MODEL_ANSWER_REASONS')[1].split(']);')[0];
    const sdk = new Set([...block.matchAll(/'([a-z_:]+)'/g)].map((m) => m[1]));
    assert.deepStrictEqual(
      [...sdk].sort(),
      [...NO_MODEL_ANSWER_REASONS].sort(),
      'same reasons as @piyapi/sdk'
    );
    console.log('  ok: same reasons as the TypeScript SDK');
  }
  console.log('\nAll ask_memory degraded-answer checks passed');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
