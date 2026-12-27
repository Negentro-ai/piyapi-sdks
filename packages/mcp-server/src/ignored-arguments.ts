/**
 * Tool arguments that nothing read (GOV-60, 25 Dec 2026). A model that wrote `name_space` for `namespace` got its note
 * saved in "default", or a search over everything, and no word of it. The API tells its callers (`ignored_fields`),
 * but the argument never reached it: a tool builds its request from the names it knows.
 *
 * - A misspelt `namespace` on a tool that has one is refused before anything is read or written.
 * - Any other argument that is neither in the tool's schema nor read by it, and any field the API said it ignored, is
 *   named in the reply as `ignored_fields`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_NAMES = 20;
const MAX_NAME_CHARS = 64;

const call = new AsyncLocalStorage<{ byApi: string[] }>();

/** Keep the `ignored_fields` of an API answer for the reply of the tool call being served. */
export function noteApiIgnored(answer: unknown): void {
  const names = (answer as { ignored_fields?: unknown } | null)?.ignored_fields;
  const store = call.getStore();
  if (store && Array.isArray(names)) {
    store.byApi.push(...names.filter((name): name is string => typeof name === 'string'));
  }
}

/** Letters that must change to turn one word into the other, counted up to 3. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) {
    return 3;
  }
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** The API's own rule (src/utils/misspeltNamespace.ts): `namespace` but for case, "_", "-" and at most two letters. */
function looksLikeNamespace(name: string): boolean {
  return (
    name !== 'namespace' && editDistance(name.toLowerCase().replace(/[_-]/g, ''), 'namespace') <= 2
  );
}

const hasValue = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.trim() !== ''
    : Array.isArray(value)
      ? value.length > 0
      : value !== undefined && value !== null;

/**
 * Run a tool and name in its reply what was asked for and not read.
 * @param args The tool call's arguments
 * @param declared The argument names of the tool's full schema
 * @param run The tool: gets the arguments, returns its text (JSON or plain)
 */
export async function reportingIgnored(
  args: Record<string, unknown>,
  declared: ReadonlySet<string>,
  run: (args: Record<string, unknown>) => Promise<string>
): Promise<string> {
  if (declared.has('namespace') && !hasValue(args.namespace)) {
    const misspelt = Object.keys(args).find(
      (name) => !declared.has(name) && looksLikeNamespace(name) && hasValue(args[name])
    );
    if (misspelt !== undefined) {
      throw new Error(
        `MISSPELT_NAMESPACE: this tool has no argument "${misspelt.slice(0, MAX_NAME_CHARS)}"; did you mean "namespace"? Nothing was read or written.`
      );
    }
  }
  const read = new Set<string>();
  const watched = new Proxy(args, {
    get: (target, name, self) => {
      read.add(String(name));
      return Reflect.get(target, name, self);
    },
    ownKeys: (target) => {
      const names = Reflect.ownKeys(target);
      names.forEach((name) => read.add(String(name))); // copied or passed on whole
      return names;
    },
  });
  const store = { byApi: [] as string[] };
  const text = await call.run(store, () => run(watched));
  const ignored = [
    ...Object.keys(args).filter((name) => !declared.has(name) && !read.has(name)),
    ...store.byApi,
  ].map((name) => name.slice(0, MAX_NAME_CHARS));
  return ignored.length === 0 ? text : withIgnored(text, [...new Set(ignored)]);
}

function withIgnored(text: string, names: string[]): string {
  const ignored_fields = names.slice(0, MAX_NAMES);
  try {
    const reply: unknown = JSON.parse(text);
    if (typeof reply === 'object' && reply !== null && !Array.isArray(reply)) {
      return JSON.stringify({ ...reply, ignored_fields });
    }
  } catch {
    // Not JSON: said after the text.
  }
  return `${text}\n\nIgnored (no such argument): ${ignored_fields.join(', ')}`;
}
