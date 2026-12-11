/**
 * Mutable harness state shared by the client/ui mocks and scenario tests — canonical-v3 G2 core.
 * Scenario tests configure rpcImpls / settingsOverride / subscriptionState before rendering
 * and call resetHarness() between scenarios.
 */
export interface HarnessState {
  rpcImpls: Record<string, (input?: any) => Promise<any>>;
  rpcCalls: Array<{ name: string; input: any }>;
  settingsOverride: any | null;
  subscriptionState: { status: string; error?: { message: string } | null };
  subscriptionPush: ((event: any) => void) | null;
  toastCalls: Array<{ kind: "show" | "error"; message: string; options?: any }>;
  inputHandleCalls: Array<{ method: string; args: any[] }>;
}

export const harness: HarnessState = {
  rpcImpls: {},
  rpcCalls: [],
  settingsOverride: null,
  subscriptionState: { status: "open", error: null },
  subscriptionPush: null,
  toastCalls: [],
  inputHandleCalls: [],
};

export function resetHarness() {
  harness.rpcImpls = {};
  harness.rpcCalls = [];
  harness.settingsOverride = null;
  harness.subscriptionState = { status: "open", error: null };
  harness.subscriptionPush = null;
  harness.toastCalls = [];
  harness.inputHandleCalls = [];
}

export const toastApi = {
  show(message: string, options?: any) {
    harness.toastCalls.push({ kind: "show", message, options });
  },
  error(message: string) {
    harness.toastCalls.push({ kind: "error", message });
  },
};