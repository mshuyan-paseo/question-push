/**
 * @getpaseo/plugin/client stand-in — canonical-v3 G2 core.
 * useRpc returns a configurable async stub per contract name (unstubbed calls record
 * and resolve {}); useSettings defaults to ready with values parsed by the definition's
 * real zod schema; useSubscription exposes harness.subscriptionState and captures the
 * push callback so scenarios can simulate server events.
 */
import { useCallback } from "react";
import { harness } from "./harness-state";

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

export function useSettings(def: { schema?: { parse: (input: unknown) => any } }) {
  if (harness.settingsOverride) return harness.settingsOverride;
  return {
    status: "ready",
    values: def?.schema ? def.schema.parse({}) : {},
    saving: false,
    saveError: null,
    revision: 1,
    save: async () => true,
    reload: async () => {},
    reset: async () => true,
  };
}

export function useSubscription(
  contract: { name: string },
  input: unknown,
  onData: (event: any) => void,
) {
  harness.subscriptionPush = onData;
  return harness.subscriptionState;
}

export function usePaseo() {
  return { agents: { list: async () => ({ entries: [], subscription: { release: async () => {}, subscribe: () => {} } }) } };
}