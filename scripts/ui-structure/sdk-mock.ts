/**
 * Minimal @getpaseo/plugin stand-in — canonical-v3 G2 core.
 * Definition helpers keep their payload so useRpc/useSettings/useSubscription mocks
 * can key off contract.name / schema. Real zod schemas from the repo still validate
 * stub data in scenario tests.
 */
export const defineRpc = (def: Record<string, unknown>) => ({ kind: "rpc", ...def });
export const defineSubscription = (def: Record<string, unknown>) => ({ kind: "subscription", ...def });
export const defineSettings = (def: Record<string, unknown>) => ({ kind: "settings", ...def });
export const definePlugin = (def: Record<string, unknown>) => ({ kind: "plugin", ...def });