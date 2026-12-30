import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PiyAPIError, WebhookSignatureError, readWebhook, type WebhookEvent } from '../index';

const SECRET = 'only-for-this-test-0123'; // secret-scan:allow made up for this test
const NOW = 1_767_100_000;
const BODY = JSON.stringify({
  id: '550e8400-e29b-41d4-a716-446655440000',
  type: 'document.processed',
  created: NOW,
  data: {
    userId: 'u',
    action: 'processed',
    documentId: 'd',
    status: 'completed',
    note: 'münchen 東京',
  },
});
/** The same request in the server's test (webhook.service.test.ts) and in the Python SDK's (test_webhooks.py). */
const SIGNED = 't=1767100000,v1=737a5d844a2f775402b1ff18bed0d239faf2cbd18780dee6d286c6babc2823a6';

const sign = (body: string | Uint8Array, at = NOW, secret = SECRET): string =>
  `t=${at},v1=${createHmac('sha256', secret).update(`${at}.`).update(body).digest('hex')}`;

const codeOf = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'accepted',
    (e: unknown) => {
      expect(e).toBeInstanceOf(WebhookSignatureError);
      return (e as WebhookSignatureError).code;
    }
  );

describe('readWebhook', () => {
  const at = (seconds: number): void => {
    vi.useFakeTimers({ now: seconds * 1000, toFake: ['Date'] });
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns the event of a request signed with the secret, from a string or from bytes', async () => {
    at(NOW + 5);
    const event = await readWebhook(BODY, sign(BODY), SECRET);
    expect(event).toEqual(JSON.parse(BODY));
    expect(await readWebhook(Buffer.from(BODY), [sign(BODY)], SECRET)).toEqual(event);
    expect(
      await readWebhook(
        new TextEncoder().encode(BODY),
        sign(BODY).toUpperCase().replace('T=', 't=').replace('V1=', 'v1='),
        SECRET
      )
    ).toEqual(event);
  });

  it('knows the signature the server makes', async () => {
    at(NOW);
    await expect(readWebhook('{"type":"x","data":{}}', SIGNED, SECRET)).resolves.toBeDefined();
  });

  it('refuses another secret, a changed body and a changed time', async () => {
    at(NOW);
    const wrong = 'WEBHOOK_SIGNATURE_WRONG';
    expect(await codeOf(readWebhook(BODY, sign(BODY, NOW, 'another'), SECRET))).toBe(wrong);
    expect(await codeOf(readWebhook(BODY.replace('completed', 'failed'), sign(BODY), SECRET))).toBe(
      wrong
    );
    expect(
      await codeOf(readWebhook(BODY, sign(BODY, NOW - 900).replace(/t=\d+/, `t=${NOW}`), SECRET))
    ).toBe(wrong);
  });

  it('refuses a request without a usable signature header', async () => {
    at(NOW);
    const missing = 'WEBHOOK_SIGNATURE_MISSING';
    const hex = sign(BODY).split('v1=')[1];
    for (const header of [
      undefined,
      null,
      '',
      [],
      hex,
      `sha256=${hex}`,
      `v1=${hex}`,
      `t=${NOW}`,
      `t=${NOW},v1=`,
      `t=${NOW},v1=${hex.slice(2)}`,
      `t=soon,v1=${hex}`,
      `t=-1,v1=${hex}`,
      `t=1e3,v1=${hex}`,
    ]) {
      expect(await codeOf(readWebhook(BODY, header, SECRET))).toBe(missing);
    }
  });

  it('refuses a delivery signed too long ago, or far in the future', async () => {
    at(NOW);
    const read = (signedAt: number, toleranceSeconds?: number): Promise<string> =>
      codeOf(readWebhook(BODY, sign(BODY, signedAt), SECRET, { toleranceSeconds }));
    expect(await read(NOW - 300)).toBe('accepted');
    expect(await read(NOW - 301)).toBe('WEBHOOK_TOO_OLD');
    expect(await read(NOW + 301)).toBe('WEBHOOK_TOO_OLD');
    expect(await read(NOW - 3000, 3600)).toBe('accepted');
    expect(await read(NOW - 10, 5)).toBe('WEBHOOK_TOO_OLD');
    expect(await read(NOW, Number.NaN)).toBe('WEBHOOK_TOO_OLD');
  });

  it('refuses a signed body that is not an event', async () => {
    at(NOW);
    for (const body of [
      '',
      'null',
      '[]',
      '"x"',
      '{"type":"memory.created"}',
      '{"data":{}}',
      'not json',
    ]) {
      expect(await codeOf(readWebhook(body, sign(body), SECRET))).toBe('WEBHOOK_BODY_INVALID');
    }
  });

  it('says what is wrong with the call itself, not that the signature is', async () => {
    at(NOW);
    const parsed = JSON.parse(BODY) as string;
    const failed = async (run: Promise<unknown>): Promise<PiyAPIError> => {
      const error = await run.then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(PiyAPIError);
      expect(error).not.toBeInstanceOf(WebhookSignatureError);
      return error as PiyAPIError;
    };
    expect((await failed(readWebhook(parsed, sign(BODY), SECRET))).message).toContain(
      'express.raw'
    );
    expect((await failed(readWebhook(BODY, sign(BODY), ''))).code).toBe('WEBHOOK_SECRET_MISSING');
    vi.stubGlobal('crypto', undefined);
    expect((await failed(readWebhook(BODY, sign(BODY), SECRET))).message).toContain('Node 20');
  });

  it('narrows the data by the type of the event', () => {
    const say = (event: WebhookEvent): string =>
      event.type === 'connector.synced' ? `${event.data.itemsSynced ?? 0} items` : event.type;
    const base = { id: 'e', created: NOW };
    expect(
      say({
        ...base,
        type: 'connector.synced',
        data: {
          userId: 'u',
          action: 'synced',
          connectorId: 'c',
          status: 'success',
          itemsSynced: 3,
        },
      })
    ).toBe('3 items');
  });

  const server = join(__dirname, '../../../../src/services/webhookLifecycle.types.ts');
  it.skipIf(!existsSync(server))('types every event and field the server may send', () => {
    const types = readFileSync(join(__dirname, '../webhooks.ts'), 'utf8')
      .split('interface WebhookEventData {')[1]
      .split('\n}\n')[0];
    const table = readFileSync(server, 'utf8').split('LIFECYCLE_EVENT_FIELDS')[1].split('\n};')[0];
    const events = [...table.matchAll(/'([a-z]+\.[a-z]+)': \[([^\]]*)\]/g)];
    expect(events.length).toBeGreaterThanOrEqual(9);
    for (const [, event, fields] of events) {
      const at = types.indexOf(`'${event}': {`);
      expect(at, event).toBeGreaterThan(-1);
      const typed = types.slice(at, types.indexOf('}', at));
      for (const [, field] of fields.matchAll(/'(\w+)'/g)) {
        expect(typed, `${event}.${field}`).toMatch(new RegExp(`\\b${field}\\??:`));
      }
    }
  });
});
