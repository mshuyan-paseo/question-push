/**
 * @getpaseo/plugin/client stand-in — canonical-v3 G2 core (v3-r2).
 *
 * PROVENANCE: export surface = the 30 runtime value exports of @getpaseo/plugin/client
 * dist/client/index.d.ts (verified on 0.20.3 and re-verified unchanged on 0.21.3 by
 * alignment-guard.mjs against the installed SDK).
 * Shapes follow the SDK .d.ts contracts; host-runtime-dependent behavior is either
 * documented-minimal (empty collections, null snapshots, loading states) or recorded
 * and explicitly rejected with injection guidance — never a fabricated success.
 * Everything scenarios may need to control is injectable via harness-state and reset
 * by resetHarness().
 *
 * Documented simplifications (CANON-V3-R2 report §3):
 *  - useTranslation: lookup + {{name}} interpolation + Intl.PluralRules plural suffixes;
 *    i18next advanced formatting (nesting/context) is not simulated.
 *  - usePaseo default: read paths used by the 11 repos work with injectable data;
 *    daemon-backed mutations record and reject unless harness.paseoApi is injected.
 *    Protocol wire list results are NOT fabricated: inject harness.paseoListResults.*.
 *  - getPaseoClient: throws for a serverId without an injected client (no silent
 *    fabrication of an online host).
 */
import { useCallback, useState } from "react";
import { harness } from "./harness-state";

// ---------------------------------------------------------------------------
// RPC / subscription / settings
// ---------------------------------------------------------------------------

export function useRpc(contract: { name: string }) {
  return useCallback(
    async (input?: any) => {
      harness.rpcCalls.push({ name: contract.name, input });
      const impl = harness.rpcImpls[contract.name];
      if (!impl) return {};
      return impl(input);
    },
    [contract.name],
  );
}

export function useSubscription(
  contract: { name: string },
  input: unknown,
  onEvent: (event: any) => void,
) {
  harness.subscriptionPush = onEvent;
  return harness.subscriptionState;
}

export function useSettings(def: { id?: string; schema?: { parse: (input: unknown) => any } }) {
  if (harness.settingsOverride) return harness.settingsOverride;
  return {
    status: "ready",
    values: def?.schema ? def.schema.parse({}) : {},
    revision: "1",
    saving: false,
    saveError: null,
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
  };
}

// ---------------------------------------------------------------------------
// Side effects / hosts / actions
// ---------------------------------------------------------------------------

export async function openExternalUrl(url: string): Promise<void> {
  harness.externalUrls.push(url);
  if (harness.externalUrlImpl) return harness.externalUrlImpl(url);
}

export function useHosts(): readonly any[] {
  return harness.hosts;
}

export function useActionScope(name: string, options?: { active?: boolean }): object | null {
  const active = options?.active !== false;
  harness.actionScopes.push({ name, active });
  // PluginActionScope is an opaque branded token (the brand symbol is SDK-private).
  return active ? Object.freeze({}) : null;
}

export function useActionHandler(action: string, handler: unknown, options?: unknown): void {
  harness.actionHandlers.push({ action, options });
}

// ---------------------------------------------------------------------------
// Client state: single-entity hooks (Snapshot | null) and list hooks (Ref[] / Group[])
// ---------------------------------------------------------------------------

function refId(ref: any): string {
  return typeof ref === "string" ? ref : (ref?.id ?? ref?.key ?? "");
}

function findSnapshot(collection: any[], ref: any): any | null {
  const id = refId(ref);
  return (
    collection.find((s) => s?.id === id || s?.ref?.id === id || s?.ref?.key === id) ?? null
  );
}

function useEntity(collection: () => any[], ref: any, selector?: (entity: any) => any) {
  const snapshot = findSnapshot(collection(), ref);
  if (snapshot == null) return null;
  return selector ? selector(snapshot) : snapshot;
}

