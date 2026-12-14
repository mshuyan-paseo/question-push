/**
 * Mutable harness state shared by the client/ui mocks and scenario tests — canonical-v3 G2 core.
 * v3-r2: extended to cover the full SDK /client surface (CANON-V3-R2 §2); re-verified on 0.21.3.
 * Scenario tests configure the fields below before rendering and call resetHarness()
 * between scenarios. Every record array is reset by resetHarness().
 */
export interface HarnessState {
  // --- RPC / settings / subscription (existing) ---
  rpcImpls: Record<string, (input?: any) => Promise<any>>;
  rpcCalls: Array<{ name: string; input: any }>;
  settingsOverride: any | null;
  subscriptionState: { status: "connecting" | "live" | "closed" | "error"; error?: Error | null };
  subscriptionPush: ((event: any) => void) | null;
  toastCalls: Array<{ kind: "show" | "error"; message: string; options?: any }>;
  inputHandleCalls: Array<{ method: string; args: any[] }>;

  // --- client state collections (useAgent/useWorkspace/... and list hooks derive from these) ---
  clientState: {
    workspaces: any[]; // PluginWorkspaceSnapshot[]
    agents: any[]; // PluginAgentSnapshot[]
    projects: any[]; // PluginProjectSnapshot[]
    terminals: any[]; // PluginTerminalSnapshot[]
  };
  hosts: any[]; // PluginHostSummary[]

  // --- files (useFileText/useFileBytes/useFileUrl keyed by file.path) ---
  files: Record<string, { text?: string; bytes?: Uint8Array; url?: string; error?: Error }>;
  fileCalls: Array<{ method: string; path: string; args: any[] }>;

  // --- composers / new workspace / tab state / layout ---
  composer: any | null; // PluginComposer override
  composers: Record<string, any[]>; // selector key → PluginComposer[]
  composerCalls: Array<{ method: string; args: any[] }>;
  newWorkspace: any | null; // PluginNewWorkspace override
  newWorkspaceCalls: Array<{ method: string; args: any[] }>;
  tabStates: Record<string, any>; // tab.id → persisted state
  layouts: Record<string, any>; // workspaceId → PluginWorkspaceLayoutState override
  layoutCalls: Array<{ method: string; workspaceId: string; args: any[] }>;

  // --- actions / translations ---
  actionScopes: Array<{ name: string; active: boolean }>;
  actionHandlers: Array<{ action: string; options: any }>;
  locale: string;

  // --- side effects ---
  externalUrls: string[]; // openExternalUrl calls
  externalUrlImpl: ((url: string) => Promise<void>) | null;
  shareCalls: Array<{ content: any }>; // react-native Share.share calls

  // --- PaseoApi (usePaseo / getPaseoClient) ---
  paseoApi: any | null; // full override
  paseoClients: Record<string, any>; // serverId → PaseoApi
  paseoListResults: Record<string, any>; // 'agents'|'workspaces'|'projects'|'terminals' → full list result
  paseoCalls: Array<{ method: string; args: any[] }>;
  hostDirectory: any | null; // hosts.list() result override
}

export const harness: HarnessState = {
  rpcImpls: {},
  rpcCalls: [],
  settingsOverride: null,
  subscriptionState: { status: "live", error: null },
  subscriptionPush: null,
  toastCalls: [],
  inputHandleCalls: [],

  clientState: { workspaces: [], agents: [], projects: [], terminals: [] },
  hosts: [],

  files: {},
  fileCalls: [],

  composer: null,
  composers: {},
  composerCalls: [],
  newWorkspace: null,
  newWorkspaceCalls: [],
  tabStates: {},
  layouts: {},
  layoutCalls: [],

  actionScopes: [],
  actionHandlers: [],
  locale: "en",

  externalUrls: [],
  externalUrlImpl: null,
  shareCalls: [],

  paseoApi: null,
  paseoClients: {},
  paseoListResults: {},
  paseoCalls: [],
  hostDirectory: null,
};

export function resetHarness() {
  harness.rpcImpls = {};
  harness.rpcCalls = [];
  harness.settingsOverride = null;
  harness.subscriptionState = { status: "live", error: null };
  harness.subscriptionPush = null;
  harness.toastCalls = [];
  harness.inputHandleCalls = [];
  harness.clientState = { workspaces: [], agents: [], projects: [], terminals: [] };
  harness.hosts = [];
  harness.files = {};
  harness.fileCalls = [];
  harness.composer = null;
  harness.composers = {};
  harness.composerCalls = [];
  harness.newWorkspace = null;
  harness.newWorkspaceCalls = [];
  harness.tabStates = {};
  harness.layouts = {};
  harness.layoutCalls = [];
  harness.actionScopes = [];
  harness.actionHandlers = [];
  harness.locale = "en";
  harness.externalUrls = [];
  harness.externalUrlImpl = null;
  harness.shareCalls = [];
  harness.paseoApi = null;
  harness.paseoClients = {};
  harness.paseoListResults = {};
  harness.paseoCalls = [];
  harness.hostDirectory = null;
}

export const toastApi = {
  show(message: string, options?: any) {
    harness.toastCalls.push({ kind: "show", message, options });
  },
  error(message: string) {
    harness.toastCalls.push({ kind: "error", message });
  },
};