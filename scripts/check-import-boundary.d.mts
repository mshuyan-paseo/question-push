export interface ImportBoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  package: string;
  reason: string;
}

export interface ImportBoundaryResult {
  declared: string[];
  entries: string[];
  scannedServer: string[];
  scannedClient: string[];
  violations: ImportBoundaryViolation[];
}

export function checkImportBoundary(root?: string): ImportBoundaryResult;