export function useWorkspace(ref: any, selector?: (entity: any) => any) {
  return useEntity(() => harness.clientState.workspaces, ref, selector);
}
export function useAgent(ref: any, selector?: (entity: any) => any) {
  return useEntity(() => harness.clientState.agents, ref, selector);
}
export function useProject(ref: any, selector?: (entity: any) => any) {
  return useEntity(() => harness.clientState.projects, ref, selector);
}
export function useTerminal(ref: any, selector?: (entity: any) => any) {
  return useEntity(() => harness.clientState.terminals, ref, selector);
}

/** Query semantics per dist/client/query.d.ts: hosts/where/orderBy/groupBy over snapshot.ref. */
function collectionQuery(snapshots: any[], query?: any): any[] {
  let items = [...snapshots];
  if (query?.hosts) items = items.filter((s) => query.hosts.includes(s.hostId));
  if (query?.where) items = items.filter(query.where);
  const orderBy = query?.orderBy;
  if (orderBy) {
    const cmp =
      typeof orderBy === "function"
        ? orderBy
        : Array.isArray(orderBy)
          ? (a: any, b: any) => (a[orderBy[0]] > b[orderBy[0]] ? 1 : a[orderBy[0]] < b[orderBy[0]] ? -1 : 0) * (orderBy[1] === "desc" ? -1 : 1)
          : (a: any, b: any) => (a[orderBy] > b[orderBy] ? 1 : a[orderBy] < b[orderBy] ? -1 : 0);
    items.sort(cmp);
  }
  const refs = items.map((s) => s.ref);
  if (!query?.groupBy) return refs;
  const groups = new Map<string, { key: string; title: string | null; color: string | null; items: any[] }>();
  for (const snapshot of items) {
    const keys = query.groupBy(snapshot);
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      const descriptor = typeof k === "string" ? { key: k, title: null, color: null } : { key: k.key, title: k.title ?? null, color: k.color ?? null };
      if (!groups.has(descriptor.key)) groups.set(descriptor.key, { ...descriptor, items: [] });
      groups.get(descriptor.key)!.items.push(snapshot.ref);
    }
  }
  return [...groups.values()];
}

export function useWorkspaces(query?: any) {
  return collectionQuery(harness.clientState.workspaces, query);
}
export function useAgents(query?: any) {
  return collectionQuery(harness.clientState.agents, query);
}
export function useProjects(query?: any) {
  return collectionQuery(harness.clientState.projects, query);
}
export function useTerminals(query?: any) {
  return collectionQuery(harness.clientState.terminals, query);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export class PluginFileConflictError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "PluginFileConflictError";
  }
}
export class PluginFileDeletedError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "PluginFileDeletedError";
  }
}

function fileState(file: { path: string }, kind: "text" | "bytes" | "url") {
  const entry = harness.files[file?.path];
  if (entry?.error) return { status: "error", error: entry.error };
  if (entry && entry[kind] != null) return { status: "ready", [kind]: entry[kind] };
  return { status: "loading" };
}

export function useFileText(file: { path: string }) {
  return fileState(file, "text");
}
export function useFileBytes(file: { path: string }) {
  return fileState(file, "bytes");
}
export function useFileUrl(file: { path: string }) {
  return fileState(file, "url");
}

// ---------------------------------------------------------------------------
// Composer / new workspace / tab state
// ---------------------------------------------------------------------------

function makeDefaultComposer() {
  const rec = (method: string, args: any[]) => harness.composerCalls.push({ method, args });
  const composer: any = {
    context: "draft",
    prompt: "",
    attachments: [],
    agent: { provider: null, model: null, mode: null, thinking: null, options: {}, metadata: {} },
    setPrompt(text: string) { rec("setPrompt", [text]); composer.prompt = text; },
    insertText(text: string) { rec("insertText", [text]); composer.prompt += text; },
    focus: async (options?: any) => { rec("focus", [options]); },
    addAttachment(input: any) { rec("addAttachment", [input]); composer.attachments = [...composer.attachments, input]; },
    removeAttachment(input: any) { rec("removeAttachment", [input]); composer.attachments = composer.attachments.filter((a: any) => !(a.sourceId === input.sourceId && a.item?.id === input.itemId)); },
    setProvider: async (provider: string) => { rec("setProvider", [provider]); composer.agent.provider = provider; },
    setModel: async (modelId: string) => { rec("setModel", [modelId]); composer.agent.model = modelId; },
    setMode: async (modeId: string) => { rec("setMode", [modeId]); composer.agent.mode = modeId; },
    setThinking: async (thinkingOptionId: string) => { rec("setThinking", [thinkingOptionId]); composer.agent.thinking = thinkingOptionId; },
    setOptions: async (patch: any) => { rec("setOptions", [patch]); composer.agent.options = { ...composer.agent.options, ...patch }; },
    setMetadata: async (patch: any) => { rec("setMetadata", [patch]); composer.agent.metadata = { ...composer.agent.metadata, ...patch }; },
  };
  return composer;
}

