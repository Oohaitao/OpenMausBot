import { accessSync, chmodSync, constants } from "node:fs";

// A shared checkout may already have the Git executable bit and a different owner.
export function ensureExecutable(path: string) {
  try {
    accessSync(path, constants.X_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    chmodSync(path, 0o755);
  }
}
