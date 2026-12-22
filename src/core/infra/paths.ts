import { readdirSync, statSync, unlinkSync } from "fs";
import { join } from "path";

const REPORT_KEEP_MS = 14 * 24 * 3600 * 1000;
const REPORT =
  /-model-tests\.json$|-reconcile\.json$|^observe-.*\.jsonl$|^catalog-|^cost-breakdown-/;

export function logsDir(): string {
  return join(process.cwd(), "logs");
}

export function pruneOldReports(): void {
  const cutoff = Date.now() - REPORT_KEEP_MS;
  for (const name of readdirSync(logsDir())) {
    const path = join(logsDir(), name);
    if (REPORT.test(name) && statSync(path).mtimeMs < cutoff) unlinkSync(path);
  }
}