export function useComposer() {
  if (!harness.composer) harness.composer = makeDefaultComposer();
  return harness.composer;
}

export function useComposers(selector: { agentId: string } | { focused: true }) {
  const key = "agentId" in selector ? selector.agentId : "focused";
  return harness.composers[key] ?? [];
}

function makeDefaultNewWorkspace() {
  const rec = (method: string, args: any[]) => harness.newWorkspaceCalls.push({ method, args });
  const nw: any = {
    host: { id: "ui-structure-mock", label: "Mock Host" },
    project: null,
    isolation: "local",
    baseRef: null,
    branch: null,
    metadata: {},
    setIsolation: async (isolation: string) => { rec("setIsolation", [isolation]); nw.isolation = isolation; },
    setBaseRef: async (ref: any) => { rec("setBaseRef", [ref]); nw.baseRef = ref; },
    setBranch: async (name: string | null) => { rec("setBranch", [name]); nw.branch = name; },
    setMetadata: async (patch: any) => { rec("setMetadata", [patch]); nw.metadata = { ...nw.metadata, ...patch }; },
  };
  return nw;
}

export function useNewWorkspace() {
  if (!harness.newWorkspace) harness.newWorkspace = makeDefaultNewWorkspace();
  return harness.newWorkspace;
}

export function useTabState(tab: { id: string; state?: unknown }, schema: { safeParse: (v: unknown) => { success: boolean; data?: any } }, defaultState: any) {
  const read = () => {
    const raw = harness.tabStates[tab.id] ?? tab.state;
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : defaultState;
  };
  const [state, setState] = useState(read);
  const set = useCallback(
    (next: any) => {
      harness.tabStates[tab.id] = next;
      setState(next);
    },
    [tab.id],
  );
  return [state, set];
}

// ---------------------------------------------------------------------------
// Translations (defineTranslations mirrors dist/client/translations.js validation;
// useTranslation resolves without i18next — see header simplifications)
// ---------------------------------------------------------------------------

const messageDefinitions = new WeakMap<object, { resources: any; key: string; options: any }>();

function flattenResource(resource: any, prefix = ""): Map<string, string> {
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) throw new Error("Translation resources must be objects of strings");
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(resource)) {
    if (!key || key.includes(".") || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error(`Invalid translation key: ${key}`);
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") result.set(path, value);
    else for (const [k, v] of flattenResource(value, path)) result.set(k, v);
  }
  return result;
}

function placeholders(value: string): string[] {
  return [...new Set([...value.matchAll(/{{-?\s*([^},\s]+)(?:[^}]*)}}/g)].map((m) => m[1]))].sort();
}

