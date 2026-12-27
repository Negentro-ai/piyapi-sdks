#!/usr/bin/env node
/**
 * Whose words a real Claude Code hands the hooks, and what it does with the hooks' line for the person. The same
 * throwaway set-up as test-claude-live.cjs: a stub model, a stub PiyAPI, no account, nothing leaves the machine.
 *
 *   node scripts/test-claude-live-words.cjs          (part of npm run test:claude-live)
 *
 * One session over stream-json input: the model starts a tool call that takes a few seconds, the person types a second
 * message meanwhile, and the turn ends. Checks that Claude Code records the message as a queued command and not as a
 * prompt (the shape the hook reads), that it is sent to PiyAPI as the person's, once, that the session start line
 * reaches the person, and that the model never sees it. A second session starts while PiyAPI refuses the key.
 *
 * CLAUDE_BIN names another Claude Code; PIYAPI_LIVE_HOOK another copy of the hook. Without Claude Code: SKIPPED.
 */
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PKG = path.join(__dirname, '..');
const HOOK = process.env.PIYAPI_LIVE_HOOK || path.join(PKG, 'hooks', 'piyapi-hook.cjs');
const HOOKS_JSON = path.join(PKG, '..', '..', 'integrations', 'claude-code', 'hooks', 'hooks.json');
const which = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
const CLAUDE = [process.env.CLAUDE_BIN, which.stdout.trim()].find((c) => c && fs.existsSync(c));
if (!CLAUDE) {
  console.log('SKIPPED: no Claude Code CLI found (set CLAUDE_BIN to run this check)');
  process.exit(0);
}

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  failures += ok ? 0 : 1;
};
const read = async (req) => {
  let raw = '';
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : null;
};

// The model: a tool call first, then an answer.
const modelRequests = [];
const model = http.createServer(async (req, res) => {
  const body = await read(req).catch(() => null);
  if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end('{"input_tokens":100}');
  }
  const main = Array.isArray(body.tools) && body.tools.some((t) => t.name === 'Bash');
  if (main) modelRequests.push(body);
  const asksTool = main && !JSON.stringify(body.messages).includes('tool_result');
  const block = asksTool
    ? { type: 'tool_use', id: 'toolu_stub1', name: 'Bash', input: {} }
    : { type: 'text', text: '' };
  const delta = asksTool
    ? { type: 'input_json_delta', partial_json: '{"command":"sleep 4","description":"Wait"}' }
    : { type: 'text_delta', text: 'STUBREPLY done' };
  const stop = asksTool ? 'tool_use' : 'end_turn';
  const msg = {
    id: `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: body.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({ ...msg, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })
    );
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: msg });
  event('content_block_start', { index: 0, content_block: block });
  event('content_block_delta', { index: 0, delta });
  event('content_block_stop', { index: 0 });
  event('message_delta', {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  event('message_stop', {});
  res.end();
});

let refuse = false;
const sent = [];
const api = http.createServer(async (req, res) => {
  const body = await read(req).catch(() => null);
  const send = (status, json) => {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'X-Request-ID': req.headers['x-request-id'] || '',
    });
    res.end(JSON.stringify(json));
  };
  if (refuse) return send(401, { error: 'UNAUTHORIZED' });
  if (req.url === '/api/v1/ask') {
    return send(200, { memoryBlock: '- STARTNOTE the team uses pnpm', sources: [{}, {}] });
  }
  if (req.url === '/api/v1/conversations/ingest') {
    sent.push(...body.messages);
    const through = (body.message_offset || 0) + body.messages.length;
    return send(201, {
      success: true,
      truncated: false,
      next_message_index: null,
      next_message_offset: null,
      stored_through_offset: through,
      windows_created: 1,
      windows_existing: 0,
      windows_failed: 0,
    });
  }
  return send(200, { results: [] });
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-claude-words-')));
const HOME = path.join(ROOT, 'home');
const CONFIG = path.join(HOME, '.claude');
const WORK = path.join(ROOT, 'repo');

/** One session over stream-json; `steer` is typed once the tool call has started. Returns every output event. */
function session(first, steer, ports) {
  return new Promise((resolve) => {
    const child = spawn(
      CLAUDE,
      [
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--include-hook-events',
        '--allowedTools',
        'Bash(sleep:*)',
      ],
      {
        cwd: WORK,
        env: {
          PATH: process.env.PATH,
          HOME,
          CLAUDE_CONFIG_DIR: CONFIG,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${ports.model}`,
          ANTHROPIC_API_KEY: 'sk-ant-stub-not-a-key',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_ERROR_REPORTING: '1',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          HTTP_PROXY: 'http://127.0.0.1:9',
          NO_PROXY: '127.0.0.1,localhost',
          PIYAPI_API_KEY: 'pk_test_claude_live',
          PIYAPI_BASE_URL: `http://127.0.0.1:${ports.api}`,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const type = (text) =>
      child.stdin.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
      );
    const events = [];
    let raw = '';
    let rest = '';
    let steered = false;
    child.stdout.on('data', (c) => {
      raw += c;
      rest += c;
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const l of lines.filter(Boolean)) {
        let e = null;
        try {
          e = JSON.parse(l);
        } catch {
          continue;
        }
        events.push(e);
        if (e.type === 'assistant' && JSON.stringify(e).includes('tool_use') && !steered) {
          steered = true;
          if (steer) setTimeout(() => type(steer), 800);
        }
        if (e.type === 'result') setTimeout(() => child.stdin.end(), 300);
      }
    });
    child.stderr.on('data', (c) => (raw += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, events, raw });
    });
    type(first);
  });
}

