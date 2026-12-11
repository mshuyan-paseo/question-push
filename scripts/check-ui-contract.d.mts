export interface UiContractViolation {
  file: string;
  line: number;
  rule: "U1" | "U3" | "U4" | "U5";
  message: string;
}

export interface UiContractResult {
  scanned: string[];
  violations: UiContractViolation[];
}

export function checkUiContract(root?: string): UiContractResult;