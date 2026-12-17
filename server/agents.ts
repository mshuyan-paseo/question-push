/** One page of the daemon's paginated agent list (`fetch_agents_response`). */
export type AgentListPage<T> = {
  entries: readonly T[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
};
/** Options of `paseo.agents.list()` (fetch_agents_request) that this plugin uses. */
export type AgentListOptions = {
  page?: { limit: number; cursor?: string };
  /**
   * The daemon hides archived and background agents unless the request explicitly includes them.
   * labels/statuses are official server-side filters (fetch_agents_request.filter, exact label
   * equality): a targeted delegation query asks for one parent's active children in a single call
   * instead of paging through every session on the daemon.
   */
  filter?: {
    includeArchived?: boolean;
    includeBackground?: boolean;
    labels?: Record<string, string>;
    statuses?: ('error' | 'initializing' | 'idle' | 'running' | 'closed')[];
  };
  /** Directory subscription (agents.list({ subscribe: {} })): event-driven agent updates. */
  subscribe?: Record<string, never>;
};
export type AgentListFn<T> = (options?: AgentListOptions) => Promise<AgentListPage<T>>;

/** The daemon serves one page per call (200 entries by default); request the same page size explicitly. */
const PAGE_LIMIT = 200;
/** Safety cap so a broken cursor can never loop forever: 50 pages = 10000 agents. */
const MAX_PAGES = 50;

/**
 * Walks every page of `paseo.agents.list()` so no agent is missed on busy daemons.
 * A single unpaginated call only returns the first page and silently drops the rest.
 * A host that repeats a cursor (or answers with the cursor it was just given) would only
 * serve pages already collected, so the walk stops at the first repeat and keeps what it has.
 */
export async function collectAllAgentPages<T>(list: AgentListFn<T>, maxPages = MAX_PAGES): Promise<T[]> {
  const all: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    // Record the cursor before asking for it, so `nextCursor` equal to the current one is a cycle too.
    if (cursor !== undefined) seenCursors.add(cursor);
    const result = await list({ page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } });
    all.push(...result.entries);
    const nextCursor = result.pageInfo.nextCursor;
    if (!result.pageInfo.hasMore || !nextCursor || seenCursors.has(nextCursor)) return all;
    cursor = nextCursor;
  }
  return all;
}