async function main() {
  const ports = { model: await listen(model), api: await listen(api) };
  fs.mkdirSync(path.join(ROOT, 'plugin', 'scripts'), { recursive: true });
  fs.copyFileSync(HOOK, path.join(ROOT, 'plugin', 'scripts', 'piyapi-hook.cjs'));
  fs.mkdirSync(CONFIG, { recursive: true });
  const shipped = fs
    .readFileSync(HOOKS_JSON, 'utf8')
    .split('${CLAUDE_PLUGIN_ROOT}')
    .join(path.join(ROOT, 'plugin'));
  fs.writeFileSync(
    path.join(CONFIG, 'settings.json'),
    JSON.stringify({ hooks: JSON.parse(shipped).hooks })
  );
  fs.mkdirSync(WORK);
  spawnSync('git', ['init', '-q'], { cwd: WORK });
  spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/example/words-probe.git'], {
    cwd: WORK,
  });
  const version = spawnSync(CLAUDE, ['--version'], { encoding: 'utf8' }).stdout.trim();
  console.log(`Claude Code: ${CLAUDE} (${version})`);

  const run = await session('FIRSTWORDS add the page', 'STEERWORDS use Tailwind instead', ports);
  check('the session ran', run.code === 0, run.raw.slice(-600));
  const projects = path.join(CONFIG, 'projects');
  const file = fs
    .readdirSync(projects, { recursive: true })
    .map((f) => path.join(projects, String(f)))
    .find((f) => f.endsWith('.jsonl'));
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  const holding = entries.filter((e) => JSON.stringify(e).includes('STEERWORDS'));
  const command = holding.find((e) => e.attachment && e.attachment.type === 'queued_command');
  check(
    'the message typed meanwhile is recorded as a queued command, and not as a prompt',
    Boolean(command) && !holding.some((e) => e.type === 'user'),
    JSON.stringify(holding).slice(0, 900)
  );
  for (let i = 0; i < 60 && !JSON.stringify(sent).includes('STUBREPLY'); i++) await sleep(250);
  const mine = sent.filter((m) => m.role === 'user').map((m) => m.content);
  check(
    "both messages are sent to PiyAPI as the person's, once each",
    mine.join('\n').split('FIRSTWORDS').length === 2 &&
      mine.join('\n').split('STEERWORDS').length === 2,
    JSON.stringify(sent)
  );
  const LINE = 'PiyAPI: 2 notes about words-probe loaded.';
  check(
    'the session start line reaches the person',
    entries.some((e) => JSON.stringify(e).includes(LINE)) || run.raw.includes(LINE),
    run.raw.slice(0, 900)
  );
  const seen = JSON.stringify(modelRequests);
  check('the model gets the notes', seen.includes('STARTNOTE'));
  check('the model never gets the line', !seen.includes('notes about words-probe loaded'));

  refuse = true;
  const refused = await session('THIRDWORDS go on', '', ports);
  check(
    'a refused key is said, and the session runs',
    refused.code === 0 && refused.raw.includes('the server did not accept the API key (401)'),
    refused.raw.slice(0, 900)
  );
}

main()
  .catch((err) => {
    failures++;
    console.error(err);
  })
  .finally(async () => {
    await sleep(1500); // detached senders may still be finishing
    model.close();
    api.close();
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
    process.exit(failures ? 1 : 0);
  });
