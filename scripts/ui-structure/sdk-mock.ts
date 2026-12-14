/**
 * @getpaseo/plugin root-entry stand-in — canonical-v3 G2 core (v3-r2).
 *
 * PROVENANCE: behavior mirrors @getpaseo/plugin@0.20.3 dist/{rpc,settings,attachments,icons}.js
 * VERBATIM (the root entry's dist JS is a real implementation, not a stub). The export
 * surface is exactly the 9 runtime value exports of dist/index.d.ts, re-verified unchanged
 * on 0.21.3; `definePlugin` (present in earlier drafts) does NOT exist in the SDK and was
 * removed. The alignment guard (alignment-guard.mjs) verifies this surface against the
 * installed SDK.
 */
import { z } from "zod";

// --- dist/rpc.js ---
const RPC_NAME = /^[a-z][a-z0-9._-]*$/;

export function defineRpc(definition: any) {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin RPC method: ${definition.name}`);
  return { ...definition, name };
}

export function defineSubscription(definition: any) {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin subscription: ${definition.name}`);
  return { ...definition, name };
}

// --- dist/settings.js ---
export function defineSettings(definition: any) {
  if (!/^[a-z][a-z0-9_-]*$/.test(definition.id)) throw new Error("Invalid settings ID");
  if (definition.scope !== "host" && definition.scope !== "device") throw new Error("Invalid settings scope");
  if (!Number.isSafeInteger(definition.version) || definition.version < 1) throw new Error("Invalid settings version");
  return definition;
}

const SettingsReadResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), revision: z.string(), values: z.json() }),
  z.object({ status: z.literal("invalid"), revision: z.string(), error: z.string() }),
]);

const SettingsWriteResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), revision: z.string(), values: z.json() }),
  z.object({ status: z.literal("conflict"), error: z.string() }),
  z.object({ status: z.literal("invalid"), error: z.string() }),
]);

export function settingsRpc(id: string) {
  return {
    read: defineRpc({
      name: `settings.${id}.read`,
      input: z.object({}),
      output: SettingsReadResultSchema,
    }),
    write: defineRpc({
      name: `settings.${id}.write`,
      input: z.object({ revision: z.string(), values: z.json() }),
      output: SettingsWriteResultSchema,
    }),
    reset: defineRpc({
      name: `settings.${id}.reset`,
      input: z.object({ revision: z.string() }),
      output: SettingsWriteResultSchema,
    }),
  };
}

// --- dist/attachments.js ---
export function defineAttachmentSource(definition: any) {
  return definition;
}

export const PluginAttachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.url(),
  text: z.string(),
  resourceType: z.string(),
});

export const PluginAttachmentSearchPayloadSchema = z.object({
  items: z.array(PluginAttachmentItemSchema),
});

// --- dist/icons.js ---
export const PLUGIN_SVG_ICON_MAX_BYTES = 64 * 1024;
const EXTERNAL_HREF = /\s(?:href|xlink:href)\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))/gi;

/**
 * Why Paseo refuses to render this SVG, or null when it is a self-contained document.
 */
export function findSvgIconProblem(svg: string): string | null {
  if (new TextEncoder().encode(svg).byteLength > PLUGIN_SVG_ICON_MAX_BYTES) {
    return "exceeds 64 KiB";
  }
  if (!/^\s*<svg(?:\s|>)/i.test(svg)) return "not an SVG document";
  if (/<script(?:\s|>)/i.test(svg)) return "script elements are not allowed";
  if (/<foreignObject(?:\s|>)/i.test(svg)) return "foreignObject elements are not allowed";
  if (/<style(?:\s|>)/i.test(svg)) return "style elements are not allowed";
  if (/\son[a-z0-9_-]*\s*=/i.test(svg)) return "event-handler attributes are not allowed";
  if (/javascript\s*:/i.test(svg)) return "javascript URLs are not allowed";
  for (const match of svg.matchAll(EXTERNAL_HREF)) {
    const href = match[2] ?? match[3] ?? "";
    if (!href.startsWith("#")) return "external href references are not allowed";
  }
  return null;
}