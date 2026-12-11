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
 *
 * Markers (data-spike) let structure-check.ts identify cards/slots/sections in the
 * rendered host tree. Row doubles render opaque host nodes named after the component,
 * carrying their props (label/hint/error/testID...) for U3 and row counting.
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
      createElement(Text, null, title),
      info != null ? createElement(View, { "data-spike": "section-info" }, info) : null,
      trailing != null ? createElement(View, { "data-spike": "section-trailing" }, trailing) : null,
    ),
    children,
  );
}

export const SettingsGroup = SettingsSection;

// Row doubles: opaque host nodes named after the host component. SettingsInput also
// exposes the SettingsInputHandle contract (focus/blur/getText/replaceText).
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
    return createElement(name, props);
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