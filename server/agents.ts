/** One page of the daemon's paginated agent list (`fetch_agents_response`). */
export type AgentListPage<T> = {
  entries: readonly T[];
  pageInfo: { hasMore: boolean; nextCursor: string | null };
};
/** Options of `paseo.agents.list()` (fetch_agents_request) that this plugin uses. */
export type AgentListOptions = {
  page?: { limit: number; cursor?: string };
  /** The daemon hides archived and background agents unless the request explicitly includes them. */
  filter?: { includeArchived?: boolean; includeBackground?: boolean };
};
export type AgentListFn<T> = (options?: AgentListOptions) => Promise<AgentListPage<T>>;

/** The daemon serves one page per call (200 entries by default); request the same page size explicitly. */
const PAGE_LIMIT = 200;
/** Safety cap so a broken cursor can never loop forever: 50 pages = 10000 agents. */
const MAX_PAGES = 50;

/**
 * Walks every page of `paseo.agents.list()` so no agent is missed on busy daemons.
 * A single unpaginated call only returns the first page and silently drops the rest.
 */
export async function collectAllAgentPages<T>(list: AgentListFn<T>, maxPages = MAX_PAGES): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await list({ page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } });
    all.push(...result.entries);
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return all;
    cursor = result.pageInfo.nextCursor;
  }
  return all;
}
