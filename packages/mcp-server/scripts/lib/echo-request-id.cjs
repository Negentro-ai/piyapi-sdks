/**
 * Loaded first by the tests whose stand-in for the API is a stubbed fetch or a local server: PiyAPI answers every
 * request with the X-Request-ID it was sent, and the client trusts an answer by it (src/own-answer.ts), so the stand-ins
 * must do the same (one that sets the header itself keeps its own value). test-not-piyapi.cjs and test-hook-outages.cjs do not load it: they are about servers that do not.
 */
const http = require('http');

const createServer = http.createServer;
http.createServer = (...args) =>
  createServer(...args).prependListener('request', (req, res) => {
    if (req.headers['x-request-id']) {
      res.setHeader('X-Request-ID', req.headers['x-request-id']);
    }
  });

const realFetch = globalThis.fetch;
let current = realFetch;
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  enumerable: true,
  get: () => current,
  set(stub) {
    if (stub === realFetch || stub.echoes) {
      current = stub;
      return;
    }
    current = async (url, init) => {
      const res = await stub(url, init);
      const id = new Headers(init && init.headers).get('x-request-id');
      if (id && res && res.headers instanceof Headers && !res.headers.has('x-request-id')) {
        res.headers.set('X-Request-ID', id);
      }
      return res;
    };
    current.echoes = true;
  },
});
