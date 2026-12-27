/**
 * search_line of store_memory and update_memory (25 Dec 2026, ACC-79): one line the calling model writes for the search
 * alone. It says in full words who and what the memory is about, and names it as somebody else might ask for it; the
 * server matches questions against it beside the memory's own text and never shows it (metadata.search_line,
 * docs/RETRIEVAL_TUNING.md, "Note context").
 *
 * Offered only with PIYAPI_MCP_SEARCH_LINE=on: a field costs every session tokens, and a server without
 * NOTE_CONTEXT_INDEX and SEARCH_NOTE_CONTEXT stores the line and does nothing with it.
 */
const TOOLS_WITH_LINE = new Set(['store_memory', 'update_memory']);

const SEARCH_LINE_PROPERTY = {
  type: 'string',
  description:
    'One line (at most 40 words) used only to find this memory later, never shown. Say in plain full words what it is ' +
    'about: who (full name, and what they are to the user), what "he", "it" or "that" stands for, abbreviations ' +
    'written out, then two to four everyday words someone might ask with instead ("hatchback" -> "small car, ' +
    'vehicle"). Nothing the memory or this conversation does not say.',
};

/** Whether the tools offer the field. */
export function searchLineOffered(): boolean {
  return ['on', 'true', '1'].includes(
    (process.env.PIYAPI_MCP_SEARCH_LINE || '').trim().toLowerCase()
  );
}

/**
 * The tool with the field, required so that a small model writes it; every other tool as it is.
 * @param tool A tool as offered so far
 */
export function withSearchLine<T extends { name: string; inputSchema: Record<string, unknown> }>(
  tool: T
): T {
  if (!searchLineOffered() || !TOOLS_WITH_LINE.has(tool.name)) {
    return tool;
  }
  const properties = {
    ...(tool.inputSchema.properties as Record<string, unknown>),
    search_line: SEARCH_LINE_PROPERTY,
  };
  const required = (tool.inputSchema.required as string[] | undefined) ?? [];
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties,
      required: tool.name === 'store_memory' ? [...required, 'search_line'] : required,
    },
  };
}

/**
 * Puts the line where the server looks for it.
 * @param metadata The memory's metadata, changed in place
 * @param line The search_line argument, whatever the caller sent
 */
export function addSearchLine(metadata: Record<string, unknown>, line: unknown): void {
  if (typeof line === 'string' && line.trim()) {
    metadata.search_line = line.trim();
  }
}
