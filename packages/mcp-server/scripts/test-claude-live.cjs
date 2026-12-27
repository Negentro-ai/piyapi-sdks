#!/usr/bin/env node
/**
 * The Claude Code hooks inside a real Claude Code CLI, with nothing leaving the machine.
 *
 *   node scripts/test-claude-live.cjs          (npm run test:claude-live)
 *
 * Runs `claude -p` several times in a throwaway HOME and CLAUDE_CONFIG_DIR. The plugin's shipped
 * integrations/claude-code/hooks/hooks.json is used as it is, written into the throwaway user settings with
 * ${CLAUDE_PLUGIN_ROOT} pointing at a copy of this package's hook script (the plugin itself is not installed: its
 * MCP entry would download the server). Claude Code talks to a local stub Messages API and the hook to a local stub
 * PiyAPI, so no account, key or network is needed and nothing is spent; outbound traffic goes to a closed local proxy.
 *
 * Checks, in order: a headless turn (`claude -p` sends no SessionEnd and kills unfinished async hooks when it exits)
 * is sent with its reply into the repository's namespace, and the notes block reaches the model; the Stop hook does
 * not hold Claude Code while a slow server answers, and the send still lands after Claude Code has exited; a turn made
 * while a parked domain's page answers instead of PiyAPI is sent, once, by the next session; a `#nosave`
 * turn is neither sent nor searched; `<private>` text is sent as `[private]`; the next session opens with "where the
 * last session here ended" without the private or #nosave text; prompt recall searches with the prompt and its notes
 * reach the model; a resumed session gets no second copy of the same notes, and notes that changed since arrive marked
 * as replacing the earlier copy.
 *
 * PIYAPI_LIVE_HOOK=<file> runs another copy of the hook script, and PIYAPI_LIVE_HOOKS_JSON=<file> another hooks.json
 * (an older release, to compare). PIYAPI_LIVE_KEEP=1 keeps the throwaway folder (hook log, transcripts).
 *
 * Claude Code is found from CLAUDE_BIN, then `claude` on PATH. Without one the script prints SKIPPED and exits 0. Not
 * part of `npm test` (it depends on the machine having Claude Code); run it after a hook change. Checked with Claude
 * Code 2.1.197 (22 Dec 2026).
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
const HOOKS_JSON =
  process.env.PIYAPI_LIVE_HOOKS_JSON ||
  path.join(REPO_ROOT, 'integrations', 'claude-code', 'hooks', 'hooks.json');

function findClaude() {
  const candidates = [process.env.CLAUDE_BIN];
  const which = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
  if (which.status === 0) {
    candidates.push(which.stdout.trim());
  }
  return candidates.find((c) => c && fs.existsSync(c)) || null;
}

const CLAUDE = findClaude();
if (!CLAUDE) {
  console.log('SKIPPED: no Claude Code CLI found (set CLAUDE_BIN to run this check)');
  process.exit(0);
}

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) {
    failures++;
  }
}

const readBody = (req) =>
  new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        resolve(null);
      }
    });
  });

// --- stub Messages API: one canned reply per request, every request body kept ---
const modelRequests = [];
const model = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(req.url)) {
    const tokens = /^\/v1\/messages\/count_tokens/.test(req.url);
    res.writeHead(tokens ? 200 : 404, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify(
        tokens ? { input_tokens: 100 } : { type: 'error', error: { type: 'not_found_error' } }
      )
    );
  }
  modelRequests.push(body);
  const n = modelRequests.length;
  const text = `STUBREPLY ${n}`;
  const msg = {
    id: `msg_${n}`,
    type: 'message',
    role: 'assistant',
    model: (body && body.model) || 'stub',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
  if (!(body && body.stream)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(msg));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', {
    message: {
      ...msg,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  event('content_block_stop', { index: 0 });
  event('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  event('message_stop', {});
  res.end();
});

// --- stub PiyAPI: answers ask, search and ingest; every request kept ---
const apiRequests = [];
let startBlock = '- [2026-12-01] STARTNOTE the team uses pnpm';
let ingestDelayMs = 0;
let parked = false;
let parkedHits = 0;
const api = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (parked) {
    parkedHits += req.url.endsWith('/ingest') ? 1 : 0;
    res.writeHead(405, { 'Content-Type': 'text/html' });
    return res.end('<html>parked</html>');
  }
  const entry = { url: req.url, body, at: Date.now(), doneAt: null };
  apiRequests.push(entry);
  const send = (status, json) => {
    entry.doneAt = Date.now();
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
    return send(200, { purpose: 'agent', memoryBlock: startBlock, sources: [{ memoryId: 'm1' }] });
  }
  if (req.url === '/api/v1/conversations/ingest') {
    const n = Array.isArray(body && body.messages) ? body.messages.length : 0;
    const offset = (body && body.message_offset) || 0;
    const reply = () =>
      send(201, {
        success: true,
        truncated: false,
        next_message_index: null,
        next_message_offset: null,
        stored_through_offset: offset + n,
        windows_created: 1,
        windows_existing: 0,
        windows_failed: 0,
      });
    return ingestDelayMs ? setTimeout(reply, ingestDelayMs) : reply();
  }
  send(404, { error: 'NOT_FOUND' });
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-claude-live-'));
const HOME = path.join(ROOT, 'home');
const CONFIG = path.join(HOME, '.claude');
const PLUGIN = path.join(ROOT, 'plugin');
const WORK = path.join(ROOT, 'repo');

function setUp() {
  fs.mkdirSync(path.join(PLUGIN, 'scripts'), { recursive: true });
  fs.copyFileSync(HOOK, path.join(PLUGIN, 'scripts', 'piyapi-hook.cjs'));
  const shipped = fs.readFileSync(HOOKS_JSON, 'utf8').split('${CLAUDE_PLUGIN_ROOT}').join(PLUGIN);
  fs.mkdirSync(CONFIG, { recursive: true });
  fs.writeFileSync(
    path.join(CONFIG, 'settings.json'),
    JSON.stringify({ hooks: JSON.parse(shipped).hooks }, null, 2)
  );
  fs.mkdirSync(WORK, { recursive: true });
  const git = (...args) => spawnSync('git', args, { cwd: WORK, encoding: 'utf8' });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/example/claude-live-probe.git');
  fs.writeFileSync(path.join(WORK, 'README.md'), 'probe\n');
  git('add', 'README.md');
  git('-c', 'user.email=probe@example.invalid', '-c', 'user.name=probe', 'commit', '-qm', 'init');
}

/** One `claude -p` (args after -p), resolved with its exit code, output, parsed result and the time it exited. */
function claude(args, modelPort, apiPort, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(CLAUDE, ['-p', '--output-format', 'json', ...args], {
      cwd: WORK,
      env: {
        PATH: process.env.PATH,
        HOME,
        CLAUDE_CONFIG_DIR: CONFIG,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`,
        ANTHROPIC_API_KEY: 'sk-ant-stub-not-a-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_ERROR_REPORTING: '1',
        // Anything that is not the two stubs goes to a closed port.
        HTTPS_PROXY: 'http://127.0.0.1:9',
        HTTP_PROXY: 'http://127.0.0.1:9',
        NO_PROXY: '127.0.0.1,localhost',
        PIYAPI_API_KEY: 'pk_test_claude_live',
        PIYAPI_BASE_URL: `http://127.0.0.1:${apiPort}`,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      let result = null;
      try {
        result = JSON.parse(out.trim().split('\n').pop());
      } catch {
        result = null;
      }
      resolve({ code, out, result, exitedAt: Date.now() });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ingests = () => apiRequests.filter((r) => r.url === '/api/v1/conversations/ingest');
/** Prompt recall asks /ask with the person's prompt; a session's start asks it for "Decisions, conventions, ...". */
const isRecall = (r) =>
  r.url === '/api/v1/ask' && !String(r.body && r.body.query).startsWith('Decisions, conventions');
const searches = () => apiRequests.filter(isRecall);
const sentMessages = () => ingests().flatMap((r) => (r.body && r.body.messages) || []);
const sentText = () =>
  sentMessages()
    .map((m) => m.content)
    .join('\n');

/** Waits (up to 20 s) until `pred` holds. */
async function waitUntil(pred) {
  for (let i = 0; i < 80 && !pred(); i++) {
    await sleep(250);
  }
  return pred();
}

/** The model request of a turn: the last one whose newest user message holds `marker`. */
function turnRequest(marker) {
  const lastUser = (b) =>
    [...((b && b.messages) || [])].reverse().find((m) => m.role === 'user') || null;
  return [...modelRequests].reverse().find((b) => JSON.stringify(lastUser(b)).includes(marker));
}

const NOTES_TITLE = /What PiyAPI remembers about this repository/g;
const notesCount = (b) => (JSON.stringify((b && b.messages) || []).match(NOTES_TITLE) || []).length;

async function main() {
  const modelPort = await listen(model);
  const apiPort = await listen(api);
  setUp();
  const version = spawnSync(CLAUDE, ['--version'], { encoding: 'utf8' }).stdout.trim();
  console.log(`Claude Code: ${CLAUDE} (${version})`);

  // 1. One headless turn: claude -p sends no SessionEnd and kills unfinished async hooks when it exits, so before
  // 22 Dec 2026 such a turn was never sent. Now the Stop hook hands every such turn to a detached sender.
  let run = await claude(['Remember: deploys go through scripts/deploy.sh'], modelPort, apiPort);
  check('turn 1: claude -p succeeded', run.code === 0 && Boolean(run.result), run.out.slice(-400));
  const sid = run.result && run.result.session_id;
  const req1 = turnRequest('scripts/deploy.sh');
  check(
    'turn 1: notes block reached the model',
    Boolean(req1) && JSON.stringify(req1.messages).includes('STARTNOTE'),
    req1 ? JSON.stringify(req1.messages).slice(0, 300) : 'no model request for the turn'
  );
  await waitUntil(() => sentText().includes('scripts/deploy.sh'));
  const first = ingests()[0];
  const firstMessages = (first && first.body && first.body.messages) || [];
  check(
    'turn 1: the headless turn was sent, prompt and reply together',
    firstMessages.length === 2 &&
      firstMessages[0].role === 'user' &&
      firstMessages[0].content.includes('scripts/deploy.sh') &&
      firstMessages[1].role === 'assistant' &&
      /^STUBREPLY \d+$/.test(firstMessages[1].content),
    JSON.stringify(firstMessages).slice(0, 300)
  );
  check(
    'turn 1: sent to the repository namespace',
    Boolean(first && /^repo\.claude-live-probe-[0-9a-f]+$/.test(first.body.namespace)),
    first && first.body.namespace
  );

  // 2. A slow server: Claude Code exits without waiting for the send, and the send still lands afterwards.
  ingestDelayMs = 3000;
  const t0 = Date.now();
  run = await claude(['SLOWSERVER what is in the README?'], modelPort, apiPort);
  const slowDone = await waitUntil(() =>
    ingests().some((r) => r.doneAt && JSON.stringify(r.body).includes('SLOWSERVER'))
  );
  const slow = ingests().find((r) => JSON.stringify(r.body).includes('SLOWSERVER'));
  ingestDelayMs = 0;
  check(
    'slow server: Claude Code exited before the send finished, and the send landed after it',
    run.code === 0 && slowDone && Boolean(slow) && slow.doneAt > run.exitedAt,
    `claude ran ${run.exitedAt - t0} ms; send finished ${slow && slow.doneAt ? slow.doneAt - run.exitedAt : '?'} ms after it exited`
  );

  // A page answers instead of PiyAPI (an expired domain): the turn stays, and the next session sends it once.
  parked = true;
  run = await claude(['OUTAGETURN which port does the API use?'], modelPort, apiPort);
  await waitUntil(() => parkedHits > 0);
  await sleep(1500);
  parked = false;
  check(
    'outage: claude -p succeeded, and nothing was taken for a save',
    run.code === 0 && parkedHits > 0 && !sentText().includes('OUTAGETURN'),
    run.out.slice(-400)
  );
  run = await claude(['AFTEROUTAGE hello again'], modelPort, apiPort);
  await waitUntil(() => sentText().includes('OUTAGETURN') && sentText().includes('AFTEROUTAGE'));
  await sleep(1000);
  const late = ingests().filter((r) => JSON.stringify(r.body).includes('OUTAGETURN'));
  check(
    'outage: the next session sent it once, prompt and reply, as its own conversation',
    late.length === 1 &&
      late[0].body.messages.length === 2 &&
      /^STUBREPLY/.test(late[0].body.messages[1].content) &&
      !JSON.stringify(late[0].body).includes('AFTEROUTAGE'),
    JSON.stringify(late.map((r) => r.body)).slice(0, 400)
  );

  // 3. #nosave: nothing sent, nothing searched (prompt recall on, so a search would show).
  const before = ingests().length;
  run = await claude(['#nosave the launch codename is ZEBRA42'], modelPort, apiPort, {
    PIYAPI_HOOKS_PROMPT_RECALL: 'true',
  });
  check('turn 3: claude -p succeeded', run.code === 0, run.out.slice(-400));
  await sleep(3000);
  check(
    'turn 3: #nosave turn not sent',
    ingests().length === before && !sentText().includes('ZEBRA42'),
    sentText().slice(-300)
  );
  check('turn 3: #nosave prompt not searched', searches().length === 0);

  // 4. <private> text is sent as [private].
  run = await claude(
    ['the staging password is <private>HUNTER2</private> and the host is db1'],
    modelPort,
    apiPort
  );
  check('turn 4: claude -p succeeded', run.code === 0, run.out.slice(-400));
  await waitUntil(() => sentText().includes('the host is db1'));
  const sent = sentText();
  check(
    'turn 4: private span sent as [private]',
    sent.includes('the staging password is [private] and the host is db1') &&
      !sent.includes('HUNTER2'),
    sent.slice(-300)
  );

  // 5. The next session opens with the handoff (no private or #nosave text); prompt recall searches with the prompt.
  run = await claude(['what did we decide about deploys?'], modelPort, apiPort, {
    PIYAPI_HOOKS_PROMPT_RECALL: 'true',
  });
  check('turn 5: claude -p succeeded', run.code === 0, run.out.slice(-400));
  const req5 = turnRequest('what did we decide about deploys?');
  const ctx5 = JSON.stringify((req5 && req5.messages) || []);
  check(
    'turn 5: handoff from the last session reached the model',
    ctx5.includes('Where the last session here ended') && ctx5.includes('[private]'),
    ctx5.slice(0, 400)
  );
  check('turn 5: handoff holds no private or #nosave text', !/HUNTER2|ZEBRA42/.test(ctx5));
  const search = searches()[0];
  check(
    'turn 5: prompt recall searched with the prompt',
    Boolean(search && search.body.query === 'what did we decide about deploys?'),
    JSON.stringify(search && search.body)
  );
  check('turn 5: recalled note reached the model', ctx5.includes('SEARCHNOTE'), ctx5.slice(-300));

  // 6. Resume the first session: Claude Code replays the notes it was given, so the same notes are not added again.
  // (A guard, not a before/after: a resume gets no handoff, so the pushed hook printed the same text, and Claude Code
  // drops an exact repeat itself.)
  run = await claude(
    ['--resume', String(sid), 'RESUMEQ and one more question'],
    modelPort,
    apiPort
  );
  check('resume: claude -p --resume succeeded', run.code === 0, run.out.slice(-400));
  const resumed = turnRequest('RESUMEQ');
  check(
    'resume: the same notes are not given twice',
    Boolean(resumed) && notesCount(resumed) === 1,
    resumed ? `${notesCount(resumed)} notes blocks` : 'no model request for the turn'
  );
  // Notes that changed since: the new copy arrives, marked as replacing the earlier one.
  startBlock = '- [2026-12-22] CHANGEDNOTE deploys now go through the autodeploy timer';
  run = await claude(['--resume', String(sid), 'RESUMEQ2 and a last one'], modelPort, apiPort);
  const again = turnRequest('RESUMEQ2');
  const againText = JSON.stringify((again && again.messages) || []);
  check(
    'resume: changed notes arrive, marked as replacing the earlier copy',
    Boolean(again) &&
      notesCount(again) === 2 &&
      againText.includes('CHANGEDNOTE') &&
      againText.includes('replaces the notes given earlier in this session'),
    again ? `${notesCount(again)} notes blocks` : 'no model request for the turn'
  );
  // A fork of that session (a new session id with its history): no notes added to what it carries.
  run = await claude(
    ['--resume', String(sid), '--fork-session', 'FORKQ a question in the fork'],
    modelPort,
    apiPort
  );
  const forked = turnRequest('FORKQ');
  check(
    'fork: claude -p --fork-session succeeded with a new session id',
    run.code === 0 && Boolean(run.result) && run.result.session_id !== sid,
    run.out.slice(-300)
  );
  // Since 2.1.355 (or a little before) the fork's transcript is not there yet when the hook starts, and nothing names the
  // parent: the notes come again, marked as replacing any earlier ones.
  const added = forked ? notesCount(forked) - notesCount(again) : NaN;
  check(
    'fork: no notes added to the history it carries, or marked as replacing them',
    added === 0 ||
      (added === 1 &&
        JSON.stringify(forked.messages).includes(
          'replaces any notes given earlier in this session'
        )),
    forked
      ? `${notesCount(forked)} notes blocks; the parent had ${notesCount(again)}`
      : 'no model request'
  );
  // A fork given newer notes does not change what the parent holds: resuming the parent gives them to it too
  // (fifth review: the fork's record had made the parent skip them).
  startBlock = '- [2026-12-22] FORKNOTE the release branch is cut on Mondays';
  run = await claude(
    ['--resume', String(sid), '--fork-session', 'FORK2Q a question in a second fork'],
    modelPort,
    apiPort
  );
  const fork2 = JSON.stringify((turnRequest('FORK2Q') || {}).messages || []);
  run = await claude(['--resume', String(sid), 'PARENTQ back in the parent'], modelPort, apiPort);
  const parentBack = JSON.stringify((turnRequest('PARENTQ') || {}).messages || []);
  check(
    'fork: a fork given newer notes leaves the parent to get them on its own resume',
    fork2.includes('FORKNOTE') &&
      parentBack.includes('FORKNOTE') &&
      parentBack.includes('replaces the notes given earlier in this session'),
    `fork has FORKNOTE: ${fork2.includes('FORKNOTE')}; parent has FORKNOTE: ${parentBack.includes('FORKNOTE')}`
  );
  // Each resumed turn is sent too.
  await waitUntil(() => sentText().includes('RESUMEQ2'));
  check(
    'resume: the resumed turns were sent',
    sentText().includes('RESUMEQ and one more question') && sentText().includes('RESUMEQ2'),
    sentText().slice(-300)
  );
  await waitUntil(() => sentText().includes('FORK2Q') && sentText().includes('PARENTQ'));
  const texts = sentMessages().map((m) => `${m.role}: ${m.content}`);
  const prompts = texts.filter((t) => t.startsWith('user: '));
  const twice = prompts.filter((t, at) => prompts.indexOf(t) !== at);
  check(
    'fork: the history two forks and four resumes copied was sent once',
    twice.length === 0 && prompts.some((t) => t.includes('FORKQ')),
    `sent twice: ${JSON.stringify(twice).slice(0, 300)}`
  );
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
    if (process.env.PIYAPI_LIVE_KEEP === '1') {
      console.log(`kept ${ROOT}`);
    }
    for (let i = 0; i < 30 && process.env.PIYAPI_LIVE_KEEP !== '1'; i++) {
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
