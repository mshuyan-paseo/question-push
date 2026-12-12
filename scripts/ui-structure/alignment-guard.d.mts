/**
 * Type declarations for alignment-guard.mjs — canonical-v3 G2 (v3-r2 final).
 * Lets strict (noImplicitAny) repos typecheck vitest-adapter.ts / any TS importer.
 */
export interface GuardProblem {
  entry: string;
  kind: "missing" | "extra" | "unrecognized-export" | "version-mismatch";
  name: string;
}
export interface GuardResult {
  ok: boolean;
  problems: GuardProblem[];
  counts: Array<{ entry: string; sdk: number; mock: number }>;
  /** Installed @getpaseo/plugin version read from sdkDir/package.json (v3-r3). */
  sdkVersion: string;
}
export interface DtsParseResult {
  names: string[];
  problems: Array<{ file: string; line: number; text: string; reason: string }>;
}
export declare const GUARD_ENTRIES: Array<{ specifier: string; dts: string; mock: string }>;
/** FAIL-CLOSED: unrecognized export forms in the .d.ts are returned as problems. */
export declare function sdkValueExports(dtsPath: string): DtsParseResult;
export declare function mockValueExports(mockPath: string): string[];
export declare function runAlignmentGuard(opts: { sdkDir: string; mocksDir?: string }): GuardResult;
export declare function formatGuardReport(result: GuardResult): string;
export declare function resolveSdkDir(fromUrl: string): string;