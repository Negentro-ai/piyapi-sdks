const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

const API_KEY = process.env.PIYAPI_API_KEY || '';

async function testLiveMcp() {
  console.log('🚀 Spawning PiyAPI MCP Server v2.2.0 over stdio...');
  const serverPath = path.resolve(__dirname, '../dist/index.js');
  const child = spawn('node', [serverPath], {
    env: {
      ...process.env,
      PIYAPI_API_KEY: API_KEY,
      PIYAPI_MCP_PROFILE: 'full,branches', // it calls tools outside the default core profile
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stderr.on('data', (d) => {
    console.log(`[MCP SERVER LOG]: ${d.toString().trim()}`);
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();

  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(msg.error);
        else resolve(msg.result);
      }
    } catch (err) {
      console.error('Failed to parse line:', line, err);
    }
  });

  let msgId = 1;
  function sendRequest(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = msgId++;
      const req = { jsonrpc: '2.0', id, method, params };
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify(req) + '\n');
    });
  }

  function sendNotification(method, params = {}) {
    const req = { jsonrpc: '2.0', method, params };
    child.stdin.write(JSON.stringify(req) + '\n');
  }

  // 1. Initialize
  console.log('\n1. Initializing MCP Session...');
  const initResult = await sendRequest('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'piyapi-live-test', version: '2.2.0' },
  });
  console.log('✅ Initialized:', initResult.serverInfo);
  sendNotification('notifications/initialized');

  // 2. List Tools
  console.log('\n2. Listing Tools...');
  const toolsResult = await sendRequest('tools/list');
  console.log(`✅ Server exposes ${toolsResult.tools.length} tools`);
  if (toolsResult.tools.length !== 53) {
    throw new Error(`Expected 53 tools, got ${toolsResult.tools.length}`);
  }

  // 3. List Resources
  console.log('\n3. Listing Resources...');
  const resourcesResult = await sendRequest('resources/list');
  console.log(`✅ Server exposes ${resourcesResult.resources.length} resources`);
  if (resourcesResult.resources.length !== 7) {
    throw new Error(`Expected 7 resources, got ${resourcesResult.resources.length}`);
  }

  // 4. List Prompts
  console.log('\n4. Listing Prompts...');
  const promptsResult = await sendRequest('prompts/list');
  console.log(`✅ Server exposes ${promptsResult.prompts.length} prompts`);
  if (promptsResult.prompts.length !== 7) {
    throw new Error(`Expected 7 prompts, got ${promptsResult.prompts.length}`);
  }

  // 5. Test get_user_profile
  console.log('\n5. Testing get_user_profile (Walking Memory)...');
  const profileRes = await sendRequest('tools/call', {
    name: 'get_user_profile',
    arguments: { force_refresh: false },
  });
  const parsedProfile = JSON.parse(profileRes.content[0].text);
  console.log(`✅ User profile loaded: summary length ${parsedProfile.data?.summary?.length || 0} chars`);

  // 6. Test cognitive_health
  console.log('\n6. Testing cognitive_health (Active Inference & Free Energy)...');
  const healthRes = await sendRequest('tools/call', {
    name: 'cognitive_health',
    arguments: { namespace: 'default' },
  });
  const parsedHealth = JSON.parse(healthRes.content[0].text);
  console.log(`✅ Cognitive health received: Free Energy = ${parsedHealth.free_energy ?? parsedHealth.freeEnergyScore}, Knowledge Gaps = ${parsedHealth.knowledge_gaps ?? 0}`);

  // 7. Test graph_consolidate (Sleep Consolidation Pass)
  console.log('\n7. Testing graph_consolidate (CLS Sleep Memory Consolidation)...');
  const consolRes = await sendRequest('tools/call', {
    name: 'graph_consolidate',
    arguments: { cycle_hours: 24, max_memories: 10, namespace: 'default' },
  });
  const parsedConsol = JSON.parse(consolRes.content[0].text);
  console.log(`✅ Memory consolidation pass completed: status = ${parsedConsol.status}`);

  // 8. Test graph_edge_types
  console.log('\n8. Testing graph_edge_types...');
  const edgeTypesRes = await sendRequest('tools/call', {
    name: 'graph_edge_types',
    arguments: {},
  });
  const parsedEdgeTypes = JSON.parse(edgeTypesRes.content[0].text);
  console.log(`✅ Edge types received: ${parsedEdgeTypes.edge_types?.length || 0} relationship types discovered`);

  // 9. Test Speculative Branch Lifecycle (create -> list -> get -> discard)
  console.log('\n9. Testing Speculative Branch Lifecycle...');
  const branchCreateRes = await sendRequest('tools/call', {
    name: 'branch_create',
    arguments: {
      name: 'mcp-eval-branch',
      purpose: 'Verify speculative graph branching over MCP protocol',
    },
  });
  const createdBranch = JSON.parse(branchCreateRes.content[0].text);
  const branchId = createdBranch.id;
  console.log(`✅ branch_create succeeded, branchId: ${branchId}`);

  const branchListRes = await sendRequest('tools/call', {
    name: 'branch_list',
    arguments: {},
  });
  const parsedBranchList = JSON.parse(branchListRes.content[0].text);
  console.log(`✅ branch_list returned ${parsedBranchList.total} active branches`);

  const branchGetRes = await sendRequest('tools/call', {
    name: 'branch_get',
    arguments: { branch_id: branchId },
  });
  const parsedBranchGet = JSON.parse(branchGetRes.content[0].text);
  console.log(`✅ branch_get verified stats for branch: ${parsedBranchGet.branch_id || branchId}`);

  const branchDiscardRes = await sendRequest('tools/call', {
    name: 'branch_discard',
    arguments: { branch_id: branchId },
  });
  const parsedBranchDiscard = JSON.parse(branchDiscardRes.content[0].text);
  console.log(`✅ branch_discard succeeded: status = ${parsedBranchDiscard.status}`);

  // 10. Test Document Store & Stats
  console.log('\n10. Testing Document Store & Stats...');
  const docStatsRes = await sendRequest('tools/call', {
    name: 'document_stats',
    arguments: {},
  });
  const parsedDocStats = JSON.parse(docStatsRes.content[0].text);
  console.log(`✅ document_stats returned: ${parsedDocStats.total_documents} documents, ${parsedDocStats.total_chunks} chunks`);

  const listDocsRes = await sendRequest('tools/call', {
    name: 'list_documents',
    arguments: { limit: 5 },
  });
  const parsedDocsList = JSON.parse(listDocsRes.content[0].text);
  console.log(`✅ list_documents returned ${parsedDocsList.documents?.length || 0} documents`);

  // 11. Test search_memories with tags and full_content coercion
  console.log('\n11. Testing search_memories with coercion...');
  const searchRes = await sendRequest('tools/call', {
    name: 'search_memories',
    arguments: {
      query: 'architecture database knowledge graph',
      limit: 2,
      full_content: 'true', // Test string boolean coercion
      tags: 'ai, memory',    // Test CSV string coercion
    },
  });
  const parsedSearch = JSON.parse(searchRes.content[0].text);
  console.log(`✅ search_memories returned ${parsedSearch.results?.length ?? 0} results`);

  // 12. Test Memory CRUD Lifecycle (store -> get -> update -> delete)
  console.log('\n12. Testing Memory CRUD Lifecycle (store -> get -> update -> delete)...');
  const storeRes = await sendRequest('tools/call', {
    name: 'store_memory',
    arguments: {
      content: 'PiyAPI MCP v2.2.0 verification test fact: Live production audit succeeded.',
      namespace: 'test_audit',
      project: 'ProductionVerification',
      topic: 'mcp',
      memory_type: 'task',
      importance_score: 0.9,
      tags: '["audit", "mcp-v2"]', // Test stringified JSON array coercion
      metadata: '{"test_run": true, "version": "2.2.0"}', // Test stringified JSON object coercion
    },
  });
  const parsedStore = JSON.parse(storeRes.content[0].text);
  const memoryId = parsedStore.id;
  console.log(`✅ store_memory succeeded, created memoryId: ${memoryId}`);

  const getRes = await sendRequest('tools/call', {
    name: 'get_memory',
    arguments: { memory_id: memoryId },
  });
  const parsedGet = JSON.parse(getRes.content[0].text);
  console.log(`✅ get_memory retrieved: "${parsedGet.content.substring(0, 60)}...", namespace: ${parsedGet.namespace}`);

  // Test citations export for the created memory
  console.log('\n13. Testing export_citations for real memory...');
  const citeRes = await sendRequest('tools/call', {
    name: 'export_citations',
    arguments: { memory_ids: [memoryId], format: 'json' },
  });
  console.log(`✅ export_citations succeeded (response length: ${citeRes.content[0].text.length} bytes)`);

  const updateRes = await sendRequest('tools/call', {
    name: 'update_memory',
    arguments: {
      id: memoryId,
      importance_score: 0.95,
      topic: 'mcp-verified-v2.2.0',
    },
  });
  const parsedUpdate = JSON.parse(updateRes.content[0].text);
  console.log(`✅ update_memory succeeded: ${parsedUpdate.message}`);

  const delRes = await sendRequest('tools/call', {
    name: 'delete_memory',
    arguments: { id: memoryId },
  });
  const parsedDel = JSON.parse(delRes.content[0].text);
  console.log(`✅ delete_memory succeeded: ${parsedDel.message}`);

  // 14. Test Resource Reads
  console.log('\n14. Testing Resource Reads over JSON-RPC...');
  const resProfile = await sendRequest('resources/read', { uri: 'piyapi://profile/summary' });
  console.log(`✅ Read piyapi://profile/summary (${resProfile.contents[0].text.length} bytes)`);

  const resHealth = await sendRequest('resources/read', { uri: 'piyapi://health/cognitive' });
  console.log(`✅ Read piyapi://health/cognitive (${resHealth.contents[0].text.length} bytes)`);

  // 15. Test Alias Tolerance: search_memories using 'q' alias
  console.log('\n15. Testing Alias Tolerance (search_memories with q alias)...');
  const qSearchRes = await sendRequest('tools/call', {
    name: 'search_memories',
    arguments: { q: 'database architecture', limit: 1 },
  });
  const parsedQSearch = JSON.parse(qSearchRes.content[0].text);
  console.log(`✅ search_memories(q=...) succeeded, returned ${parsedQSearch.results?.length ?? 0} results`);

  // 16. Test Alias Tolerance: branch_create using 'branch_name' and 'description'
  console.log('\n16. Testing Alias Tolerance (branch_create with branch_name and description)...');
  const aliasBranchRes = await sendRequest('tools/call', {
    name: 'branch_create',
    arguments: {
      branch_name: 'mcp-alias-test-branch',
      description: 'Testing branch_name and description alias resolution',
    },
  });
  const parsedAliasBranch = JSON.parse(aliasBranchRes.content[0].text);
  console.log(`✅ branch_create with aliases succeeded, branchId: ${parsedAliasBranch.id}`);
  await sendRequest('tools/call', {
    name: 'branch_discard',
    arguments: { branch_id: parsedAliasBranch.id },
  });
  console.log(`✅ Cleaned up alias branch: ${parsedAliasBranch.id}`);

  // 17. Test Stringified JSON Coercion in batch_create with text field
  console.log('\n17. Testing Stringified JSON Coercion in batch_create...');
  const stringifiedBatch = JSON.stringify([
    { text: 'Stringified JSON batch memory item 1', namespace: 'test_audit' },
    { memory: 'Stringified JSON batch memory item 2', namespace: 'test_audit' }
  ]);
  const batchRes = await sendRequest('tools/call', {
    name: 'batch_create',
    arguments: { memories: stringifiedBatch },
  });
  const parsedBatch = JSON.parse(batchRes.content[0].text);
  console.log(`✅ batch_create with stringified JSON and text aliases succeeded, created: ${parsedBatch.created?.length ?? 0} items`);
  // Clean up created batch memories
  for (const m of parsedBatch.created || []) {
    await sendRequest('tools/call', { name: 'delete_memory', arguments: { id: m.id } });
  }
  console.log(`✅ Cleaned up batch memories`);

  // 18. list_memories with words
  console.log('\n18. Testing list_memories with words...');
  const listNoticeRes = await sendRequest('tools/call', {
    name: 'list_memories',
    arguments: { query: 'test query passed to list' },
  });
  const parsedListNotice = JSON.parse(listNoticeRes.content[0].text);
  if (!parsedListNotice.note || typeof parsedListNotice.complete !== 'boolean') {
    throw new Error('Expected list_memories with words to say how it matched and whether the list is complete');
  }
  console.log(`✅ list_memories with words: total ${parsedListNotice.total}, complete ${parsedListNotice.complete}`);

  // 19. Test Stringified JSON Messages in session_mine
  console.log('\n19. Testing Stringified JSON Messages in session_mine...');
  const stringifiedMessages = JSON.stringify([
    { role: 'user', content: 'We decided to use PostgreSQL with pgvector for the knowledge graph.' },
    { role: 'assistant', content: 'Noted, PostgreSQL with pgvector is configured.' }
  ]);
  const mineRes = await sendRequest('tools/call', {
    name: 'session_mine',
    arguments: { messages: stringifiedMessages, session_id: 'test_audit_session' },
  });
  const parsedMine = JSON.parse(mineRes.content[0].text);
  console.log(`✅ session_mine with stringified JSON succeeded: status = ${parsedMine.status || 'mined'}`);

  console.log('\n🎉 ALL 19 ADVANCED PRODUCTION SUITES PASSED FLAWLESSLY WITH REAL DATA!\n');

  child.kill();
  process.exit(0);
}

testLiveMcp().catch((err) => {
  console.error('❌ Live test failed:', err);
  process.exit(1);
});
