#!/usr/bin/env node
/**
 * Device sign-in for the installer (`install <app> --login`, RFC 8628, 2026-11-12). A fake API answers the device
 * authorization and token endpoints: the code and link are shown, the browser opener gets the link, pending and
 * slow_down are waited out (slow_down adds 5 s), the key comes back once, denial and expiry end with a clear message,
 * a server without device sign-in says to create a key in the dashboard, and `install cursor --login` writes the new
 * key into Cursor's config without printing it. No network, no real API.
 *
 * Loads ../dist by default; MCP_DIST=<dir> points at another build (so a test build need not replace dist/).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = process.env.MCP_DIST || path.join(__dirname, '..', 'dist');
const { deviceLogin, DeviceLoginError, apiOrigin, safeLink, printable } = require(
  path.join(DIST, 'deviceLogin.js')
);
const { runInstall } = require(path.join(DIST, 'install.js'));

const KEY = 'sk_live_' + 'a'.repeat(64);

/** A fetch that answers from a script: one entry per call, in order. */
function scriptedFetch(script) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: Object.fromEntries(new URLSearchParams(init.body)) });
    const next = script.shift();
    if (!next) throw new Error('unexpected request ' + url);
    return new Response(JSON.stringify(next.body), { status: next.status });
  };
  return { fetch, calls };
}

const started = {
  status: 200,
  body: {
    device_code: 'pydc_x',
    user_code: 'BCDF-GHJK',
    verification_uri: 'https://piyapi.cloud/device',
    verification_uri_complete: 'https://piyapi.cloud/device?code=BCDF-GHJK',
    expires_in: 600,
    interval: 5,
  },
};
const pending = { status: 400, body: { error: 'authorization_pending' } };
const slow = { status: 400, body: { error: 'slow_down' } };
const granted = {
  status: 200,
  body: {
    access_token: KEY,
    token_type: 'Bearer',
    scope: 'memory:read memory:write memory:delete',
    key_id: 'k-1',
    key_prefix: 'sk_live_aaaaaaaa',
    account: 'pi***@example.com',
  },
};

