/**
 * ask_memory when no model wrote the answer (3 Dec 2026, src/degraded.ts): /ask replies 200 with a labelled list of
 * memories in `answer` and degraded: true / degradedReason. The tool puts one descriptive line before the JSON so the
 * host model does not take the list for an answer; a model's answer (even a degraded one) is passed on unchanged.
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
  assert.ok(
    out.startsWith(
      "Note: PiyAPI's answering model did not answer this question (model_unavailable)."
    ),
    out
  );
  assert.ok(out.includes('it is not an answer'), out);
  assert.deepStrictEqual(
    JSON.parse(out.slice(out.indexOf('\n') + 1)),
    reply,
    'the JSON follows unchanged'
  );
  console.log('  ok: model_unavailable gets the note, JSON unchanged');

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
    assert.deepStrictEqual(JSON.parse(out), r, 'a model answer is passed on as it came');
  }
  console.log('  ok: model answers (also degraded ones) unchanged');

  // No own key (hosted installs, 17 Dec 2026): ask_memory returns the context with a note instead of the 412.
  byokRefusal = true;
  bodies.length = 0;
  reply = { systemPrompt: 'excerpts', context: '[2026-12-02] I bought a scooter.' };
  out = text(
    await handleToolCall('ask_memory', { query: 'How do I get to work?', namespace: 'ns1' })
  );
  assert.ok(
    out.startsWith('Note: this PiyAPI account writes answers only with its own model provider key'),
    out
  );
  assert.deepStrictEqual(
    JSON.parse(out.slice(out.indexOf('\n') + 1)),
    reply,
    'the context follows unchanged'
  );
  assert.strictEqual(bodies.length, 2, 'one refused /ask, one context-only /ask');
  assert.strictEqual(bodies[1].returnContextOnly, true);
  assert.strictEqual(bodies[1].namespace, 'ns1', 'same scope as the question');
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
