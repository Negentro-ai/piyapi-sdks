import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DEFAULT_BASE_URL, normalizeBaseUrl, VERSION } from '../src';

describe('normalizeBaseUrl', () => {
  it.each([
    [undefined, 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud', 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud/', 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud///', 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud/api/v1', 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud/api/v1/', 'https://api.piyapi.cloud'],
    ['https://api.piyapi.cloud/API/V1', 'https://api.piyapi.cloud'],
    ['  http://localhost:3000/api/v1//  ', 'http://localhost:3000'],
    ['https://proxy.example.test/piyapi/api/v1', 'https://proxy.example.test/piyapi'],
    ['https://proxy.example.test/piyapi/', 'https://proxy.example.test/piyapi'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  it('defaults to the hosted API', () => {
    expect(DEFAULT_BASE_URL).toBe('https://api.piyapi.cloud');
  });
});

describe('VERSION', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});
