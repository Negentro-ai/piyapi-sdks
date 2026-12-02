/**
 * The package version, sent as `X-PiyAPI-Client: piyapi-ai-sdk/<version>`.
 *
 * Keep it equal to `version` in package.json: test/client.test.ts fails when they differ. (Importing package.json
 * would put a file outside rootDir into the build.)
 */
export const VERSION = '0.1.1';

/** The client name the server records as `metadata.source_client` on writes. */
export const CLIENT_NAME = 'piyapi-ai-sdk';
