# @piyapi/memory-widget

`<piyapi-memories>` lets the end users of your app see, search, correct and forget what PiyAPI remembers about
them, see why each memory exists, and download all of it as one JSON file. "Why is this here?" shows when it was
saved, which app added it, the document, connector or conversation it came from, what it replaced, its earlier
texts and how often answers used it. After a forget, the status line says when the stored text is erased for good
(the operator's `SOFT_DELETE_PURGE_AFTER_DAYS`). It is one plain script (about 5 KB gzipped), with no framework and no
dependencies, and it talks only to the PiyAPI end-user routes.

> **PiyAPI by Negentro** is the memory layer for AI agents: 84.1% on BEAM-1M with Claude Sonnet 5.5 reading (mem0 reports 70.1% with gpt-5; with gpt-5 reading both systems' contexts on 100 questions, PiyAPI 80 and mem0 75 when the reader has room to finish, 64 and 75 within mem0's 4,096-token budget), 93.6% on LongMemEval-S and 97% fewer tokens than the full history, with every answer [published](https://github.com/Negentro-ai/piyapi-benchmarks).
> [Start for free](https://piyapi.cloud) · [Docs](https://docs.negentro.tech) · [Benchmarks](https://www.negentro.tech/research)

## How it works

1. Your **server** asks PiyAPI, with your API key, for a short-lived token for one user:

   ```http
   POST /api/v1/end-user-tokens
   Authorization: Bearer sk_live_...
   Content-Type: application/json

   {"namespace": "app.users.42", "rights": ["read", "forget", "correct"], "ttl_seconds": 900}
   ```

   The answer holds `token` (`pyeu_...`), `expires_at` and an `id` you can revoke with
   `DELETE /api/v1/end-user-tokens/:id`. `DELETE /api/v1/end-user-tokens?namespace=app.users.42` revokes all of that
   user's tokens (sign-out, account deletion). SDKs: `EndUserTokens` (TypeScript), `client.create_end_user_token`
   (Python).

2. Your **page** hands the token to the widget. The token:
   - lasts at most 15 minutes;
   - reaches only that one namespace (exact match; `app.users.42.notes` is a different namespace);
   - allows only the rights you gave it (`read`, `forget`, `correct`);
   - works on `/api/v1/end-user/*` and nowhere else.

   Revoking or narrowing your API key ends its tokens at once. Your key must itself reach the namespace and hold the
   matching scopes: `read` needs memory:read, `forget` memory:delete, `correct` memory:write.

## Use the web component

From a CDN, from npm (`npm install @piyapi/memory-widget`, then `import "@piyapi/memory-widget";`), or as a copy
of `src/piyapi-memories.js` served with your app. TypeScript types for the element, its events and `PiyapiMemories.client` ship
with the package.

```html
<script src="https://cdn.jsdelivr.net/npm/@piyapi/memory-widget@0.1/src/piyapi-memories.js"></script>
<piyapi-memories api-base="https://api.piyapi.cloud"></piyapi-memories>
<script>
  const widget = document.querySelector('piyapi-memories');
  fetch('/my-backend/piyapi-token') // your server calls POST /api/v1/end-user-tokens
    .then((r) => r.json())
    .then(({ token }) => {
      widget.token = token;
    });
  widget.addEventListener('piyapi-token-expired', async () => {
    widget.token = (await (await fetch('/my-backend/piyapi-token')).json()).token;
  });
</script>
```

Set the token as a property rather than the `token` attribute, so it does not sit in the DOM.

Attributes: `api-base` (the API origin), `heading` (the title), `token`.
Events (they bubble out of the shadow root):

| Event                  | Detail           | When                                                                                                       |
| ---------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `piyapi-token-expired` |                  | The token expired or was revoked: set a new one                                                            |
| `piyapi-forgotten`     | `{id}`           | A memory was forgotten                                                                                     |
| `piyapi-corrected`     | `{id}`           | A memory was corrected (the old text is kept as a version, unless "Also erase the old version" was ticked) |
| `piyapi-exported`      | `{count}`        | "Download my data" saved the export                                                                        |
| `piyapi-forgotten-all` | `{count}`        | "Forget everything" forgot that many memories                                                              |
| `piyapi-memory-mode`   | `{memory_mode}`  | The user turned memory on or off (needs the `control` right)                                               |
| `piyapi-error`         | `{status, code}` | Any failed call (`LEGAL_HOLD` when a hold stops a forget)                                                  |

To draw your own UI instead, use `PiyapiMemories.client(apiBase, token)`. It has `session()`, `list({q, limit,
offset})`, `get(id)`, `why(id)`, `forget(id)`, `correct(id, content, forgetPrevious)`, `exportAll()`, `forgetPreview(query)`,
`forgetConfirm(token)`, `answerReceipt(requestId)` and `setMemoryMode('on' | 'off')`, or use `EndUserClient` from
`@piyapi/sdk`.

What the widget shows besides the list: a line with what you set for this user's memory (on or off, retention, when
forgotten text is erased); a "Sensitive" note on memories holding personal or health data; "Forget everything" (with a
count to confirm) when the token has `forget`; "Turn memory off/on" when it has `control`.

**"Why did it say that?"** Keep the `X-Request-ID` header of each `/ask` response next to the answer in your app. Then
`answerReceipt(requestId)` (or `GET /api/v1/end-user/answers/:requestId`) returns the memories about this user that the
answer used, in order, and counts any others without naming them. Receipts are kept 90 days.

## Or embed the hosted page

```html
<iframe
  src="https://api.piyapi.cloud/embed/memories#token=pyeu_..."
  title="Your memories"
  style="width:100%;height:480px;border:0"
></iframe>
```

The token goes in the **fragment** (`#token=`), never the query string. Browsers do not send the fragment to any
server or put it in `Referer`, and the page removes it from the address at once. Add `&heading=...` to the fragment to
change the title. To replace an expiring token without reloading, post it to the frame:
`iframe.contentWindow.postMessage({type: 'piyapi-token', token}, 'https://api.piyapi.cloud')`. The frame posts
`{type: 'piyapi-token-expired'}` to its parent when it needs one.

The page runs under a strict Content-Security-Policy:

- `default-src 'none'`;
- only its own two scripts;
- its one stylesheet, allowed by hash;
- requests to its own origin only;
- no forms or plugins;
- Trusted Types required.

By default any site may frame it (without a token it shows nothing). The operator can limit framing with
`EMBED_FRAME_ANCESTORS`.

## Your own Content-Security-Policy

The widget writes all text with `textContent` and never uses `innerHTML`, `eval` or inline event handlers, so it
runs under `require-trusted-types-for 'script'`. Its one `<style>` element needs this hash in `style-src` (it changes
when the stylesheet does):

```
style-src 'sha256-mchKeuoYIXlTvahs9DQDZXVjdwznfha1OCf1KK5vr9A='
```

You also need `connect-src https://api.piyapi.cloud` (or your API origin).

## Accessibility

- Real buttons and form controls with labels.
- Results and errors are announced through a polite live region.
- "Why is this here?" toggles have `aria-expanded`.
- Forgetting asks for confirmation, and focus moves to the confirm button.
- Visible focus rings; light and dark colour schemes.

## Development

The API serves this file at `/embed/memories.js` from a copy in `src/services/endUser/widgetAsset.ts`, because the
production image contains only the API's own code. After changing the widget, run
`node packages/memory-widget/scripts/sync-embed.mjs`. A test fails while the two differ, and another checks that the
hash above is current.
