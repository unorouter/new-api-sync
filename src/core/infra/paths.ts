import { mkdirSync, readdirSync, statSync, unlinkSync } from "fs";
import { join } from "path";

const REPORT_KEEP_MS = 14 * 24 * 3600 * 1000;

/** What a run remembers: verdicts, keys, ledgers. Never pruned here. */
export function logsDir(): string {
  return join(process.cwd(), "logs");
}

/** One file per run or day, gone after two weeks. */
export function reportsDir(): string {
  const dir = join(logsDir(), "reports");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function pruneOldReports(): void {
  const cutoff = Date.now() - REPORT_KEEP_MS;
  for (const name of readdirSync(reportsDir())) {
    const path = join(reportsDir(), name);
    if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
  }
}
