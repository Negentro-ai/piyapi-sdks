/**
 * The SDK's version, sent as `User-Agent` and `X-PiyAPI-Client: piyapi-sdk-ts/<version>`.
 *
 * Keep it equal to `version` in package.json: src/__tests__/identity.test.ts fails when they differ. (Importing
 * package.json would put a file outside rootDir into the build.)
 */
export const VERSION = '1.2.0';

/** The client name the server records as `metadata.source_client` (src/middleware/clientIdentity.middleware.ts). */
export const CLIENT_NAME = 'piyapi-sdk-ts';
