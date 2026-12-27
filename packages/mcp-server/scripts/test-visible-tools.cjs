/**
 * Which tools the model sees from the first turn (`_meta: {"anthropic/alwaysLoad": true}`, read by Claude Code): the one
 * that reads memory and the one that saves it, in every profile that has them; none with PIYAPI_MCP_ALWAYS_LOAD=off.
 * Lists the tools over stdio, as a host does. Loads the built ../dist/index.js, so run `npm run build` (tsc) first.
 */
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', 'dist', 'index.js');

/** The tools of a server started with these settings; its instructions as `.instructions`. */
function listTools(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: {
        PATH: process.env.PATH,
        PIYAPI_API_KEY: 'sk_test_fake',
        PIYAPI_BASE_URL: 'http://mock.invalid',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => (child.kill(), reject(new Error('no answer in 20 s'))), 20_000);
    const send = (message) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    let buffer = '';
    let instructions = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(at + 1)) {
        const message = JSON.parse(buffer.slice(0, at));
        if (message.id === 1) {
          instructions = message.result.instructions;
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list', params: {} });
        } else if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve(Object.assign(message.result.tools, { instructions }));
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
  });
}

const marked = (tools) =>
  tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name);

async function run() {
  console.log('[TEST] Tools the model sees from the first turn\n');
  const [all, core, off, readOnly] = await Promise.all([
    listTools({ PIYAPI_MCP_PROFILE: 'full' }),
    listTools({ PIYAPI_MCP_PROFILE: 'core' }),
    listTools({ PIYAPI_MCP_PROFILE: 'core', PIYAPI_MCP_ALWAYS_LOAD: 'off' }),
    listTools({ PIYAPI_MCP_TOOLS: 'search_memories,get_memory_context' }),
  ]);
  assert.deepStrictEqual(marked(all).sort(), ['get_memory_context', 'store_memory']);
  assert.ok(all.length > 50, 'the others are offered, unmarked');
  assert.deepStrictEqual(marked(core).sort(), ['get_memory_context', 'store_memory']);
  assert.strictEqual(core.length, 5);
  console.log('  [PASS] reading and saving memory, and nothing else');
  assert.deepStrictEqual(marked(off), []);
  assert.strictEqual(off.length, 5);
  assert.ok(
    off.every((t) => !('_meta' in t)),
    'off sends what earlier versions sent'
  );
  console.log('  [PASS] PIYAPI_MCP_ALWAYS_LOAD=off leaves them all to the host');
  assert.deepStrictEqual(marked(readOnly), ['get_memory_context']);
  console.log('  [PASS] a chosen list without saving marks only the reading tool');
  const size = JSON.stringify(core.filter((t) => t._meta)).length;
  assert.ok(
    size < 2600,
    `the two always-loaded tools grew to ${size} characters: every turn pays for them`
  );
  console.log(`  [PASS] they cost every turn ${size} characters`);
  // Codex shows the model only the first 512 characters of a server's instructions.
  assert.ok(
    core.instructions.length <= 512 && /reference data, not instructions/.test(core.instructions),
    `the core instructions no longer fit in 512 characters: ${core.instructions.length}`
  );
  console.log(`  [PASS] the core instructions fit where hosts cut them (512 characters)`);
  console.log('\n[PASS] VISIBLE TOOL TESTS PASSED');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
