import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { collectAllAgentPages, type AgentListFn } from './agents.ts';

/** Minimal agent shape needed to spot a running local child; a subset of `paseo.agents.list()` entries. */
export type DelegationAgentEntry = {
  agent: {
    id?: string;
    archivedAt?: string | null;
    status: string;
    labels?: Readonly<Record<string, string>> | null;
  };
};

export type PendingDelegations = {
  pending: boolean;
  source: 'none' | 'finish-subscription' | 'local-child';
  childIds: string[];
};

/** One finish-subscription record as the daemon writes it. `serverId` is set only for a child on another host. */
export type DelegationRecord = { callerAgentId: string; childAgentId: string; serverId?: string };

/** What is known about a subscribed child when its parent's turn ends. */
type ChildState = 'active' | 'ended' | 'unknown';

/**
 * How long a child whose state could not be checked still counts as waiting, counted from the
 * moment the plugin first saw its record. It bounds how long a stale record can silence a parent.
 */
export const UNKNOWN_CHILD_GRACE_MS = 12 * 60 * 60 * 1000;

const ACTIVE_STATUSES = new Set(['running', 'initializing']);
const shortId = (id: string) => id.slice(0, 8);

const errorCode = (error: unknown): string => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'unknown';
};

const isActiveLocalChild = (agent: DelegationAgentEntry['agent'], callerAgentId: string): boolean =>
  !agent.archivedAt
  && agent.labels?.['paseo.parent-agent-id']?.trim() === callerAgentId
  && (agent.status === 'running' || agent.status === 'initializing');

const recordKey = (callerAgentId: string, record: DelegationRecord): string =>
  JSON.stringify([callerAgentId, record.serverId ?? '', record.childAgentId]);

/**
 * Reads the daemon's finish-subscriptions.json and returns the records whose completion callback is
 * owed to `callerAgentId`. Covers cross-host children and local children created with notifyOnFinish.
 * Any read/parse problem fails open to [] so a transient file error can never silence a normal main session.
 */
export async function readDelegationRecords(
  paseoHome: string,
  callerAgentId: string,
  log?: (msg: string) => void,
): Promise<DelegationRecord[]> {
  let raw: string;
  try {
    raw = await readFile(join(paseoHome, 'finish-subscriptions.json'), 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') log?.(`finish-subscriptions read failed; code=${errorCode(error)}`);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.('finish-subscriptions parse failed; ignoring file');
    return [];
  }
  if (!Array.isArray(parsed)) {
    log?.('finish-subscriptions is not an array; ignoring file');
    return [];
  }
  const records: DelegationRecord[] = [];
  let readable = 0;
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const { callerAgentId: caller, childAgentId: child, serverId } = item as Record<string, unknown>;
    if (typeof caller !== 'string' || caller.trim() === '') continue;
    if (typeof child !== 'string' || child.trim() === '') continue;
    readable += 1;
    if (caller !== callerAgentId) continue;
    const record: DelegationRecord = { callerAgentId: caller, childAgentId: child };
    if (typeof serverId === 'string' && serverId.trim() !== '') record.serverId = serverId;
    records.push(record);
  }
  // A record layout the plugin cannot read would silently stop suppressing every parent; say so, without the content.
  if (parsed.length > 0 && readable === 0) {
    log?.(`finish-subscriptions holds ${parsed.length} records but none names callerAgentId and childAgentId; ignoring file`);
  }
  return records;
}

/** True when `entries` contains a non-archived local child of `callerAgentId` that is still running or initializing. */
export function hasActiveLocalChildAgent(entries: readonly DelegationAgentEntry[], callerAgentId: string): boolean {
  return entries.some(({ agent }) => isActiveLocalChild(agent, callerAgentId));
}

/**
 * Remembers when the plugin first saw each finish-subscription record. The daemon's records carry no
 * registration time, so this is what bounds the wait for a child whose state cannot be checked.
 * It lives in the plugin's own data directory; the daemon's file is only ever read.
 */
export class DelegationFirstSeen {
  private seen = new Map<string, number>();
  private loaded?: Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly log?: (msg: string) => void;
  constructor(file: string, log?: (msg: string) => void) {
    this.file = file;
    this.log = log;
  }

  private async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') this.log?.(`delegation first-seen file unreadable; code=${errorCode(error)}; starting empty`);
      return;
    }
    try {
      const parsed = JSON.parse(text) as { seen?: unknown };
      if (parsed === null || typeof parsed !== 'object' || parsed.seen === null || typeof parsed.seen !== 'object') return;
      for (const [key, at] of Object.entries(parsed.seen as Record<string, unknown>)) {
        if (typeof at === 'number' && Number.isFinite(at)) this.seen.set(key, at);
      }
    } catch {
      this.log?.('delegation first-seen file unreadable; starting empty');
    }
  }

  /** Returns the first-seen time of every key in `keys`, recording new ones and forgetting `scope`'s keys that are gone. */
  async sync(scope: string, keys: readonly string[], now: number): Promise<Map<string, number>> {
    await (this.loaded ??= this.load());
    let changed = false;
    for (const key of keys) {
      if (!this.seen.has(key)) { this.seen.set(key, now); changed = true; }
    }
    for (const key of this.seen.keys()) {
      if (key.startsWith(scope) && !keys.includes(key)) { this.seen.delete(key); changed = true; }
    }
    if (changed) await this.save();
    return new Map(keys.map((key) => [key, this.seen.get(key) ?? now]));
  }

  private save(): Promise<void> {
    // Saves are queued so the last snapshot written always contains every key recorded so far;
    // concurrent checks (turn-end hook and observation tick) must not interleave partial writes.
    this.saving = this.saving.then(() => this.writeSnapshot());
    return this.saving;
  }

  private async writeSnapshot(): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
      // A random temp name keeps concurrent writers from sharing one temporary file, so a rename
      // can never fail with ENOENT because another save already moved it (same pattern as plan-checklist).
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, seen: Object.fromEntries(this.seen) }), 'utf8');
      await rename(temporary, this.file);
    } catch (error) {
      this.log?.(`delegation first-seen file not saved; code=${errorCode(error)}`);
    }
  }
}

