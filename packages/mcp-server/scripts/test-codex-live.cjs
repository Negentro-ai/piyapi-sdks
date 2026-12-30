#!/usr/bin/env node
/**
 * The Codex hooks inside a real Codex CLI, with nothing leaving the machine.
 *
 *   node scripts/test-codex-live.cjs          (npm run test:codex-live)
 *
 * Runs `codex exec` several times in a throwaway HOME and CODEX_HOME. The shipped
 * integrations/openai/codex/hooks.json is used as it is (its `~/.codex/piyapi/...` commands resolve inside the
 * throwaway HOME), with this package's hook script copied to `~/.codex/piyapi/`. Codex talks to a local stub model
 * (Responses API stream) and the hook to a local stub PiyAPI, so no account, key or network is needed and nothing is
 * spent. Hook trust is bypassed for these invocations only (`--dangerously-bypass-hook-trust`); the hooks are this
 * repository's own.
 *
 * Checks, in order: a turn is captured with its reply into the repository's namespace and the notes block reaches the
 * model; a `#nosave` turn is neither sent nor searched; `<private>` text is sent as `[private]`; the next session opens
 * with "where the last session here ended" without the private or #nosave text; prompt recall searches with the prompt
 * and its notes reach the model; a resumed session gets no second handoff and no second copy of the same notes, and
 * notes that changed since arrive marked as replacing the earlier copy; after a prompt another hook blocks, a Stop-hook
 * continuation and CJK notes over the byte cap, hook trust: without the bypass, Codex runs none of the hooks while they
 * are untrusted, runs them once trusted with the hashes `piyapi status` computes, and skips one rewritten since, and
 * status reports each state as Codex acts on it.
 *
 * PIYAPI_LIVE_HOOK=<file> runs another copy of the hook script (an older release, to compare).
 *
 * Codex is found from CODEX_BIN, then `codex` on PATH, then the copy inside the ChatGPT app on macOS. Without one the
 * script prints SKIPPED and exits 0. Not part of `npm test` (it depends on the machine having Codex); run it after a
 * hook change. Checked with codex-cli 0.179.0 (22 Dec 2026).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const PKG = path.join(__dirname, '..');
const REPO_ROOT = path.join(PKG, '..', '..');
const HOOK = process.env.PIYAPI_LIVE_HOOK || path.join(PKG, 'hooks', 'piyapi-hook.cjs');
const HOOKS_JSON = path.join(REPO_ROOT, 'integrations', 'openai', 'codex', 'hooks.json');

function findCodex() {
  const candidates = [process.env.CODEX_BIN];
  const which = spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' });
  if (which.status === 0) {
    candidates.push(which.stdout.trim());
  }
  candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
  return candidates.find((c) => c && fs.existsSync(c)) || null;
}

const CODEX = findCodex();
if (!CODEX) {
  console.log('SKIPPED: no Codex CLI found (set CODEX_BIN to run this check)');
  process.exit(0);
}

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) {
    failures++;
  }
}

// --- stub model: one canned reply per request, every request body kept ---
const modelRequests = [];
let slowSeen = false;
const model = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.method !== 'POST' || !/\/responses$/.test(req.url)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    modelRequests.push(body);
    const n = modelRequests.length;
    const id = `resp_${n}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, fields) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event('response.created', { response: { id } });
    // A turn the test interrupts: the reply never comes (the stream stays open until Codex drops it).
    const last = JSON.stringify(((body && body.input) || []).slice(-1));
    if (last.includes('SLOWTURN')) {
      slowSeen = true;
      setTimeout(() => res.end(), 30_000).unref();
      return;
    }
    event('response.output_item.done', {
      output_index: 0,
      item: {
        type: 'message',
        id: `msg_${n}`,
        role: 'assistant',
        content: [{ type: 'output_text', text: `stub reply ${n}` }],
      },
    });
    event('response.completed', {
      response: {
        id,
        usage: {
          input_tokens: 5,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 8,
        },
      },
    });
    res.end();
  });
});

// --- stub PiyAPI: answers ask, search and ingest; every request kept ---
const apiRequests = [];
let startBlock = '- [2026-12-01] STARTNOTE the team uses pnpm';
const api = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    apiRequests.push({ url: req.url, body });
    const send = (status, json) => {
      // PiyAPI returns the id of every request; the hook trusts an answer by it.
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'X-Request-ID': req.headers['x-request-id'] || '',
      });
      res.end(JSON.stringify(json));
    };
    if (req.url === '/api/v1/ask') {
      if (isRecall({ url: req.url, body })) {
        const memoryBlock =
          '<memory date="2026-11-30">\nSEARCHNOTE deploys go through scripts/deploy.sh\n</memory>';
        return send(200, { purpose: 'agent', memoryBlock, sources: [{ memoryId: 'm2' }] });
      }
      return send(200, {
        purpose: 'agent',
        memoryBlock: startBlock,
        sources: [{ memoryId: 'm1' }],
      });
    }
    if (req.url === '/api/v1/conversations/ingest') {
      const n = Array.isArray(body && body.messages) ? body.messages.length : 0;
      const offset = (body && body.message_offset) || 0;
      return send(201, {
        success: true,
        truncated: false,
        next_message_index: null,
        next_message_offset: null,
        stored_through_offset: offset + n,
        windows_created: 1,
        windows_existing: 0,
        windows_failed: 0,
      });
    }
    send(404, { error: 'NOT_FOUND' });
  });
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-codex-live-'));
const HOME = path.join(ROOT, 'home');
const CODEX_HOME = path.join(HOME, '.codex');
const WORK = path.join(ROOT, 'repo');

function setUp(modelPort) {
  fs.mkdirSync(path.join(CODEX_HOME, 'piyapi'), { recursive: true });
  fs.copyFileSync(HOOK, path.join(CODEX_HOME, 'piyapi', 'piyapi-hook.cjs'));
  fs.copyFileSync(HOOKS_JSON, path.join(CODEX_HOME, 'hooks.json'));
  fs.writeFileSync(
    path.join(CODEX_HOME, 'config.toml'),
    [
      'model = "stub-model"',
      'model_provider = "stub"',
      'check_for_update_on_startup = false',
      '[model_providers.stub]',
      'name = "stub"',
      `base_url = "http://127.0.0.1:${modelPort}/v1"`,
      'wire_api = "responses"',
      'env_key = "PIYAPI_LIVE_STUB_KEY"',
      '',
    ].join('\n')
  );
  fs.mkdirSync(WORK, { recursive: true });
  const git = (...args) => spawnSync('git', args, { cwd: WORK, encoding: 'utf8' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/example/codex-live-probe.git');
  fs.writeFileSync(path.join(WORK, 'README.md'), 'probe\n');
  git('add', 'README.md');
  git('-c', 'user.email=probe@example.invalid', '-c', 'user.name=probe', 'commit', '-qm', 'init');
}

/**
 * One `codex exec` (args after `exec`), resolved with its exit code and output.
 * @param bypass Run untrusted hooks (--dangerously-bypass-hook-trust); false: Codex's own trust check applies
 */
