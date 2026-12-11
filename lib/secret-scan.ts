export interface SecretFinding {
  /** Workspace-relative path (or pack entry name) of the scanned file. */
  file: string
  /** 1-based line number of the hit. */
  line: number
  /** Canonical rule name (rules_version 1 set, shared with the backend). */
  rule: string
  /** First 4 chars of the matched secret + "..." (never the full value). */
  excerpt: string
}

// The same scanner runs in the daemon and the standalone Node watcher.
export { SECRET_SCAN_RULES_VERSION, SECRET_SCAN_RULE_NAMES, isPlaceholderValue, maskSecret,
  jwtMatch, privateKeyBlockMatch, awsSecretMatch } from './secret-scan.mjs'
import * as scanner from './secret-scan.mjs'
export const scanText: (file: string, text: string) => SecretFinding[] = scanner.scanText
export const scanFiles: (files: Array<{ path: string; text: string }>) => SecretFinding[] = scanner.scanFiles
