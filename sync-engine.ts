import type { ServerVersion } from "./sync-planner";

export type RemoteEntry = ServerVersion & { size: number };
export interface ChangePage {
  cursor: number;
  hasMore: boolean;
  changes: Array<RemoteEntry & { sequence: number }>;
}

export function validPath(path: string): boolean {
  return typeof path === "string" && !/[\\:\0]/.test(path) &&
    path.split("/").every(part => Boolean(part) && part !== "." && part !== "..");
}

// A partial, truncated or incompatible feed cannot authorize a delete.
// Stage every page first, including both sides of renames across page boundaries.
export async function collectChanges(
  after: number,
  read: (cursor: number) => Promise<ChangePage>,
  first?: ChangePage,
): Promise<{ cursor: number; entries: RemoteEntry[] } | null> {
  let cursor = after;
  const entries: RemoteEntry[] = [];
  for (let n = 0; n < 32; n++) {
    const page = n === 0 && first ? first : await read(cursor);
    if (!page || !Array.isArray(page.changes) || typeof page.hasMore !== "boolean" ||
        !Number.isSafeInteger(page.cursor) || (page.hasMore && !page.changes.length)) return null;
    for (const row of page.changes) {
      if (!row || !Number.isSafeInteger(row.sequence) || row.sequence !== cursor + 1 ||
          !validPath(row.path) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
          !Number.isSafeInteger(row.size) || row.size < 0 || typeof row.deleted !== "boolean" ||
          (row.deleted ? row.sha256 !== null : typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256))) {
        return null;
      }
      entries.push(row);
      cursor = row.sequence;
    }
    if (page.cursor !== cursor) return null;
    if (!page.hasMore) return { cursor, entries };
  }
  // Bound memory and avoid chasing an endlessly advancing feed.
  return null;
}

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run(task: () => Promise<void>): Promise<void> {
    const current = this.tail.then(task);
    this.tail = current.catch(() => undefined);
    return current;
  }
}

export const LARGE_FILE = 8 * 1024 * 1024;

// Only independent small transfers may overlap. Drain all in-flight work on
// failure before allowing another pass to inspect or persist the same paths.
export async function runTransfers(
  keys: string[],
  limit: number,
  canOverlap: (key: string) => boolean,
  apply: (key: string) => Promise<void>,
): Promise<void> {
  let next = 0;
  while (next < keys.length) {
    if (!canOverlap(keys[next])) {
      await apply(keys[next++]);
      continue;
    }
    let end = next + 1;
    while (end < keys.length && canOverlap(keys[end])) end++;
    let failed = false;
    let failure: unknown;
    const worker = async () => {
      while (!failed && next < end) {
        try {
          await apply(keys[next++]);
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, end - next) }, worker));
    if (failed) throw failure;
  }
}
