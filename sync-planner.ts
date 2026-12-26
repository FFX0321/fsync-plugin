export interface LocalVersion {
  path: string;
  sha256: string;
}

export interface ServerVersion {
  path: string;
  revision: number;
  sha256: string | null;
  deleted: boolean;
}

export interface SyncBaseline {
  path: string;
  baseHash: string | null;
  serverRevision: number;
  serverDeleted: boolean;
}

export type SyncAction =
  | { kind: "baseline" }
  | { kind: "forget" }
  | { kind: "upload" }
  | { kind: "download" }
  | { kind: "delete-local" }
  | { kind: "delete-remote" }
  | { kind: "conflict"; reason: string }
  | { kind: "unchanged" };

export function planPath(
  local: LocalVersion | null,
  remote: ServerVersion | null,
  baseline: SyncBaseline | null,
): SyncAction {
  if (!baseline) {
    if (!local && remote?.deleted) return { kind: "baseline" };
    if (local && !remote) return { kind: "upload" };
    if (!local && remote && !remote.deleted) return { kind: "download" };
    if (local && remote && !remote.deleted && local.sha256 === remote.sha256) {
      return { kind: "baseline" };
    }
    if (local && remote?.deleted) {
      return { kind: "conflict", reason: "local-file-vs-server-deletion" };
    }
    return { kind: "conflict", reason: "initial-content-mismatch" };
  }

  if (!remote) {
    return local ? { kind: "upload" } : { kind: "forget" };
  }

  if (local && remote.deleted) {
    if (
      !baseline.serverDeleted &&
      remote.revision !== baseline.serverRevision &&
      local.sha256 === baseline.baseHash
    ) {
      return { kind: "delete-local" };
    }
    return { kind: "conflict", reason: "server-deleted-local-file" };
  }

  const localHash = local?.sha256 ?? null;
  const remoteHash = remote.deleted ? null : remote.sha256;
  if (!local && remote.deleted) return { kind: "baseline" };
  if (local && !remote.deleted && local.sha256 === remote.sha256) {
    return { kind: "baseline" };
  }

  const localChanged = localHash !== baseline.baseHash;
  const serverChanged =
    remote.revision !== baseline.serverRevision ||
    remote.deleted !== baseline.serverDeleted ||
    remoteHash !== baseline.baseHash;

  if (localChanged && serverChanged) {
    return { kind: "conflict", reason: "both-sides-changed" };
  }
  if (localChanged) {
    return local ? { kind: "upload" } : { kind: "delete-remote" };
  }
  if (serverChanged) {
    return { kind: "download" };
  }
  return { kind: "unchanged" };
}
