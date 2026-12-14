/**
 * Faithful test doubles for @getpaseo/plugin/client/ui — canonical-v3 G2 core.
 *
 * PROVENANCE / VERSION: SettingsCard below reproduces VERBATIM the host implementation
 * of Paseo v0.20.3 (packages/app/src/components/settings/index.tsx, quoted in COMMON-R6
 * §5.1): Children.toArray over DIRECT children, one wrapper View per child, rowBorder on
 * all but the first. Children.toArray flattens arrays but NOT Fragments or custom
 * components. If the host changes this semantics, re-verify against the installed host
 * web-ui bundle (R4 host-settings-card-evidence.txt method) and bump this header.
 * The G1 gate's exact host/SDK version alignment is the natural re-verification checkpoint.
 * 0.21.3 upgrade: the export surface was re-verified against the installed SDK by
 * alignment-guard.mjs (only ProjectIcon was added); the SettingsCard slot semantics above
 * are carried over unchanged and re-exercised by the runtime structure tests.
 *
 * v3-r3 slot fidelity (R4-v3 B1; host bundle module 853/1565/1567, evidence
 * review/scratch-R4-v3/host-section-slots-evidence.txt + SettingsRow extraction):
 *  - SettingsSection/SettingsGroup.info → host SettingsInfoTip → TooltipContent → **Text**.
 *    The double wraps info in Text inside the section-info marker (NOT a plain View).
 *  - trailing → host HeadingTrailing View { height:0, justifyContent:"center", flexShrink:1 }.
 *  - Settings* row children → host renders them in the row's CONTROL slot
 *    (View style { flexShrink:1, maxWidth:"100%" }); the double wraps children in a
 *    row-control marker View. SettingsGroup is the host's deprecated alias of
 *    SettingsSection with identical slot semantics (host module 1565).
 *
 * Markers (data-spike) let structure-check.ts identify cards/slots/sections/heading slots
 * in the rendered host tree. Row doubles render opaque host nodes named after the
 * component, carrying their props (label/hint/error/testID...) for U3 and row counting.
 */
import {
  Children,
  createElement,
  forwardRef,
  isValidElement,
  useImperativeHandle,
  type ReactNode,
} from "react";
import { View, Text } from "./rn-mock";
import { harness, toastApi } from "./harness-state";

export function SettingsCard({ children, testID }: { children?: ReactNode; testID?: string }) {
  return createElement(
    View,
    { testID, "data-spike": "SettingsCard" },
    Children.toArray(children).map((child, index) =>
      createElement(
        View,
        {
          key: isValidElement(child) ? child.key : index,
          "data-spike": "card-slot",
          style: index ? { borderTopWidth: 1 } : undefined,
        },
        child,
      ),
    ),
  );
}

export function SettingsSection({
  title,
  info,
  trailing,
  children,
  testID,
}: {
  title: string;
  info?: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
  testID?: string;
}) {
  return createElement(
    View,
    { testID, "data-spike": "SettingsSection" },
    createElement(
      View,
      { "data-spike": "section-header" },
      createElement(
        View,
        { "data-spike": "section-title-row" },
        createElement(Text, null, title),
        // host: SettingsInfoTip → TooltipContent → Text(info). The tooltip trigger
        // (icon Pressable) is omitted; the structural fact is info lands INSIDE Text.
        info != null
          ? createElement(View, { "data-spike": "section-info" }, createElement(Text, { style: { maxWidth: 280 } }, info))
          : null,
      ),
      // host HeadingTrailing: View { height:0, justifyContent:"center", flexShrink:1 }
      trailing != null
        ? createElement(View, { "data-spike": "section-trailing", style: { height: 0, justifyContent: "center", flexShrink: 1 } }, trailing)
        : null,
    ),
    children,
  );
}

// Host SettingsGroup is the deprecated alias of SettingsSection with identical
// title/info/trailing slot semantics (host module 1565) — same double, same markers.
export const SettingsGroup = SettingsSection;

// Row doubles: opaque host nodes named after the host component. SettingsInput also
// exposes the SettingsInputHandle contract (focus/blur/getText/replaceText).
// v3-r3: children render inside a row-control marker View, mirroring the host's
// control slot (View { flexShrink:1, maxWidth:"100%" }, host module 853).
function makeRowDouble(name: string) {
  const Double = forwardRef<any, any>((props, ref) => {
    useImperativeHandle(
      ref,
      () => ({
        focus: () => harness.inputHandleCalls.push({ method: "focus", args: [] }),
        blur: () => harness.inputHandleCalls.push({ method: "blur", args: [] }),
        getText: () => "",
        replaceText: (text: string) => harness.inputHandleCalls.push({ method: "replaceText", args: [text] }),
      }),
      [],
    );
    const { children, ...rest } = props ?? {};
    return createElement(
      name,
      rest,
      children != null
        ? createElement(View, { "data-spike": "row-control", style: { flexShrink: 1, maxWidth: "100%" } }, children)
        : null,
    );
  });
  Double.displayName = name;
  return Double;
}

export const SettingsRow = makeRowDouble("SettingsRow");
export const SettingsSwitch = makeRowDouble("SettingsSwitch");
export const SettingsSelect = makeRowDouble("SettingsSelect");
export const SettingsInput = makeRowDouble("SettingsInput");
export const SettingsAction = makeRowDouble("SettingsAction");

export const Icon = "Icon";
export const ProviderIcon = "ProviderIcon";
/**
 * Opaque host node like Icon/ProviderIcon: keeps its props (project/size/displayName/testID)
 * in the rendered tree for structural assertions. Added for SDK 0.21.3 (ProjectIconProps:
 * project: ProjectRef, size?, displayName?, testID?); icon fetching/lettered fallback is
 * host behavior and is not simulated.
 */
export const ProjectIcon = "ProjectIcon";
export const Loading = "Loading";
export const Markdown = "Markdown";
export const ScrollView = "ScrollView";

/**
 * FlatList double (v3-r2): renders the data items through renderItem inside a host
 * 'FlatList' marker node. Virtualization/separators are not simulated; structural
 * checks see exactly the rows renderItem produces.
 */
export function FlatList(props: any) {
  const data = props?.data ?? [];
  const separators = { highlight: () => {}, unhighlight: () => {}, updateProps: () => {} };
  const items = typeof props?.renderItem === "function"
    ? data.map((item: any, index: number) => props.renderItem({ item, index, separators }))
    : null;
  return createElement("FlatList", props, items);
}
export const StreamedText = "StreamedText";
export const Shortcut = "Shortcut";
export const ExternalLink = "ExternalLink";
export const SidebarRow = "SidebarRow";
export const SidebarSeparator = "SidebarSeparator";
export const WorkspaceRowBadge = "WorkspaceRowBadge";
export const ComposerPill = "ComposerPill";
export const DocumentFrame = "DocumentFrame";
export const HtmlFrame = "HtmlFrame";
export const AgentChat = "AgentChat";
export const Toggle = "Toggle";
export const Select = "Select";
export const Action = "Action";
export const Combobox = "Combobox";

export const TextInput = forwardRef<any, any>((props, ref) => {
  useImperativeHandle(ref, () => ({ focus: () => {}, blur: () => {}, clear: () => {} }), []);
  return createElement("TextInput", props);
});
TextInput.displayName = "TextInput";

export async function copyText(_text: string): Promise<void> {}

export function useToast() {
  return toastApi;
}

export const Modal = Object.assign(
  ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("Modal", null, children) : null,
  { Content: ({ children }: { children?: ReactNode }) => createElement("ModalContent", null, children) },
);