export function defineTranslations(definition: { resources: Record<string, any> & { en: any } }) {
  const english = flattenResource(definition.resources.en);
  if (!english.size) throw new Error("Plugin translations require English messages");
  for (const [locale, resource] of Object.entries(definition.resources)) {
    if (Intl.getCanonicalLocales(locale)[0] !== locale) throw new Error(`Translation locale must be canonical: ${locale}`);
    for (const [key, value] of flattenResource(resource)) {
      const source = english.get(key) ?? english.get(`${key.replace(/_(zero|one|two|few|many|other)$/, "")}_other`);
      if (source === undefined) throw new Error(`Unknown translation key in ${locale}: ${key}`);
      if (placeholders(value).join(",") !== placeholders(source).join(",")) throw new Error(`Translation placeholders differ in ${locale}: ${key}`);
    }
  }
  return {
    resources: definition.resources,
    message: (key: string, ...args: any[]) => {
      const source = english.get(key) ?? english.get(`${key}_other`);
      if (source === undefined) throw new Error(`Unknown translation key: ${key}`);
      const options = args[0];
      for (const name of placeholders(source)) {
        if (options?.[name] === undefined) throw new Error(`Missing translation value: ${name} (${key})`);
      }
      const message = Object.freeze({});
      messageDefinitions.set(message, { resources: definition.resources, key, options });
      return message;
    },
  };
}

function lookupResource(resource: any, key: string): string | undefined {
  let cur = resource;
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return typeof cur === "string" ? cur : undefined;
}

function interpolate(template: string, options: any): string {
  return template.replace(/{{-?\s*([^},\s]+)(?:[^}]*)}}/g, (_m, name) => String(options?.[name] ?? ""));
}

export function useTranslation(messages: { resources: Record<string, any> }) {
  const locale = harness.locale;
  const t = useCallback(
    (key: string, ...args: any[]) => {
      const options = args[0] ?? {};
      const resource = messages.resources[locale] ?? messages.resources.en;
      let template = lookupResource(resource, key);
      if (template === undefined && options.count != null) {
        const category = new Intl.PluralRules(locale).select(options.count);
        template = lookupResource(resource, `${key}_${category}`) ?? lookupResource(resource, `${key}_other`);
      }
      if (template === undefined) template = lookupResource(messages.resources.en, key) ?? lookupResource(messages.resources.en, `${key}_other`);
      if (template === undefined) throw new Error(`Unknown translation key: ${key}`);
      return interpolate(template, options);
    },
    [messages, locale],
  );
  return { locale, t };
}

// ---------------------------------------------------------------------------
// Workspace layout
// ---------------------------------------------------------------------------

export class PluginWorkspaceUnavailableError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "PluginWorkspaceUnavailableError";
  }
}

const EMPTY_LAYOUT_STATE = {
  panes: [],
  tabs: [],
  focusedPaneId: null,
  focusedTabId: null,
  explorer: { visible: false },
};

export function useWorkspaceLayout(workspaceId: string, selector?: (state: any) => any) {
  const known = harness.layouts[workspaceId] != null || harness.clientState.workspaces.some((w) => w.id === workspaceId || w.ref?.id === workspaceId);
  const rec = (method: string, args: any[]) => {
    harness.layoutCalls.push({ method, workspaceId, args });
    if (!known) throw new PluginWorkspaceUnavailableError(`Workspace ${workspaceId} is not on screen on the plugin's host`);
  };
  let tabSeq = 0;
  const handle = {
    workspaceId,
    open(target: any, options?: any) { rec("open", [target, options]); return { tabId: `mock-tab-${++tabSeq}`, paneId: null }; },
    focus(tabId: string) { rec("focus", [tabId]); },
    close(tabId: string) { rec("close", [tabId]); },
    move(tabId: string, placement: any) { rec("move", [tabId, placement]); return { tabId, paneId: null }; },
    closePane(paneId: string) { rec("closePane", [paneId]); },
    explorer: {
      show() { rec("explorer.show", []); },
      hide() { rec("explorer.hide", []); },
      toggle() { rec("explorer.toggle", []); },
    },
    get() { return harness.layouts[workspaceId] ?? EMPTY_LAYOUT_STATE; },
    subscribe(_listener: (event: any) => void) { return () => {}; },
  };
  return selector ? selector(handle.get()) : handle;
}

// ---------------------------------------------------------------------------
// PaseoApi (usePaseo / getPaseoClient)
// ---------------------------------------------------------------------------

function notSimulated(method: string): never {
  throw new Error(`[ui-structure] ${method} is daemon-backed and not simulated by the standard mock; inject harness.paseoApi (or the specific harness field) to provide behavior`);
}

