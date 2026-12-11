/**
 * Type declarations for redirects.mjs — canonical-v3 G2.
 * Lets strict (noImplicitAny) repos typecheck vitest-adapter.ts / any TS importer.
 */
export declare function harnessRedirects(): Record<string, string>;

/** React single-instance redirects resolved from the adopting repo's node_modules. */
export declare function reactRedirects(requireFn: { resolve(id: string): string }): Record<string, string>;