function codex(args, apiPort, extraEnv = {}, bypass = true, onChild = null) {
  return new Promise((resolve) => {
    const child = spawn(
      CODEX,
      [
        'exec',
        ...(bypass ? ['--dangerously-bypass-hook-trust'] : []),
        '--skip-git-repo-check',
        ...args,
      ],
      {
        cwd: WORK,
        env: {
          PATH: process.env.PATH,
          HOME,
          CODEX_HOME,
          PIYAPI_LIVE_STUB_KEY: 'stub',
          PIYAPI_API_KEY: 'pk_test_codex_live',
          PIYAPI_BASE_URL: `http://127.0.0.1:${apiPort}`,
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    if (onChild) {
      onChild(child);
    }
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ingests = () => apiRequests.filter((r) => r.url === '/api/v1/conversations/ingest');
/** Prompt recall asks /ask with the person's prompt; a session's start asks it for "Decisions, conventions, ...". */
const isRecall = (r) =>
  r.url === '/api/v1/ask' && !String(r.body && r.body.query).startsWith('Decisions, conventions');
const searches = () => apiRequests.filter(isRecall);

/** Waits (up to 15 s) for the detached sender to deliver `count` ingest requests in all. */
async function waitForIngests(count) {
  for (let i = 0; i < 60 && ingests().length < count; i++) {
    await sleep(250);
  }
  return ingests().length;
}

/** The developer messages of one model request, as text. */
function developerText(body) {
  return ((body && body.input) || [])
    .filter((item) => item.type === 'message' && item.role === 'developer')
    .map((item) => (item.content || []).map((c) => c.text || '').join(' '));
}

const sentText = () =>
  ingests()
    .flatMap((r) => (r.body && r.body.messages) || [])
    .map((m) => m.content)
    .join('\n');

/**
 * Runs `fn` with a second, non-PiyAPI hook beside PiyAPI's (as a company policy hook would be): it blocks any prompt
 * containing BLOCKME, and with PIYAPI_LIVE_CONTINUE=1 it makes Codex continue a turn once at Stop.
 */
async function withPolicyHook(fn) {
  const policy = path.join(HOME, 'policy-hook.cjs');
  fs.writeFileSync(
    policy,
    [
      "let d = '';",
      "process.stdin.on('data', (c) => (d += c)).on('end', () => {",
      "  const i = JSON.parse(d || '{}');",
      "  if (i.hook_event_name === 'UserPromptSubmit' && /BLOCKME/.test(i.prompt || '')) {",
      "    process.stdout.write(JSON.stringify({ decision: 'block', reason: 'blocked by the test policy' }));",
      "  } else if (i.hook_event_name === 'Stop' && process.env.PIYAPI_LIVE_CONTINUE === '1' && !i.stop_hook_active) {",
      "    process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Add one more line.' }));",
      '  }',
      '  process.exit(0);',
      '});',
      '',
    ].join('\n')
  );
  const file = path.join(CODEX_HOME, 'hooks.json');
  const original = fs.readFileSync(file, 'utf8');
  const config = JSON.parse(original);
  const handler = { type: 'command', command: `node ${JSON.stringify(policy)}`, timeout: 5 };
  config.hooks.UserPromptSubmit.push({ hooks: [handler] });
  config.hooks.Stop.push({ hooks: [handler] });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  try {
    return await fn();
  } finally {
    fs.writeFileSync(file, original);
  }
}

async function main() {
  const modelPort = await listen(model);
  const apiPort = await listen(api);
  setUp(modelPort);
  const version = spawnSync(CODEX, ['--version'], { encoding: 'utf8' }).stdout.trim();
  console.log(`Codex: ${CODEX} (${version})`);

  // 1. A plain turn: captured with its reply, in the repository namespace; the notes block reaches the model.
  let run = await codex(['Remember: deploys go through scripts/deploy.sh'], apiPort);
  check('turn 1: codex exec succeeded', run.code === 0, run.out.slice(-400));
  check(
    'turn 1: SessionStart, prompt and Stop hooks ran',
    ['SessionStart', 'UserPromptSubmit', 'Stop'].every((e) =>
      run.out.includes(`hook: ${e} Completed`)
    ),
    run.out.slice(-600)
  );
  await waitForIngests(1);
  const first = ingests()[0];
  const firstMessages = (first && first.body && first.body.messages) || [];
  check(
    'turn 1: prompt and reply sent together',
    firstMessages.length === 2 &&
      firstMessages[0].role === 'user' &&
      firstMessages[0].content.includes('scripts/deploy.sh') &&
      firstMessages[1].role === 'assistant' &&
      firstMessages[1].content === 'stub reply 1',
    JSON.stringify(firstMessages).slice(0, 300)
  );
  check(
    'turn 1: sent to the repository namespace',
    Boolean(first && /^repo\.codex-live-probe-[0-9a-f]+$/.test(first.body.namespace)),
    first && first.body.namespace
  );
  check(
    'turn 1: notes block reached the model',
    developerText(modelRequests[0]).some((t) => t.includes('STARTNOTE')),
    developerText(modelRequests[0]).join(' | ').slice(0, 300)
  );

  // 2. #nosave: nothing sent, nothing searched (prompt recall on, so a search would show).
  const before = ingests().length;
  run = await codex(['#nosave the launch codename is ZEBRA42'], apiPort, {
    PIYAPI_HOOKS_PROMPT_RECALL: 'true',
  });
  check('turn 2: codex exec succeeded', run.code === 0, run.out.slice(-400));
  await sleep(3000);
  check(
    'turn 2: #nosave turn not sent',
    ingests().length === before && !sentText().includes('ZEBRA42')
  );
  check('turn 2: #nosave prompt not searched', searches().length === 0);

  // 3. <private> text is sent as [private].
  run = await codex(
    ['the staging password is <private>HUNTER2</private> and the host is db1'],
    apiPort
  );
  check('turn 3: codex exec succeeded', run.code === 0, run.out.slice(-400));
  await waitForIngests(before + 1);
  const sent = sentText();
  check(
    'turn 3: private span sent as [private]',
    sent.includes('the staging password is [private] and the host is db1') &&
      !sent.includes('HUNTER2'),
    sent.slice(-300)
  );

  // 4. The next session opens with the handoff, which holds neither the private nor the #nosave text.
  const modelBefore = modelRequests.length;
  run = await codex(['what did we decide about deploys?'], apiPort, {
    PIYAPI_HOOKS_PROMPT_RECALL: 'true',
  });
  check('turn 4: codex exec succeeded', run.code === 0, run.out.slice(-400));
  const dev4 = developerText(modelRequests[modelBefore]).join('\n');
  check(
    'turn 4: handoff from the last session reached the model',
    dev4.includes('Where the last session here ended') && dev4.includes('[private]'),
    dev4.slice(0, 400)
  );
  check('turn 4: handoff holds no private or #nosave text', !/HUNTER2|ZEBRA42/.test(dev4));
  // 5. Prompt recall searched with the prompt, and its note reached the model.
  const search = searches()[0];
  check(
    'turn 4: prompt recall searched with the prompt',
    Boolean(search && search.body.query === 'what did we decide about deploys?'),
    JSON.stringify(search && search.body)
  );
  check('turn 4: recalled note reached the model', dev4.includes('SEARCHNOTE'), dev4.slice(-300));

  // 6. A resumed session: no second handoff.
  const resumeBefore = modelRequests.length;
  run = await codex(['resume', '--last', 'and one more question'], apiPort);
  check('resume: codex exec succeeded', run.code === 0, run.out.slice(-400));
  const resumed = modelRequests[resumeBefore];
  const handoffs = developerText(resumed).filter((t) =>
    t.includes('Where the last session here ended')
  );
  check('resume: no second handoff', handoffs.length <= 1, `${handoffs.length} handoff messages`);
  // Codex replays the session's history, the notes it was given at startup included: the same notes are not added
  // again (before 22 Dec 2026 they were, up to ~2,400 tokens per resume).
  const notesBlocks = (body) =>
    developerText(body).filter((t) => t.includes('What PiyAPI remembers about this repository'));
  check(
    'resume: the same notes are not given twice',
    notesBlocks(resumed).length === 1,
    `${notesBlocks(resumed).length} notes blocks`
  );
  await waitForIngests(ingests().length + 1);
  check('resume: the new turn was sent', sentText().includes('and one more question'));
  // Notes that changed since the session began arrive once more, marked as replacing the earlier copy.
  const keptBlock = startBlock;
  const newBlock = '- [2026-12-22] NEWNOTE deploys go through the autodeploy timer';
  startBlock = newBlock;
  const resumeAgain = modelRequests.length;
  run = await codex(['resume', '--last', 'and a last one'], apiPort);
  startBlock = keptBlock;
  const again = notesBlocks(modelRequests[resumeAgain]);
  check(
    'resume: changed notes arrive, marked as replacing the earlier copy',
    run.code === 0 &&
      again.length === 2 &&
      again[1].includes('NEWNOTE') &&
      again[1].includes('replaces the notes given earlier'),
    `${again.length} notes blocks; last: ${(again[again.length - 1] || '').slice(0, 200)}`
  );

  // 6b. A fork: a new session with the parent's history. The parent last holds NEWNOTE (the replacement above), and
  // the server gives NEWNOTE: nothing is added.
  /** Session ids by rollout file, oldest first (the file name starts with the creation time). */
  const sessionIds = () => {
    const found = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(f);
        } else if (/^rollout-.*\.jsonl$/.test(e.name)) {
          found.push(e.name);
        }
      }
    };
    walk(path.join(CODEX_HOME, 'sessions'));
    return found.sort().map((n) => /([0-9a-f-]{36})\.jsonl$/.exec(n)[1]);
  };
  const byMtime = (id) => {
    let t = 0;
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(f);
        } else if (e.name.endsWith(`${id}.jsonl`)) {
          t = fs.statSync(f).mtimeMs;
        }
      }
    };
    walk(path.join(CODEX_HOME, 'sessions'));
    return t;
  };
  const parentId = sessionIds().sort((a, b) => byMtime(b) - byMtime(a))[0];
  const idsBeforeFork = new Set(sessionIds());
  startBlock = newBlock;
  const forkBefore = modelRequests.length;
  run = await codex(['fork', parentId, 'a question in the fork'], apiPort);
  const forked = modelRequests[forkBefore];
  check(
    'fork: codex exec fork succeeded and kept the parent history',
    run.code === 0 && Boolean(forked) && JSON.stringify(forked).includes('and a last one'),
    run.out.slice(-300)
  );
  // The parent (the session resumed above) ended with two blocks: its first notes and their replacement.
  check(
    'fork: no notes added to the parent history it carries',
    Boolean(forked) && notesBlocks(forked).length === again.length,
    forked && `${notesBlocks(forked).length} notes blocks; the parent had ${again.length}`
  );
  // A resume of that fork: its history holds what it inherited, so nothing is added (fifth review: it got a copy).
  const forkId = sessionIds().find((id) => !idsBeforeFork.has(id));
  const forkResumeBefore = modelRequests.length;
  run = await codex(['resume', String(forkId), 'a question after resuming the fork'], apiPort);
  const forkResumed = modelRequests[forkResumeBefore];
  check(
    'fork: resuming the fork adds no notes',
    run.code === 0 &&
      Boolean(forkResumed) &&
      Boolean(forked) &&
      notesBlocks(forkResumed).length === notesBlocks(forked).length,
    forkResumed ? `${notesBlocks(forkResumed).length} notes blocks` : run.out.slice(-300)
  );
  // A fork of the first session, which holds only STARTNOTE, while the server gives NEWNOTE (another session was
  // given it since): NEWNOTE arrives, marked as replacing (fifth review: it was suppressed).
  const firstId = sessionIds()[0];
  const oldForkBefore = modelRequests.length;
  run = await codex(['fork', firstId, 'a question in a fork of the first session'], apiPort);
  const oldFork = notesBlocks(modelRequests[oldForkBefore]);
  check(
    'fork: a fork of an older session gets the notes given since, marked as replacing',
    run.code === 0 &&
      oldFork.length === 2 &&
      oldFork[0].includes('STARTNOTE') &&
      oldFork[1].includes('NEWNOTE') &&
      oldFork[1].includes('replaces the notes given earlier'),
    `${oldFork.length} notes blocks; last: ${(oldFork[oldFork.length - 1] || '').slice(0, 200)}`
  );
  startBlock = keptBlock;

  // 6c. Ctrl-C mid-turn: Codex sends Interrupt, not Stop; the turn's prompt is kept (no reply) and sent.
  slowSeen = false;
  const sentBeforeInterrupt = ingests().length;
  let interrupted = null;
  const runInterrupted = codex(['SLOWTURN rename the queue module'], apiPort, {}, true, (c) => {
    interrupted = c;
  });
  for (let i = 0; i < 100 && !slowSeen; i++) {
    await sleep(100);
  }
  await sleep(300);
  if (interrupted) {
    interrupted.kill('SIGINT');
  }
  run = await runInterrupted;
  await waitForIngests(sentBeforeInterrupt + 1);
  const afterInterrupt = ingests()
    .slice(sentBeforeInterrupt)
    .flatMap((r) => (r.body && r.body.messages) || []);
  const at = afterInterrupt.findIndex((m) => String(m.content).includes('SLOWTURN'));
  check(
    "interrupt: the stopped turn's prompt was kept and sent, closed by the interrupted marker",
    slowSeen &&
      at >= 0 &&
      afterInterrupt[at].role === 'user' &&
      Boolean(afterInterrupt[at + 1]) &&
      afterInterrupt[at + 1].role === 'assistant' &&
      afterInterrupt[at + 1].content === '[Interrupted by the user before the turn finished]',
    `slow request seen: ${slowSeen}; exit ${run.code}; ${JSON.stringify(afterInterrupt).slice(0, 300)}`
  );

  // 7. A prompt another hook blocks is never sent, not even with the next turn that is.
  await withPolicyHook(async () => {
    const modelBlocked = modelRequests.length;
    run = await codex(['BLOCKME the vault code is 7781'], apiPort);
    check(
      'blocked prompt: Codex did not run the turn',
      !modelRequests.slice(modelBlocked).some((b) => JSON.stringify(b).includes('vault code')),
      run.out.slice(-300)
    );
    const ingestsBefore = ingests().length;
    // Prompt recall is asked for, but another prompt hook is registered: the hook must not search.
    run = await codex(['a turn after the blocked one'], apiPort, {
      PIYAPI_HOOKS_PROMPT_RECALL: 'true',
    });
    check('blocked prompt: the next turn ran', run.code === 0, run.out.slice(-400));
    await waitForIngests(ingestsBefore + 1);
    const text = sentText();
    check(
      'blocked prompt: never sent; the next turn was',
      !text.includes('vault code') && text.includes('a turn after the blocked one'),
      text.slice(-300)
    );
    check(
      'blocked prompt: prompt recall stays off beside another prompt hook',
      searches().length === 1,
      `${searches().length} searches`
    );

    // 8. A Stop hook that makes Codex continue: the prompt is sent once, with the reply Codex ended the turn on.
    const ingestsBeforeContinue = ingests().length;
    const modelBeforeContinue = modelRequests.length;
    run = await codex(['write one line about deploys'], apiPort, { PIYAPI_LIVE_CONTINUE: '1' });
    check('continued turn: codex exec succeeded', run.code === 0, run.out.slice(-400));
    const calls = modelRequests.length - modelBeforeContinue;
    check('continued turn: Codex called the model twice', calls === 2, `${calls} model calls`);
    await waitForIngests(ingestsBeforeContinue + 1);
    await sleep(2500); // a second, wrong send would arrive in this time
    const messages = ingests()
      .slice(ingestsBeforeContinue)
      .flatMap((r) => (r.body && r.body.messages) || []);
    const prompts = messages.filter((m) => m.content.includes('write one line about deploys'));
    const finalReply = `stub reply ${modelRequests.length}`;
    if (process.env.PIYAPI_LIVE_VERBOSE) {
      console.log('continued turn sent:', JSON.stringify(messages));
    }
    check(
      'continued turn: prompt sent once, with the final reply',
      prompts.length === 1 &&
        messages.some((m) => m.role === 'assistant' && m.content === finalReply),
      JSON.stringify(messages.map((m) => [m.role, m.content.slice(0, 50)]))
    );
  });

  // 9. Startup notes in CJK larger than Codex's cap arrive whole-character and within 9,000 bytes.
  startBlock = [
    `- [2026-12-01] ${'部署は必ず scripts/deploy.sh を使う。'.repeat(120)}`,
    `- [2026-12-02] ${'テストは pnpm で実行する。'.repeat(120)}`,
  ].join('\n');
  const modelBeforeCjk = modelRequests.length;
  run = await codex(['a question in a session with long notes'], apiPort);
  check('CJK notes: codex exec succeeded', run.code === 0, run.out.slice(-400));
  const notes = developerText(modelRequests[modelBeforeCjk]).find((t) =>
    t.includes('What PiyAPI remembers')
  );
  check(
    'CJK notes: the notes block reached the model as text',
    Boolean(notes),
    run.out.slice(-300)
  );
  check(
    'CJK notes: within 9,000 bytes, no broken characters',
    Boolean(notes) && Buffer.byteLength(notes) <= 9000 && !notes.includes('\uFFFD'),
    notes && `${Buffer.byteLength(notes)} bytes`
  );
  check('CJK notes: notes were kept', Boolean(notes) && notes.includes('部署は必ず'));

  // 10. Hook trust as Codex applies it (no bypass), and as `piyapi status` reports it.
  const statusLib = path.join(PKG, 'dist', 'hooks.js');
  if (!fs.existsSync(statusLib)) {
    console.log('SKIPPED  hook trust: build the package first (dist/hooks.js)');
    return;
  }
  const { hooksStatus, codexHookHash } = require(statusLib);
  const trustOf = () =>
    hooksStatus({ home: HOME, cwd: WORK, env: { CODEX_HOME }, claudePlugins: () => [] }).find(
      (r) => r.app === 'codex' && r.scope === 'user'
    ).codex_trust;
  const tomlFile = path.join(CODEX_HOME, 'config.toml');
  const baseToml = fs.readFileSync(tomlFile, 'utf8');
  const hooksFile = path.join(CODEX_HOME, 'hooks.json');
  const shipped = fs.readFileSync(hooksFile, 'utf8');
  const asks = () => apiRequests.filter((r) => r.url === '/api/v1/ask').length;

  let t = trustOf();
  check(
    'trust: status names all six hooks untrusted on a fresh install',
    Boolean(t) && t.untrusted.length === 6,
    JSON.stringify(t)
  );
  let asksBefore = asks();
  let ingestsBefore = ingests().length;
  run = await codex(['UNTRUSTEDTURN hello'], apiPort, {}, false);
  await sleep(2000);
  check(
    'trust: Codex ran none of them while untrusted (no notes lookup, nothing sent)',
    run.code === 0 &&
      asks() === asksBefore &&
      !ingests()
        .slice(ingestsBefore)
        .some((r) => JSON.stringify(r.body).includes('UNTRUSTEDTURN')),
    run.out.slice(-300)
  );

  // Trust records with the hashes status computes, in the form Codex writes them.
  const doc = JSON.parse(shipped);
  const label = {
    SessionStart: 'session_start',
    UserPromptSubmit: 'user_prompt_submit',
    Stop: 'stop',
    Interrupt: 'interrupt',
    SessionEnd: 'session_end',
  };
  const real = fs.realpathSync(hooksFile);
  const records = Object.entries(doc.hooks)
    .flatMap(([event, groups]) =>
      groups[0].hooks.map(
        (h, i) =>
          `[hooks.state.${JSON.stringify(`${real}:${label[event]}:0:${i}`)}]\ntrusted_hash = "${codexHookHash(event, groups[0].matcher, h)}"\n`
      )
    )
    .join('\n');
  fs.writeFileSync(tomlFile, `${baseToml}\n${records}`);
  t = trustOf();
  check('trust: status reports nothing once they are trusted', t === undefined, JSON.stringify(t));
  asksBefore = asks();
  ingestsBefore = ingests().length;
  run = await codex(['TRUSTEDTURN hello'], apiPort, {}, false);
  await waitForIngests(ingestsBefore + 1);
  check(
    'trust: Codex ran them with those hashes (notes looked up, the turn sent)',
    run.code === 0 &&
      asks() > asksBefore &&
      ingests()
        .slice(ingestsBefore)
        .some((r) => JSON.stringify(r.body).includes('TRUSTEDTURN')),
    run.out.slice(-300)
  );

  // A hook rewritten after it was trusted: Codex skips it, and status says so.
  const changed = JSON.parse(shipped);
  changed.hooks.Stop[0].hooks[0].timeout = 11;
  fs.writeFileSync(hooksFile, JSON.stringify(changed, null, 2));
  t = trustOf();
  check(
    'trust: status names the rewritten Stop hook as changed since trusted',
    Boolean(t) && t.modified.join() === 'Stop' && t.untrusted.length === 0,
    JSON.stringify(t)
  );
  asksBefore = asks();
  ingestsBefore = ingests().length;
  run = await codex(['MODIFIEDTURN hello'], apiPort, {}, false);
  await sleep(2500);
  check(
    'trust: Codex skipped the rewritten Stop hook (the turn was not finished and sent) but ran the others',
    run.code === 0 &&
      asks() > asksBefore &&
      !ingests()
        .slice(ingestsBefore)
        .some((r) => JSON.stringify(r.body).includes('MODIFIEDTURN')),
    run.out.slice(-300)
  );
  fs.writeFileSync(hooksFile, shipped);
  fs.writeFileSync(tomlFile, baseToml);
}

main()
  .catch((err) => {
    failures++;
    console.error(err);
  })
  .finally(async () => {
    // Detached senders may still be finishing; give them a moment before removing their files.
    await sleep(1500);
    model.close();
    api.close();
    for (let i = 0; i < 30; i++) {
      try {
        fs.rmSync(ROOT, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
    process.exit(failures ? 1 : 0);
  });