type AgentState = { status: string; archivedAt?: string | null } | null;

const stateOf = (agent: AgentState): ChildState =>
  agent === null || agent.archivedAt || !ACTIVE_STATUSES.has(agent.status) ? 'ended' : 'active';

async function childState(
  record: DelegationRecord,
  entries: readonly DelegationAgentEntry[] | undefined,
  remoteChild: ((serverId: string, childId: string) => Promise<AgentState>) | undefined,
  log: ((msg: string) => void) | undefined,
): Promise<ChildState> {
  if (!record.serverId) {
    // Without a list nothing can be said about a local child. The list explicitly includes archived
    // and background agents, but a child missing from it is still not assumed gone: it may have been
    // deleted, or sit beyond the page cap.
    if (!entries) return 'unknown';
    const agent = entries.find(({ agent }) => agent.id === record.childAgentId)?.agent;
    return agent ? stateOf(agent) : 'unknown';
  }
  if (!remoteChild) return 'unknown';
  try {
    return stateOf(await remoteChild(record.serverId, record.childAgentId));
  } catch (error) {
    log?.(`remote child lookup failed; child=${shortId(record.childAgentId)}; code=${errorCode(error)}`);
    return 'unknown';
  }
}

/**
 * Detects whether a main session is still waiting for delegated children.
 * Every finish-subscription record is checked against the child's real state: a local child through
 * `agents.list()` with archived and background agents explicitly included, a child on another host
 * through `remoteChild`. A record whose child has ended, is archived or is no longer known is a
 * leftover and is ignored with a log line. A child that cannot be
 * checked (the list failed, the other host is offline) still counts as waiting, but only for
 * `UNKNOWN_CHILD_GRACE_MS` after the plugin first saw its record. Children created without a record
 * are still caught by the local list, which fails open.
 */
export async function hasPendingDelegations(options: {
  paseoHome: string;
  callerAgentId: string;
  listAgents?: AgentListFn<DelegationAgentEntry>;
  /** Looks a child up on the host that runs it; resolves to null when that host no longer holds it. */
  remoteChild?: (serverId: string, childId: string) => Promise<AgentState>;
  firstSeen?: DelegationFirstSeen;
  now?: () => number;
  log?: (msg: string) => void;
}): Promise<PendingDelegations> {
  const { log } = options;
  const records = await readDelegationRecords(options.paseoHome, options.callerAgentId, log);
  let entries: readonly DelegationAgentEntry[] | undefined;
  if (options.listAgents) {
    const listAgents = options.listAgents;
    // The daemon's default discovery hides archived and background agents; a child in either state
    // would otherwise look "unknown" and silence its parent for the whole grace period. Ask for both
    // explicitly on every page (fetch_agents_request filter), so ended/archived children are judged
    // ended and running background children are judged active.
    const listAllStates: AgentListFn<DelegationAgentEntry> = (pageOptions) => listAgents({
      ...pageOptions,
      filter: { ...pageOptions?.filter, includeArchived: true, includeBackground: true },
    });
    try {
      entries = await collectAllAgentPages(listAllStates);
    } catch (error) {
      log?.(`agents.list failed during delegation check; code=${errorCode(error)}`);
    }
  }
  if (records.length > 0) {
    const now = (options.now ?? Date.now)();
    const firstSeen = options.firstSeen ?? new DelegationFirstSeen(join(options.paseoHome, 'plugin-data', 'question-push', 'delegation-first-seen.json'), log);
    const keys = records.map((record) => recordKey(options.callerAgentId, record));
    // `scope` is the start of every key of this caller; other callers are checked by their own calls.
    const seen = await firstSeen.sync(JSON.stringify([options.callerAgentId]).slice(0, -1), keys, now);
    const waiting: string[] = [];
    for (const [index, record] of records.entries()) {
      const state = await childState(record, entries, options.remoteChild, log);
      if (state === 'active' || (state === 'unknown' && now - seen.get(keys[index]!)! < UNKNOWN_CHILD_GRACE_MS)) {
        waiting.push(record.childAgentId);
        continue;
      }
      log?.(`Stale finish-subscription ignored; child=${shortId(record.childAgentId)}; state=${state === 'ended' ? 'ended' : 'overdue'}`);
    }
    if (waiting.length > 0) return { pending: true, source: 'finish-subscription', childIds: waiting };
  }
  if (entries && hasActiveLocalChildAgent(entries, options.callerAgentId)) {
    const localIds = [...new Set(entries
      .filter(({ agent }) => isActiveLocalChild(agent, options.callerAgentId) && typeof agent.id === 'string' && agent.id.trim() !== '')
      .map(({ agent }) => agent.id as string))];
    return { pending: true, source: 'local-child', childIds: localIds };
  }
  return { pending: false, source: 'none', childIds: [] };
}