function makeDefaultPaseoApi(): any {
  const rec = (method: string, args: any[]) => harness.paseoCalls.push({ method, args });
  const noopUnsub = () => () => {};
  const list = (kind: string) => async (options?: any) => {
    rec(`${kind}.list`, [options]);
    const injected = harness.paseoListResults[kind];
    if (injected) return injected;
    throw new Error(`[ui-structure] paseo.${kind}.list: inject harness.paseoListResults.${kind} (full protocol result) or harness.paseoApi — wire shapes are not fabricated`);
  };
  const workspaceHandle = (x: any) => {
    const id = refId(x);
    return {
      id,
      projectId: null, directory: null, name: null, status: null, metadata: null,
      agents: { create: async (options: any) => { rec("workspaces.ref.agents.create", [options]); notSimulated("workspaces.ref(...).agents.create"); } },
      terminals: {
        create: async (options: any) => { rec("workspaces.ref.terminals.create", [options]); notSimulated("workspaces.ref(...).terminals.create"); },
        list: async (options: any) => { rec("workspaces.ref.terminals.list", [options]); return { entries: harness.clientState.terminals.filter((t) => t.workspace?.id === id).map((t) => ({ id: t.id, workspaceId: id, cwd: "", name: t.title ?? "" })), requestId: "ui-structure-mock" }; },
      },
      current: () => null,
      refresh: async (options?: any) => { rec("workspaces.ref.refresh", [options]); return null; },
      setTitle: async (title: string | null) => { rec("workspaces.ref.setTitle", [title]); return { title }; },
      setMetadata: async (patch: any) => { rec("workspaces.ref.setMetadata", [patch]); },
      setPinned: async (pinned: boolean) => { rec("workspaces.ref.setPinned", [pinned]); return { pinnedAt: pinned ? new Date().toISOString() : null }; },
      setLabel: async (name: string, options: any) => { rec("workspaces.ref.setLabel", [name, options]); return { labels: [] }; },
      setBaseBranch: async (options: any) => { rec("workspaces.ref.setBaseBranch", [options]); return { baseRef: null }; },
      archive: async () => { rec("workspaces.ref.archive", []); return { requestId: "ui-structure-mock", workspaceId: id, archivedAt: new Date().toISOString(), error: null }; },
      subscribe: (_handler: any) => { rec("workspaces.ref.subscribe", []); return noopUnsub(); },
    };
  };
  const agentHandle = (x: any) => {
    const id = refId(x);
    const daemonMethod = (name: string) => async (...args: any[]) => { rec(`agents.ref.${name}`, args); notSimulated(`agents.ref(...).${name}`); };
    return {
      id,
      address: { serverId: "ui-structure-mock", agentId: id },
      workspaceId: null, cwd: null, status: null, capabilities: null, availableModes: null,
      pendingPermissions: null, activeTurn: null, lastUsage: null, lastError: null, features: null,
      options: null, controls: null, metadata: null, runtimeInfo: null, archivedAt: null,
      timeline: { subscribe: noopUnsub },
      backgroundWork: { list: async () => { rec("agents.ref.backgroundWork.list", []); return { items: [] }; } },
      queue: { list: async () => { rec("agents.ref.queue.list", []); return { items: [] }; } },
      current: () => null,
      refresh: async () => { rec("agents.ref.refresh", []); return null; },
      reload: daemonMethod("reload"),
      send: daemonMethod("send"),
      respondToPermission: daemonMethod("respondToPermission"),
      setOptions: daemonMethod("setOptions"),
      setMetadata: daemonMethod("setMetadata"),
      run: daemonMethod("run"),
      waitForFinish: daemonMethod("waitForFinish"),
      commands: daemonMethod("commands"),
      archive: daemonMethod("archive"),
      detach: daemonMethod("detach"),
      subscribe: (_handler: any) => { rec("agents.ref.subscribe", []); return noopUnsub(); },
    };
  };
  const terminalHandle = (x: any) => {
    const id = refId(x);
    return {
      id,
      current: () => null,
      refresh: async () => { rec("terminals.ref.refresh", []); return null; },
      write: (data: string) => { rec("terminals.ref.write", [data]); return data.length; },
      sendKeys: (keys: readonly string[]) => { rec("terminals.ref.sendKeys", [keys]); return keys.join("").length; },
      capture: async (options?: any) => { rec("terminals.ref.capture", [options]); notSimulated("terminals.ref(...).capture"); },
      kill: async () => { rec("terminals.ref.kill", []); },
    };
  };
  const providerMethod = (name: string) => async (...args: any[]) => { rec(`providers.${name}`, args); notSimulated(`providers.${name}`); };
  return {
    hosts: {
      list: async () => { rec("hosts.list", []); if (harness.hostDirectory) return harness.hostDirectory; notSimulated("hosts.list (inject harness.hostDirectory)"); },
      observe: () => { rec("hosts.observe", []); notSimulated("hosts.observe"); },
      add: async (input: any) => { rec("hosts.add", [input]); notSimulated("hosts.add"); },
      update: async (id: string, patch: any) => { rec("hosts.update", [id, patch]); notSimulated("hosts.update"); },
      remove: async (id: string) => { rec("hosts.remove", [id]); notSimulated("hosts.remove"); },
      client: async (serverId: string) => { rec("hosts.client", [serverId]); return getPaseoClient(serverId); },
    },
    dispose: async () => { rec("dispose", []); },
    observeEvents: (handler: any) => { rec("observeEvents", []); return noopUnsub(); },
    terminals: {
      create: async (options: any) => { rec("terminals.create", [options]); notSimulated("terminals.create"); },
      list: list("terminals"),
      ref: terminalHandle,
    },
    workspaces: {
      list: list("workspaces"),
      ref: workspaceHandle,
      open: async (input: any) => { rec("workspaces.open", [input]); notSimulated("workspaces.open"); },
      create: async (options: any) => { rec("workspaces.create", [options]); notSimulated("workspaces.create"); },
      archive: async (workspace: any) => { rec("workspaces.archive", [workspace]); return workspaceHandle(workspace).archive(); },
      subscribe: (_handler: any) => { rec("workspaces.subscribe", []); return noopUnsub(); },
    },
    projects: {
      list: list("projects"),
      subscribe: (_handler: any) => { rec("projects.subscribe", []); return noopUnsub(); },
      ref: (projectRef: any) => ({
        ref: projectRef,
        open: () => { rec("projects.ref.open", [projectRef]); },
        createWorkspace: async (input: any) => { rec("projects.ref.createWorkspace", [input]); notSimulated("projects.ref(...).createWorkspace"); },
      }),
    },
    agents: {
      list: list("agents"),
      ref: agentHandle,
      create: async (options: any) => { rec("agents.create", [options]); notSimulated("agents.create"); },
      subscribe: (_handler: any) => { rec("agents.subscribe", []); return noopUnsub(); },
    },
    providers: {
      listModels: providerMethod("listModels"),
      listModes: providerMethod("listModes"),
      listControls: providerMethod("listControls"),
      listFeatures: providerMethod("listFeatures"),
      listAvailable: providerMethod("listAvailable"),
      snapshot: providerMethod("snapshot"),
      waitForReady: providerMethod("waitForReady"),
      refresh: providerMethod("refresh"),
      diagnostic: providerMethod("diagnostic"),
      listUsage: providerMethod("listUsage"),
      subscribe: (_handler: any) => { rec("providers.subscribe", []); return noopUnsub(); },
    },
    config: {
      get: async () => { rec("config.get", []); notSimulated("config.get"); },
      patch: async (config: any) => { rec("config.patch", [config]); notSimulated("config.patch"); },
    },
  };
}

export function usePaseo(): any {
  return harness.paseoApi ?? makeDefaultPaseoApi();
}

export function getPaseoClient(serverId: string): any {
  const client = harness.paseoClients[serverId];
  if (!client) throw new Error(`[ui-structure] getPaseoClient(${serverId}): no online host client injected (harness.paseoClients["${serverId}"])`);
  return client;
}