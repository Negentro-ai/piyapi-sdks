const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { TOOLS, BRANCH_TOOLS, PROMPTS, BRANCH_PROMPTS, handleToolCall } = require('../dist/index.js');
const { PiyAPIError } = require('../dist/api-client.js');

async function runTests() {
  console.log('[TEST] Starting PiyAPI MCP Server Unit & Schema Tests...\n');

  // Test 1: Tool Count & Uniqueness
  console.log('Test 1: Tool Count & Uniqueness');
  // keep in step with src/index.ts TOOLS (63 since list_record_refs, 2026-11-28; 58 since the five branch_* tools
  // became opt-in, BRANCH_TOOLS, 2026-12-21: the API keeps only a branch's record, nothing can be written into one)
  const EXPECTED_TOOLS = 60;
  assert.strictEqual(TOOLS.length, EXPECTED_TOOLS, `Expected exactly ${EXPECTED_TOOLS} tools, found ${TOOLS.length}`);
  const toolNames = new Set();
  for (const t of TOOLS) {
    assert.ok(t.name, 'Tool must have a name');
    assert.ok(t.description, `Tool ${t.name} must have a description`);
    assert.ok(t.inputSchema, `Tool ${t.name} must have an inputSchema`);
    assert.strictEqual(t.inputSchema.type, 'object', `Tool ${t.name} inputSchema must be type object`);
    assert.ok(!toolNames.has(t.name), `Duplicate tool name detected: ${t.name}`);
    toolNames.add(t.name);
  }
  assert.deepStrictEqual(BRANCH_TOOLS.map(t => t.name), ['branch_create', 'branch_list', 'branch_get', 'branch_merge', 'branch_discard']);
  for (const t of BRANCH_TOOLS) {
    assert.ok(!toolNames.has(t.name), `${t.name} must not be in the default TOOLS`);
  }
  console.log(`  [PASS] ${EXPECTED_TOOLS} unique tools verified; branch tools opt-in`);

  // Test 2: IDE Schema Parity
  console.log('\nTest 2: IDE Schema Parity');
  // Opt-in: compares the tools with schema files an IDE keeps from an earlier install, which go stale whenever the
  // tools change and say nothing about this build. Set PIYAPI_MCP_IDE_SCHEMA_DIR (e.g. after `npm run sync-schemas`)
  // to check parity; it was on by default and kept `npm test` red on a machine with an old copy.
  const ideDir = process.env.PIYAPI_MCP_IDE_SCHEMA_DIR;
  if (!ideDir || !fs.existsSync(ideDir)) {
    console.log('  [SKIP] IDE schema parity (set PIYAPI_MCP_IDE_SCHEMA_DIR to a schema folder to check it)');
  } else {
  const ideFiles = fs.readdirSync(ideDir).filter(f => f.endsWith('.json'));
  assert.strictEqual(ideFiles.length, EXPECTED_TOOLS, `Expected ${EXPECTED_TOOLS} IDE schema files, found ${ideFiles.length}`);
  for (const t of TOOLS) {
    const filePath = path.join(ideDir, `${t.name}.json`);
    assert.ok(fs.existsSync(filePath), `Missing IDE schema for ${t.name}`);
    const fileContent = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.strictEqual(fileContent.name, t.name, `Schema name mismatch for ${t.name}`);
    assert.strictEqual(fileContent.description, t.description, `Schema description mismatch for ${t.name}`);
    assert.deepStrictEqual(fileContent.parameters, t.inputSchema, `Schema parameters mismatch for ${t.name}`);
  }
  console.log(`  [PASS] All ${EXPECTED_TOOLS} IDE schemas match dist/index.js bit-for-bit`);
  }

  // Test 3: Session Mining & Commit Tools
  console.log('\nTest 3: Session Mining & Commit Tools');
  const sessionCommit = TOOLS.find(t => t.name === 'session_commit');
  assert.ok(sessionCommit, 'session_commit tool must exist');
  assert.ok(sessionCommit.inputSchema.properties.approved_fact_ids, 'session_commit must accept approved_fact_ids');
  assert.ok(sessionCommit.inputSchema.required.includes('approved_fact_ids'), 'approved_fact_ids must be required');
  assert.ok(sessionCommit.inputSchema.required.includes('session_id'), 'session_id must be required');

  const sessionMine = TOOLS.find(t => t.name === 'session_mine');
  assert.ok(sessionMine, 'session_mine tool must exist');
  assert.ok(sessionMine.inputSchema.properties.messages, 'session_mine must accept messages');

  const sessionPropose = TOOLS.find(t => t.name === 'session_propose');
  assert.ok(sessionPropose, 'session_propose tool must exist');
  assert.ok(sessionPropose.inputSchema.properties.content, 'session_propose must accept content');
  console.log('  [PASS] Session mining, propose, and commit schemas verified');

  // Test 4: Namespace Coverage Across Key Endpoints
  console.log('\nTest 4: Namespace Coverage Across Key Endpoints');
  const namespaceTools = [
    'search_memories', 'list_memories', 'get_clusters', 'kg_search',
    'kg_entities', 'kg_time_travel', 'kg_stats', 'export_all', 'deduplicate',
    'cognitive_health', 'graph_consolidate'
  ];
  for (const toolName of namespaceTools) {
    const tool = TOOLS.find(t => t.name === toolName);
    assert.ok(tool, `Tool ${toolName} must exist`);
    assert.ok(tool.inputSchema.properties.namespace, `Tool ${toolName} must support namespace`);
  }
  console.log('  [PASS] Namespace support verified across 11 key analytical endpoints');

  // Test 5: Input Validation & Error Handling
  console.log('\nTest 5: Input Validation & Error Handling in handleToolCall');

  // store_memory requires content
  await assert.rejects(
    async () => handleToolCall('store_memory', {}),
    /Content is required/
  );

  // update_memory requires valid UUID
  await assert.rejects(
    async () => handleToolCall('update_memory', { memory_id: 'invalid-id' }),
    /must be a valid UUID/
  );

  // get_memory requires valid UUID
  await assert.rejects(
    async () => handleToolCall('get_memory', { memory_id: 'not-a-uuid' }),
    /must be a valid UUID/
  );

  // batch_create requires non-empty array
  await assert.rejects(
    async () => handleToolCall('batch_create', { memories: [] }),
    /memories must be a non-empty array/
  );

  // delete_relationship requires valid UUIDs
  await assert.rejects(
    async () => handleToolCall('delete_relationship', { from_id: 'bad', to_id: 'bad' }),
    /must be a valid UUID/
  );

  // branch_create requires name and purpose
  await assert.rejects(
    async () => handleToolCall('branch_create', {}),
    /Branch name is required/
  );

  // branch_get requires UUID
  await assert.rejects(
    async () => handleToolCall('branch_get', { branch_id: 'invalid-uuid' }),
    /must be a valid UUID/
  );

  // export_citations requires memory_ids or conversation_id
  await assert.rejects(
    async () => handleToolCall('export_citations', {}),
    /Either memory_ids or conversation_id is required/
  );

  // session_commit needs the proposals themselves: POST /sessions/commit keeps none between calls, so approved ids
  // alone committed nothing and reported committedCount 0 (live run against a local server, 2026-11-10).
  assert.ok(sessionCommit.inputSchema.required.includes('proposed_facts'), 'proposed_facts must be required');
  await assert.rejects(
    async () => handleToolCall('session_commit', { session_id: 's1', approved_fact_ids: ['prop_s1_1'] }),
    /proposed_facts is required/
  );

  console.log('  [PASS] Input validation guards throw informative errors');

  // Test 6: PiyAPIError Structure & Serialization
  console.log('\nTest 6: PiyAPIError Structure & Serialization');
  const err = new PiyAPIError(
    422,
    'VALIDATION_ERROR',
    'Field content too long',
    'Keep content under 10000 chars',
    'req_abc123',
    'POST',
    '/memories',
    { field: 'content', max: 10000 }
  );
  assert.strictEqual(err.statusCode, 422);
  assert.strictEqual(err.code, 'VALIDATION_ERROR');
  assert.strictEqual(err.requestId, 'req_abc123');
  assert.strictEqual(err.method, 'POST');
  assert.strictEqual(err.path, '/memories');
  const json = err.toJSON();
  assert.strictEqual(json.statusCode, 422);
  assert.strictEqual(json.code, 'VALIDATION_ERROR');
  assert.strictEqual(json.requestId, 'req_abc123');
  console.log('  [PASS] PiyAPIError serializes with complete diagnostic context');

  // Test 7: Prompts Verification
  console.log('\nTest 7: MCP Prompts Verification');
  assert.strictEqual(PROMPTS.length, 6, `Expected 6 prompts, found ${PROMPTS.length}`);
  const promptNames = PROMPTS.map(p => p.name);
  assert.ok(promptNames.includes('summarize_namespace'));
  assert.ok(promptNames.includes('find_contradictions'));
  assert.ok(promptNames.includes('memory_audit'));
  assert.ok(promptNames.includes('session_retrospective'));
  assert.ok(promptNames.includes('project_deep_dive'));
  assert.ok(promptNames.includes('memory_consolidation'));
  assert.ok(!promptNames.includes('speculative_branch_workflow'), 'the branch prompt is listed only with the branch tools');
  assert.deepStrictEqual(BRANCH_PROMPTS.map(p => p.name), ['speculative_branch_workflow']);
  console.log('  [PASS] 6 standard AI context prompts verified');

  console.log('\n[PASS] ALL 7 TEST SUITES PASSED CLEANLY!\n');
}

runTests().catch(err => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
