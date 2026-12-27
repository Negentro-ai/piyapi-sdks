/**
 * PIYAPI_PROVIDER_KEY (2026-12-02): ask_memory is answered with the install's own model provider key, sent as the /ask
 * body fields providerKey / provider / baseUrl / model. Only with the process's own PiyAPI key: an HTTP caller that
 * brings its own key (withApiKey) never gets the operator's provider key. get_memory_context calls no model and never
 * sends it. fetch is stubbed: no network. Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
require('./lib/echo-request-id.cjs'); // the stand-in API returns each request's id, as PiyAPI does
const assert = require('assert');

process.env.PIYAPI_API_KEY = 'sk_test_fake';
delete process.env.PIYAPI_KEY;
process.env.PIYAPI_BASE_URL = 'http://mock.invalid';
for (const k of [
  'PIYAPI_PROVIDER_KEY',
  'PIYAPI_PROVIDER',
  'PIYAPI_PROVIDER_BASE_URL',
  'PIYAPI_MODEL',
]) {
  delete process.env[k];
}

const { handleToolCall } = require('../dist/index.js');
const { withApiKey } = require('../dist/api-client.js');

let sent = [];
global.fetch = async (url, init) => {
  sent.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : undefined });
  return new Response(JSON.stringify({ answer: 'a', userMessage: 'ctx' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
const last = () => sent[sent.length - 1].body;
const KEY_FIELDS = ['providerKey', 'provider', 'baseUrl', 'model'];

async function run() {
  console.log('[TEST] PIYAPI_PROVIDER_KEY on ask_memory\n');

  console.log('Test 1: unset, nothing is added');
  await handleToolCall('ask_memory', { query: 'Where do I live?' });
  for (const f of KEY_FIELDS) assert.strictEqual(last()[f], undefined, f);
  console.log('  [PASS]');

  console.log('Test 2: set, ask_memory sends the key and its options');
  process.env.PIYAPI_PROVIDER_KEY = ' sk-test-provider ';
  process.env.PIYAPI_PROVIDER = 'openai';
  process.env.PIYAPI_MODEL = 'gpt-5-mini';
  await handleToolCall('ask_memory', { query: 'Where do I live?' });
  assert.strictEqual(last().providerKey, 'sk-test-provider');
  assert.strictEqual(last().provider, 'openai');
  assert.strictEqual(last().model, 'gpt-5-mini');
  assert.strictEqual(last().baseUrl, undefined);
  console.log('  [PASS]');

  console.log('Test 3: the other settings alone send nothing (no key, no provider or model)');
  delete process.env.PIYAPI_PROVIDER_KEY;
  await handleToolCall('ask_memory', { query: 'Where do I live?' });
  for (const f of KEY_FIELDS) assert.strictEqual(last()[f], undefined, f);
  process.env.PIYAPI_PROVIDER_KEY = 'sk-test-provider';
  console.log('  [PASS]');

  console.log(
    "Test 4: an HTTP caller with its own PiyAPI key never gets the install's provider key"
  );
  await withApiKey('sk_test_other_caller', () =>
    handleToolCall('ask_memory', { query: 'Where do I live?' })
  );
  for (const f of KEY_FIELDS) assert.strictEqual(last()[f], undefined, f);
  console.log('  [PASS]');

  console.log('Test 5: get_memory_context calls no model and never sends it');
  await handleToolCall('get_memory_context', { query: 'Where do I live?' });
  assert.strictEqual(last().returnContextOnly, true);
  for (const f of KEY_FIELDS) assert.strictEqual(last()[f], undefined, f);
  console.log('  [PASS]');

  console.log('\nAll provider-key tests passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
