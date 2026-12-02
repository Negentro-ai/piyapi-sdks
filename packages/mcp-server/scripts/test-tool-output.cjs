/**
 * What tool results look like (audit D15, D14):
 * - compact JSON, no indentation (pretty-printing cost 15-30% more tokens);
 * - search_memories and list_memories mark cut content with truncated: true and content_length, and never split a
 *   surrogate pair;
 * - search_memories reports the semantic similarity (0-1) as `similarity` and the rank-fusion score as
 *   `fusion_score`, and sends `threshold` as minSimilarity (applied by the server to the semantic score);
 * - docs/MCP_SERVER.md states the package version and the real tool count;
 * - lean's abstain signal (server 2026-11-29+): get_memory_context adds one plain line when the memories matched only
 *   weakly (abstain_reason LOW_CONFIDENCE_MATCH) and keeps the context; get_context passes abstain and abstain_reason
 *   through, with a note when weak. Only `abstained` (no memory) gives the "no stored memory" line.
 * fetch is stubbed: no network. Loads the built ../dist, so run `npm run build` (tsc) first.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// A fake key and an unroutable base URL, so nothing real is ever used even if the stub were bypassed.
process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';
delete process.env.PIYAPI_MCP_PROFILE;
delete process.env.PIYAPI_MCP_TOOLS;

const { handleToolCall, TOOLS } = require('../dist/index.js');
const { RESEARCH_TOOLS } = require('../dist/research-tools.js');

let reply = {};
const sent = [];
global.fetch = async (url, init) => {
  sent.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : undefined });
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

/** True when `s` has a lone (unpaired) surrogate. */
function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function run() {
  console.log('[TEST] Tool output: compact JSON, truncation flag, score names, docs count\n');

  // 499 ASCII characters then an emoji: a cut at 500 falls inside the emoji's surrogate pair.
  const long = 'a'.repeat(499) + '😀' + 'b'.repeat(100);
  const memory = (id, content) => ({
    id,
    content,
    namespace: 'default',
    tags: ['t'],
    metadata: { project: 'p' },
    created_at: '2026-11-09T00:00:00Z',
  });
  reply = {
    results: [
      {
        memory: memory('m1', long),
        // What /search/hybrid sends: `similarity` is the fusion score, semanticScore the cosine.
        similarity: 0.0328,
        semanticScore: 0.8123456,
        keywordScore: 0.41,
        hybridScore: 0.0328,
      },
      {
        memory: memory('m2', 'Use pnpm, not npm'),
        similarity: 0.0161,
        semanticScore: 0,
        keywordScore: 0.9,
        hybridScore: 0.0161,
      },
    ],
    filtered_out: 1,
  };

  console.log('Test 1: search_memories marks cut content and never splits a surrogate pair');
  let text = await handleToolCall('search_memories', { query: 'package manager', threshold: 0.3 });
  let out = JSON.parse(text);
  const [first, second] = out.results;
  assert.strictEqual(first.truncated, true);
  assert.strictEqual(first.content_length, long.length);
  assert.ok(first.content.length <= 500);
  assert.strictEqual(
    first.content,
    'a'.repeat(499),
    'the emoji is left out whole, not cut in half'
  );
  assert.ok(!hasLoneSurrogate(first.content));
  assert.strictEqual(second.truncated, undefined, 'a short memory is not marked');
  assert.strictEqual(second.content_length, undefined);
  assert.strictEqual(second.content, 'Use pnpm, not npm');
  assert.strictEqual(out.filtered_out, 1);
  text = await handleToolCall('search_memories', { query: 'q', full_content: true });
  out = JSON.parse(text);
  assert.strictEqual(out.results[0].content, long);
  assert.strictEqual(out.results[0].truncated, undefined);
  console.log(
    '  [PASS] truncated: true + content_length, emoji kept whole, full_content untouched'
  );

  console.log(
    '\nTest 2: search_memories scores: similarity is semantic 0-1, fusion score named apart'
  );
  assert.strictEqual(first.similarity, 0.8123);
  assert.strictEqual(first.fusion_score, 0.0328);
  assert.strictEqual(first.keyword_score, 0.41);
  assert.strictEqual(second.similarity, 0, 'keyword-only match: no vector similarity');
  assert.strictEqual(second.keyword_score, 0.9);
  const searchSent = sent.filter((c) => c.url.endsWith('/search/hybrid'));
  assert.strictEqual(searchSent[0].body.minSimilarity, 0.3, 'threshold is sent as minSimilarity');
  sent.length = 0;
  await handleToolCall('search_memories', { query: 'q', threshold: 0 });
  assert.strictEqual(sent[0].body.minSimilarity, 0, 'threshold 0 is sent, not dropped');
  const tool = TOOLS.find((t) => t.name === 'search_memories');
  assert.match(tool.inputSchema.properties.threshold.description, /semantic/i);
  console.log(
    '  [PASS] similarity = semanticScore, fusion_score = hybridScore, threshold -> minSimilarity'
  );

  console.log('\nTest 3: list_memories marks cut content too');
  reply = { memories: [memory('m3', 'x'.repeat(250))], pagination: { total: 1 } };
  out = JSON.parse(await handleToolCall('list_memories', {}));
  assert.strictEqual(out.memories[0].content.length, 200);
  assert.strictEqual(out.memories[0].truncated, true);
  assert.strictEqual(out.memories[0].content_length, 250);
  console.log('  [PASS] list_memories: truncated: true + content_length');

  console.log('\nTest 4: tool results are compact JSON');
  reply = { entities: [{ id: 'e1', name: 'Acme', facts: [{ p: 'uses', o: 'pnpm' }] }], total: 1 };
  for (const [name, args] of [
    ['kg_stats', {}],
    ['kg_entities', {}],
    ['search_memories', { query: 'q' }],
    ['list_memories', {}],
    ['get_status', {}],
  ]) {
    const result = await handleToolCall(name, args);
    assert.ok(!result.includes('\n'), `${name} output has no newlines`);
    assert.strictEqual(result, JSON.stringify(JSON.parse(result)), `${name} output is compact`);
  }
  console.log('  [PASS] no indentation in tool results');

  console.log('\nTest 5: docs/MCP_SERVER.md states the package version and the real tool count');
  const docPath = path.join(__dirname, '..', '..', '..', 'docs', 'MCP_SERVER.md');
  if (!fs.existsSync(docPath)) {
    console.log('  [SKIP] docs/MCP_SERVER.md not found (package used outside the repository)');
  } else {
    const doc = fs.readFileSync(docPath, 'utf8');
    const pkg = require('../package.json');
    const version = /\|\s*Specification Version\s*\|\s*`([^`]+)`/.exec(doc);
    assert.ok(version, 'docs table has a Specification Version row');
    assert.strictEqual(version[1], pkg.version, 'docs version = package.json version');
    const count = /\|\s*Registered Tool Count\s*\|\s*(\d+) tools(?:[^|]*?\+\s*(\d+) opt-in)?/.exec(
      doc
    );
    assert.ok(count, 'docs table has a Registered Tool Count row');
    assert.strictEqual(Number(count[1]), TOOLS.length, 'docs tool count = TOOLS.length');
    assert.strictEqual(
      Number(count[2]),
      RESEARCH_TOOLS.length,
      'docs opt-in count = RESEARCH_TOOLS.length'
    );
    const stale = [...doc.matchAll(/\b(\d+) (?:production )?tools\b/gi)]
      .map((m) => Number(m[1]))
      .filter((n) => n > 20 && n !== TOOLS.length);
    assert.deepStrictEqual(stale, [], 'no other total tool count in the docs disagrees');
    const listed = new Set([...doc.matchAll(/^\| `([a-z_]+)`/gm)].map((m) => m[1]));
    const missing = TOOLS.map((t) => t.name).filter((n) => !listed.has(n));
    assert.deepStrictEqual(missing, [], 'every tool has a row in the tool directory');
    assert.match(
      pkg.description,
      new RegExp(`\\b${TOOLS.length} tools\\b`),
      'package description count'
    );
    console.log(
      `  [PASS] version ${pkg.version}, ${TOOLS.length} tools + ${RESEARCH_TOOLS.length} opt-in`
    );
  }

  console.log('\nTest 6: get_memory_context: one plain line when the memories matched only weakly');
  // The held-out false flag (docs/RETRIEVAL_TUNING.md): the memory answers the question, so the context must stay.
  const gym = 'Memories (oldest first):\n\n<memory date="2026-11-01">I train at Cult.</memory>';
  const weakLine = 'These memories may not answer this question (none matched it closely).';
  const weak = {
    abstain: true,
    abstain_reason: 'LOW_CONFIDENCE_MATCH',
    relevance: {
      top_similarity: 0.62,
      top_keyword_score: 0,
      keyword_evidence: false,
      scored_by: 'ranking',
    },
  };
  reply = { userMessage: gym, abstained: false, ...weak };
  text = await handleToolCall('get_memory_context', { query: 'Which gym do I go to?' });
  assert.strictEqual(text, `${gym}\n\n${weakLine}`, 'context kept, one line added');
  assert.ok(!text.includes('0.62'), 'the relevance numbers are not shown to the model');
  // A close match, and an older server without the signal: the context alone, as before.
  for (const signal of [{ abstain: false, abstain_reason: null }, {}]) {
    reply = { userMessage: gym, abstained: false, ...signal };
    assert.strictEqual(await handleToolCall('get_memory_context', { query: 'q' }), gym);
  }
  // No memory at all: only the abstained line.
  reply = {
    userMessage: 'No memories.',
    abstained: true,
    abstain: true,
    abstain_reason: 'NO_MATCHING_MEMORIES',
  };
  assert.strictEqual(
    await handleToolCall('get_memory_context', { query: 'q' }),
    'No memories.\n\nNo stored memory matched this question.'
  );
  // purpose 'agent': the memory block, then the line.
  reply = { purpose: 'agent', memoryBlock: gym, abstained: false, ...weak };
  assert.strictEqual(
    await handleToolCall('get_memory_context', { query: 'q', purpose: 'agent' }),
    `${gym}\n\n${weakLine}`
  );
  // With a degraded retrieval too: both lines, the weak match first.
  reply = {
    userMessage: gym,
    abstained: false,
    ...weak,
    degraded: true,
    degradedReason: 'search_leg_failed:session',
  };
  assert.strictEqual(
    await handleToolCall('get_memory_context', { query: 'q' }),
    `${gym}\n\n${weakLine} Retrieval ran degraded (search_leg_failed:session).`
  );
  console.log('  [PASS] weak match: context + one line; close match or older server: context only');

  console.log('\nTest 7: get_context passes the abstain signal through, with a note when weak');
  const packed = {
    content: 'I train at Cult.',
    metadata: { memories_returned: 1, tokens_used: 6, tokens_remaining: 3994, format: 'text' },
  };
  const plain = {
    content: 'I train at Cult.',
    memories_returned: 1,
    tokens_used: 6,
    tokens_remaining: 3994,
    format: 'text',
  };
  reply = { ...packed, ...weak };
  sent.length = 0;
  out = JSON.parse(await handleToolCall('get_context', { query: 'Which gym do I go to?' }));
  assert.strictEqual(sent[0].body.mode, 'lean');
  assert.deepStrictEqual(out, {
    ...plain,
    abstain: true,
    abstain_reason: 'LOW_CONFIDENCE_MATCH',
    note: weakLine,
  });
  reply = { ...packed, abstain: false, abstain_reason: null, relevance: weak.relevance };
  out = JSON.parse(await handleToolCall('get_context', { query: 'q' }));
  assert.deepStrictEqual(out, { ...plain, abstain: false, abstain_reason: null });
  reply = packed; // an older server
  assert.deepStrictEqual(JSON.parse(await handleToolCall('get_context', { query: 'q' })), plain);
  console.log('  [PASS] abstain + abstain_reason (+ note when weak); nothing from an older server');

  console.log('\n[PASS] ALL TOOL OUTPUT TESTS PASSED\n');
}

run().catch((err) => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
