import type * as NodeFS from "node:fs";

export const lockModuleVersion: "3.3.6";
export const unavailableLockModule: number;
export const snapshotWorkerSource: string;
export function runSnapshotWorker(args: string): void;
export function resolveLegacyDatabase(
  fs: typeof NodeFS,
  entry: string,
): { path: string; identity: string } | null;
