/**
 * Types for @piyapi/memory-widget. The script exports nothing: loading it (a <script> tag, or
 * `import "@piyapi/memory-widget"` in a bundler) registers the <piyapi-memories> element and sets
 * `window.PiyapiMemories`. These declarations are therefore global.
 */

/** What every client call resolves to. */
interface PiyapiMemoriesResult {
  ok: boolean;
  status: number;
  data: any;
}

/** `PiyapiMemories.client(apiBase, token)`: the end-user routes, for drawing your own UI. */
interface PiyapiMemoriesClient {
  session(): Promise<PiyapiMemoriesResult>;
  list(options?: { q?: string; limit?: number; offset?: number }): Promise<PiyapiMemoriesResult>;
  get(memoryId: string): Promise<PiyapiMemoriesResult>;
  why(memoryId: string): Promise<PiyapiMemoriesResult>;
  forget(memoryId: string): Promise<PiyapiMemoriesResult>;
  correct(
    memoryId: string,
    content: string,
    forgetPrevious?: boolean
  ): Promise<PiyapiMemoriesResult>;
  exportAll(): Promise<PiyapiMemoriesResult>;
  forgetPreview(query: string): Promise<PiyapiMemoriesResult>;
  forgetConfirm(confirmToken: string): Promise<PiyapiMemoriesResult>;
  answerReceipt(requestId: string): Promise<PiyapiMemoriesResult>;
  setMemoryMode(mode: 'on' | 'off'): Promise<PiyapiMemoriesResult>;
}

/** The events the element dispatches; they bubble out of its shadow root. */
interface PiyapiMemoriesEventMap {
  'piyapi-token-expired': CustomEvent<Record<string, never>>;
  'piyapi-forgotten': CustomEvent<{ id: string }>;
  'piyapi-corrected': CustomEvent<{ id: string }>;
  'piyapi-exported': CustomEvent<{ count: number }>;
  'piyapi-forgotten-all': CustomEvent<{ count: number }>;
  'piyapi-memory-mode': CustomEvent<{ memory_mode: string }>;
  'piyapi-error': CustomEvent<{ status: number; code?: string }>;
}

/** The <piyapi-memories> element. Attributes: `api-base`, `heading`, `token` (prefer the property). */
interface PiyapiMemoriesElement extends HTMLElement {
  /** The end-user token (pyeu_). Set it as a property so it does not sit in the DOM. */
  token: string;
  addEventListener<K extends keyof PiyapiMemoriesEventMap>(
    type: K,
    listener: (this: PiyapiMemoriesElement, event: PiyapiMemoriesEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ): void;
}

interface PiyapiMemoriesConstructor {
  new (): PiyapiMemoriesElement;
  readonly prototype: PiyapiMemoriesElement;
  /** The element's stylesheet text. */
  styles: string;
  client(apiBase: string, token: string, fetchImpl?: typeof fetch): PiyapiMemoriesClient;
}

declare var PiyapiMemories: PiyapiMemoriesConstructor;

interface HTMLElementTagNameMap {
  'piyapi-memories': PiyapiMemoriesElement;
}
