import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from "node:fs";
import { digest } from "./mandate-db.ts";

type Source = { identity: string; ctime: bigint; hash: string };

function changed(): never {
  throw new Error("Mandate JSON changed outside this ledger. Reconcile the saved versions first.");
}

function version(s: BigIntStats, hash: string): Source {
  if (!s.isFile()) changed();
  return { identity: [s.dev, s.ino, s.size, s.mtimeNs].join("/"), ctime: s.ctimeNs, hash };
}

export function sourceVersion(path: string, hash: string) {
  return version(lstatSync(path, { bigint: true }), hash);
}

// A mode or ACL change updates ctime without touching the legacy export. Only
// revalidate that case. Never absorb a replacement, an edit, or a moving target.
export function checkedSource(path: string, saved?: Source): Source | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat && !saved) return;
  if (!stat || !saved) changed();
  const next = version(stat, saved.hash);
  if (next.identity !== saved.identity) changed();
  if (next.ctime === saved.ctime) return saved;

  const stable = (s: BigIntStats) => {
    const check = version(s, saved.hash);
    if (check.identity !== next.identity || check.ctime !== next.ctime) changed();
  };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    stable(fstatSync(fd, { bigint: true }));
    if (digest(readFileSync(fd, "utf8")) !== saved.hash) changed();
    stable(fstatSync(fd, { bigint: true }));
    stable(lstatSync(path, { bigint: true }));
    return next;
  } finally {
    closeSync(fd);
  }
}