async function main() {
  // 1. The whole flow, with slow_down.
  {
    const { fetch, calls } = scriptedFetch([started, pending, slow, granted]);
    const waits = [];
    const opened = [];
    const lines = [];
    const r = await deviceLogin({
      apiUrl: 'https://api.example.test/api/v1/',
      app: 'cursor',
      fetch,
      sleep: async (ms) => waits.push(ms),
      open: (u) => opened.push(u),
      log: (l) => lines.push(l),
    });
    assert.deepStrictEqual(r, {
      key: KEY,
      keyId: 'k-1',
      keyPrefix: 'sk_live_aaaaaaaa',
      scope: 'memory:read memory:write memory:delete',
      account: 'pi***@example.com',
      dashboard: 'https://piyapi.cloud',
    });
    assert.strictEqual(calls[0].url, 'https://api.example.test/oauth/device_authorization');
    assert.deepStrictEqual(calls[0].body, {
      client_id: 'piyapi-cli',
      app: 'cursor',
      scope: 'memory:read memory:write memory:delete',
    });
    assert.strictEqual(calls[1].url, 'https://api.example.test/oauth/token');
    assert.strictEqual(calls[1].body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
    assert.deepStrictEqual(waits, [5000, 5000, 10000], 'slow_down adds 5 s');
    assert.deepStrictEqual(opened, ['https://piyapi.cloud/device?code=BCDF-GHJK']);
    assert.ok(
      lines.some((l) => l.includes('BCDF-GHJK')) &&
        lines.some((l) => l.includes('piyapi.cloud/device'))
    );
    assert.ok(!lines.join('\n').includes(KEY), 'the key is not printed');
  }

  // 2. Read-only asks for memory:read only; --no-browser opens nothing.
  {
    const { fetch, calls } = scriptedFetch([started, granted]);
    const opened = [];
    await deviceLogin({
      readOnly: true,
      openBrowser: false,
      fetch,
      sleep: async () => {},
      open: (u) => opened.push(u),
      log: () => {},
    });
    assert.strictEqual(calls[0].body.scope, 'memory:read');
    assert.strictEqual(calls[0].url, 'https://api.piyapi.cloud/oauth/device_authorization');
    assert.deepStrictEqual(opened, []);
  }

  // 3. Denied, expired, and a server without device sign-in.
  for (const [answer, code, text] of [
    [{ status: 400, body: { error: 'access_denied' } }, 'access_denied', /denied/],
    [{ status: 400, body: { error: 'expired_token' } }, 'expired_token', /expired/],
  ]) {
    const { fetch } = scriptedFetch([started, answer]);
    await assert.rejects(
      deviceLogin({ fetch, sleep: async () => {}, open: () => {}, log: () => {} }),
      (e) => e instanceof DeviceLoginError && e.code === code && text.test(e.message)
    );
  }
  {
    const { fetch } = scriptedFetch([{ status: 404, body: { error: 'not_found' } }]);
    await assert.rejects(
      deviceLogin({ fetch, sleep: async () => {}, open: () => {}, log: () => {} }),
      (e) => e.code === 'not_available' && /API keys/.test(e.message)
    );
  }
  assert.strictEqual(apiOrigin(' https://x.test/api/v1// '), 'https://x.test');
  assert.strictEqual(apiOrigin(undefined), 'https://api.piyapi.cloud');

  // 4. install cursor --login writes the new key; the key never reaches the log.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-device-login-'));
    try {
      const lines = [];
      const seen = [];
      // --no-hooks: a test build outside the package has no hooks/ folder next to it.
      const code = await runInstall(
        ['cursor', '--login', '--no-hooks'],
        {},
        {
          home,
          cwd: path.join(home, 'project'),
          log: (l) => lines.push(l),
          runCli: () => {},
          deviceLogin: async (opts) => {
            seen.push(opts);
            return {
              key: KEY,
              keyId: 'k-1',
              keyPrefix: 'sk_live_aaaaaaaa',
              scope: 'memory:read memory:write memory:delete',
            };
          },
        }
      );
      assert.strictEqual(code, 0, lines.join('\n'));
      assert.strictEqual(seen[0].app, 'cursor');
      const files = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else files.push(p);
        }
      };
      walk(home);
      assert.ok(
        files.some((f) => fs.readFileSync(f, 'utf8').includes(KEY)),
        'the new key is written into the config'
      );
      assert.ok(lines.some((l) => l.startsWith('Signed in')));
      assert.ok(!lines.join('\n').includes(KEY), 'the key is not printed');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  // 5. --login is one app at a time; --dry-run does not sign in.
  {
    const lines = [];
    let called = 0;
    const io = {
      home: os.tmpdir(),
      log: (l) => lines.push(l),
      runCli: () => {},
      deviceLogin: async () => {
        called++;
        throw new Error('should not be called');
      },
    };
    assert.strictEqual(await runInstall(['cursor', 'windsurf', '--login'], {}, io), 2);
    assert.ok(lines.some((l) => l.includes('one app at a time')));
    assert.strictEqual(await runInstall(['cursor', '--login', '--dry-run'], {}, io), 0);
    assert.strictEqual(called, 0);
  }

  // 6. Server text is untrusted: only https links (http on localhost) are shown or opened, escape codes are removed,
  //    timings are clamped (review of 2026-11-12).
  assert.strictEqual(safeLink('javascript:alert(1)'), null);
  assert.strictEqual(safeLink('http://evil.test/device'), null);
  assert.strictEqual(safeLink('https://user:pw@evil.test/'), null);
  assert.strictEqual(safeLink('file:///etc/passwd'), null);
  assert.strictEqual(safeLink('http://localhost:3000/device'), 'http://localhost:3000/device');
  assert.strictEqual(
    safeLink('https://piyapi.cloud/device?code=A&calc'),
    'https://piyapi.cloud/device?code=A&calc'
  );
  assert.strictEqual(printable('BCDF\u001b[2J-GHJK\u202e'), 'BCDF[2J-GHJK');
  {
    const bad = { ...started, body: { ...started.body, verification_uri: 'javascript:alert(1)' } };
    bad.body.verification_uri_complete = 'javascript:alert(1)';
    const { fetch } = scriptedFetch([bad]);
    const opened = [];
    await assert.rejects(
      deviceLogin({ fetch, sleep: async () => {}, open: (u) => opened.push(u), log: () => {} }),
      (e) => e.code === 'start_failed'
    );
    assert.deepStrictEqual(opened, [], 'an unsafe link is never opened');
  }
  {
    // A bad complete link falls back to the plain one; escape codes in the code are not printed.
    const odd = {
      ...started,
      body: {
        ...started.body,
        user_code: 'BCDF-GHJK\u001b]0;pwned\u0007',
        verification_uri_complete: 'http://evil.test/x',
        interval: 0.001,
        expires_in: 10 ** 9,
      },
    };
    const { fetch } = scriptedFetch([odd, granted]);
    const opened = [];
    const lines = [];
    const waits = [];
    await deviceLogin({
      fetch,
      sleep: async (ms) => waits.push(ms),
      open: (u) => opened.push(u),
      log: (l) => lines.push(l),
    });
    assert.deepStrictEqual(opened, ['https://piyapi.cloud/device']);
    assert.ok(!lines.join('\n').includes('\u001b'), 'no escape codes printed');
    assert.deepStrictEqual(waits, [1000], 'interval clamped to at least 1 s');
  }
  {
    const huge = { ...started, body: { ...started.body, interval: 10 ** 6 } };
    const { fetch } = scriptedFetch([huge, granted]);
    const waits = [];
    await deviceLogin({
      fetch,
      sleep: async (ms) => waits.push(ms),
      open: () => {},
      log: () => {},
    });
    assert.deepStrictEqual(waits, [120000], 'interval clamped to at most 120 s');
  }
  // The key limit comes back as access_denied with the reason.
  {
    const limit = {
      status: 400,
      body: {
        error: 'access_denied',
        error_description: 'This account has the maximum number of API keys.',
      },
    };
    const { fetch } = scriptedFetch([started, limit]);
    await assert.rejects(
      deviceLogin({ fetch, sleep: async () => {}, open: () => {}, log: () => {} }),
      (e) => e.code === 'no_key' && /maximum number of API keys/.test(e.message)
    );
  }
  // Server errors are retried three times, then reported.
  {
    const oops = { status: 500, body: { error: 'server_error', error_description: 'Try again.' } };
    const { fetch } = scriptedFetch([started, oops, oops, oops, granted]);
    const r = await deviceLogin({ fetch, sleep: async () => {}, open: () => {}, log: () => {} });
    assert.strictEqual(r.key, KEY);
    const again = scriptedFetch([started, oops, oops, oops, oops]);
    await assert.rejects(
      deviceLogin({ fetch: again.fetch, sleep: async () => {}, open: () => {}, log: () => {} }),
      (e) => e.code === 'server_error'
    );
  }

  // 7. --login refuses where the key would not be saved: project scope, apps configured by hand. A failed install
  //    after the key was made says how to revoke it.
  {
    const lines = [];
    let called = 0;
    const io = {
      home: os.tmpdir(),
      log: (l) => lines.push(l),
      runCli: () => {},
      deviceLogin: async () => {
        called++;
        throw new Error('should not be called');
      },
    };
    assert.strictEqual(await runInstall(['cursor', '--login', '--scope', 'project'], {}, io), 2);
    assert.ok(lines.some((l) => l.includes('--scope project')));
    assert.strictEqual(await runInstall(['zed', '--login'], {}, io), 2);
    assert.ok(lines.some((l) => l.includes('nowhere to save')));
    assert.strictEqual(called, 0);
  }
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'piyapi-device-login-'));
    try {
      const lines = [];
      const code = await runInstall(
        ['claude-code', '--login', '--no-hooks'],
        {},
        {
          home,
          cwd: path.join(home, 'project'),
          log: (l) => lines.push(l),
          runCli: () => {
            throw new Error('claude: command not found');
          },
          deviceLogin: async () => ({
            key: KEY,
            keyId: 'k-1',
            keyPrefix: 'sk_live_aaaaaaaa',
            scope: 'memory:read memory:write memory:delete',
          }),
        }
      );
      assert.notStrictEqual(code, 0);
      assert.ok(
        lines.some((l) => l.includes('revoke it')),
        lines.join('\n')
      );
      assert.ok(!lines.join('\n').includes(KEY), 'the key is not printed');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  console.log('device login: all checks passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
