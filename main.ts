import {
  App, Modal, getLanguage,
  Notice,
  Plugin,
  Platform,
  PluginSettingTab,
  type SettingDefinitionItem,
  RequestUrlResponse,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
  requestUrl,
  requireApiVersion,
} from "obsidian";
import { LocalVersion, ServerVersion, SyncBaseline, planPath } from "./sync-planner";
import { ChangePage, collectChanges, LARGE_FILE, RemoteEntry, runTransfers, SerialQueue, validPath } from "./sync-engine";
import { PollController } from "./poll-controller";

import { parseSetupCode } from "./setup-code";

function tr(en: string, ko: string): string {
  return typeof getLanguage === "function" && getLanguage().startsWith("ko") ? ko : en;
}

interface SyncSettings {
  serverUrl: string;
  token: string;
  autoSync: boolean;
  folders?: string;
  seconds?: number;
}

interface StoredData {
  lastSync?: number;
  holdDeletes?: boolean;
  schemaVersion: 1;
  deviceId: string;
  settings: SyncSettings;
  files: Record<string, SyncBaseline>;
  serverCursor: number;
}

interface SyncIndex {
  cursor: number;
  checkedAt: number;
  locals: Map<string, LocalFileState>;
  remotes: Map<string, RemoteEntry>;
}

const FULL_CHECK_MS = 30 * 60 * 1000;

interface ManifestResponse {
  cursor: number;
  files: Array<ServerVersion & { size: number; updatedAt: string }>;
}

interface EntryResponse extends ServerVersion {
  size: number;
  updatedAt: string;
  created?: boolean;
}

interface RenameResponse {
  source: EntryResponse;
  destination: EntryResponse;
}

interface LocalFileState {
  file: TFile;
  version: LocalVersion;
  size: number;
  mtime: number;
}

type Decision = "upload" | "download" | "delete-local" | "delete-remote";

interface ConflictInfo {
  remote?: ServerVersion & {size:number};
  signature?: string;
  deletion?: Decision;
  path: string;
  reason: string;
  localHash: string | null;
  serverHash: string | null;
}

const DEFAULT_SETTINGS: SyncSettings = {
  serverUrl: "",
  token: "",
  autoSync: false,
};
const DATA_SCHEMA_VERSION = 1;
const REMOTE_POLL_INTERVAL_MS = 5000;
const LOCAL_SYNC_DEBOUNCE_MS = 2000;
const FRESH_CREATE_SETTLE_MS = 3000;

class SyncApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class ChangedDuringSyncError extends Error {}
class SyncPassStaleError extends Error {}
class SyncCancelledError extends Error {}

function pathKey(filePath: string): string {
  return filePath.normalize("NFC").toLowerCase();
}

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function createId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default class FSyncPlugin extends Plugin {
  private syncSettings: SyncSettings = { ...DEFAULT_SETTINGS };
  private state: StoredData = {
    schemaVersion: DATA_SCHEMA_VERSION,
    deviceId: createId(),
    settings: { ...DEFAULT_SETTINGS },
    files: {},
    serverCursor: 0,
  };
  private approvedDeletes?: Set<string>;
  private decision?: { signature: string; kind: Decision };
  private ready = false;
  private hasCompletedSync = false;
  private unloaded = false;
  private syncing = false;
  private syncAgain = false;
  private lifecycleGeneration = 0;
  private index?: SyncIndex;
  private dirty = new Set<string>();
  private readonly moves = new Map<string, string>();
  private fullRequested = false;
  private readonly installs = new SerialQueue();
  private readonly saves = new SerialQueue();
  private debounceTimer: number | undefined;
  private remotePoller: PollController | undefined;
  private readonly freshCreations = new Map<string, { file: TFile; createdAt: number }>();
  private readonly pendingSyncCreatePaths = new Set<string>();
  private readonly syncCreatedFiles = new WeakSet<TFile>();
  private readonly contentChangeVersions = new WeakMap<TFile, number>();
  private statusItem: HTMLElement | undefined;
  private lastConflicts: ConflictInfo[] = [];
  private lastConflictSignature = "";
  private lastErrorSignature = "";
  private lastSyncError = "";

  async onload(): Promise<void> {
    await this.loadStoredData();
    this.refreshFolders();
    this.remotePoller = new PollController(
      () => this.pollRemoteChanges(),
      this.interval(),
      (callback, delay) => window.setInterval(callback, delay),
      (handle) => window.clearInterval(handle),
    );
    this.addCommand({ id: "recover", name: tr("Recover a backup as a copy", "백업을 사본으로 복원"), callback: () => this.recover() });
    this.addSettingTab(new SyncSettingTab(this.app, this));
    this.statusItem = this.addStatusBarItem();
    this.registerDomEvent(this.statusItem, "click", () => this.showConflicts());
    this.statusItem.addClass("fsync-status");
    this.setStatus(this.isConfigured() ? tr("Ready", "준비됨") : tr("Setup required", "설정 필요"));

    this.addCommand({
      id: "sync-now",
      name: tr("Sync now", "지금 동기화"),
      callback: () => this.runSync(true),
    });
    this.addCommand({
      id: "show-conflicts",
      name: tr("Review conflicts and deletions", "충돌 및 삭제 검토"),
      callback: () => this.showConflicts(),
    });
    this.addCommand({
      id: "show-last-error",
      name: tr("Show last sync error", "마지막 동기화 오류 보기"),
      callback: () => {
        new Notice(this.lastSyncError || tr("No recent sync error.", "최근 오류가 없습니다."), 10_000);
      },
    });

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) this.onVaultCreate(file);
        this.onVaultChange(file.path);
      }),
    );
    this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultModify(file)));
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.clearFreshCreation(file);
        else this.fullRequested = true;
        this.onVaultChange(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.trackMove(oldPath, file.path, file instanceof TFolder);
        if (file instanceof TFile) this.onVaultRename(file, oldPath);
        else this.fullRequested = true;
        this.onVaultChange(file.path);
        this.onVaultChange(oldPath);
      }),
    );

    const vaultDocument = this.app.workspace.containerEl.ownerDocument;
    this.registerDomEvent(vaultDocument, "visibilitychange", () => {
      if (vaultDocument.visibilityState === "visible") {
        this.startRemotePolling();
        this.scheduleSync(0);
      } else {
        this.cancelAutoWork();
      }
    });
    this.registerDomEvent(window, "online", () => {
      this.startRemotePolling();
      this.scheduleSync(0);
    });
    this.register(() => {
      this.unloaded = true;
      this.ready = false;
      this.cancelAutoWork();
    });

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.ready = true;
      if (this.syncSettings.autoSync && this.isConfigured()) {
        this.startRemotePolling();
        this.scheduleSync(0);
      }
    });
  }

  private async loadStoredData(): Promise<void> {
    const saved = (await this.loadData()) as Partial<StoredData> | null;
    if (saved && saved.schemaVersion === DATA_SCHEMA_VERSION && saved.files && saved.deviceId) {
      this.state = {
        schemaVersion: DATA_SCHEMA_VERSION,
        lastSync: saved.lastSync,
        holdDeletes: saved.holdDeletes,
        deviceId: saved.deviceId,
        settings: { ...DEFAULT_SETTINGS, ...(saved.settings ?? {}) },
        files: saved.files,
        serverCursor: Number.isSafeInteger(saved.serverCursor) && (saved.serverCursor ?? 0) >= 0
          ? saved.serverCursor!
          : 0,
      };
      const id = "fsync-" + saved.deviceId;
      const legacy = this.state.settings.token;
      this.syncSettings = { ...this.state.settings, token: legacy || this.app.secretStorage.getSecret(id) || "" };
      if (legacy) await this.storeSettings();
      return;
    }
    if (saved) {
      new Notice(tr("FSync could not read the previous sync state. A fresh comparison will preserve differing files.", "기존 동기화 기록을 읽을 수 없습니다. 서로 다른 파일을 보존하고 다시 비교합니다."));
      console.error(tr("Unsupported or invalid FSync plugin data; starting in safe initial-sync mode.", "FSync 설정 데이터를 읽을 수 없어 처음부터 비교합니다."));
    }
    this.syncSettings = { ...DEFAULT_SETTINGS };
    this.state.settings = { ...this.syncSettings };
    this.state.serverCursor = 0;
  }

  private isConfigured(): boolean {
    return this.syncSettings.serverUrl.trim().length > 0 && this.syncSettings.token.trim().length >= 32;
  }

  private exclusions: string[] = [];

  private interval(): number {
    const value = this.syncSettings.seconds;
    return value && [2,5,15,30,60].includes(value) ? value * 1000 : REMOTE_POLL_INTERVAL_MS;
  }

  private refreshFolders(): void {
    this.exclusions = (this.syncSettings.folders ?? "").split("\n")
      .map(p => pathKey(p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))).filter(Boolean);
  }

  private isExcluded(filePath: string): boolean {
    const key = pathKey(filePath);
    if (this.exclusions.some(folder => key === folder || key.startsWith(folder + "/"))) return true;
    const configDir = this.app.vault.configDir.toLowerCase();
    return (
      filePath.split("/").some((part) => {
        const normalizedPart = part.toLowerCase();
        return normalizedPart === configDir || normalizedPart === ".trash";
      }) ||
      filePath.split("/").some((part) => part.startsWith(".obsidian-sync-tmp-"))
    );
  }

  private onVaultChange(filePath: string): void {
    if (this.isExcluded(filePath)) return;
    if (this.ready) this.dirty.add(filePath);
    if (!this.ready || !this.syncSettings.autoSync || !this.isConfigured()) return;
    this.scheduleSync(LOCAL_SYNC_DEBOUNCE_MS);
  }

  private onVaultModify(file: TAbstractFile): void {
    if (file instanceof TFile) {
      this.contentChangeVersions.set(file, (this.contentChangeVersions.get(file) ?? 0) + 1);
    }
    this.onVaultChange(file.path);
  }

  private onVaultCreate(file: TFile): void {
    if (
      !this.ready ||
      !this.hasCompletedSync ||
      this.isExcluded(file.path) ||
      this.pendingSyncCreatePaths.has(pathKey(file.path)) ||
      this.syncCreatedFiles.has(file)
    ) {
      return;
    }
    this.freshCreations.set(pathKey(file.path), { file, createdAt: performance.now() });
  }

  private trackMove(from: string, to: string, folder: boolean): void {
    if (!this.ready || this.isExcluded(from) || this.isExcluded(to)) return;
    const old = pathKey(from);
    const next = pathKey(to);
    if (old === next) return;
    const matches = (key: string) => folder ? key.startsWith(old + "/") : key === old;
    // Collapse repeated moves before the debounce timer fires. Obsidian can
    // report both a folder event and individual descendant renames.
    for (const [key, baseline] of Object.entries(this.state.files)) {
      if (baseline.serverDeleted) continue;
      const current = this.moves.get(key) ?? key;
      if (!matches(current)) continue;
      const target = next + current.slice(old.length);
      if (target === key) this.moves.delete(key);
      else this.moves.set(key, target);
    }
    this.fullRequested = true;
  }

  private async applyMoves(
    index: SyncIndex, keys: Set<string>, generation: number,
  ): Promise<void> {
    for (const [from, to] of [...this.moves]) {
      this.assertCurrentGeneration(generation);
      const local = index.locals.get(to);
      const source = index.remotes.get(from);
      const target = index.remotes.get(to);
      const base = this.state.files[from];
      if (!local || index.locals.has(from) || !base || base.serverDeleted || !source || source.deleted) {
        this.moves.delete(from);
        continue;
      }
      keys.add(to);
      const previous = this.state.files[to];
      if (source.revision !== base.serverRevision || source.sha256 !== base.baseHash) {
        keys.add(from);
        continue;
      }
      if (target && (!target.deleted || !previous?.serverDeleted || previous.serverRevision !== target.revision)) {
        // Never remove the source as a side effect of a destination conflict.
        keys.delete(from);
        if (target && !target.deleted && target.sha256 === local.version.sha256) {
          this.moves.delete(from);
          keys.add(from);
        }
        continue;
      }
      await this.readLocalSnapshot(local, generation);
      if (await this.localPathExists(source.path) || this.moves.get(from) !== to) throw new SyncPassStaleError();
      this.assertCurrentGeneration(generation);
      const result = await this.requestJson<RenameResponse>("POST", "/v1/rename", {
        from: source.path, to: local.version.path.normalize("NFC"),
        fromBaseRevision: source.revision, toBaseRevision: target?.revision ?? 0,
      });
      this.assertCurrentGeneration(generation);
      if (!result.source.deleted || result.destination.deleted ||
          pathKey(result.source.path) !== from || pathKey(result.destination.path) !== to ||
          result.destination.sha256 !== source.sha256) throw new SyncPassStaleError();
      index.remotes.set(from, result.source);
      index.remotes.set(to, result.destination);
      // Record the moved bytes, not a possible newer edit on this device.
      this.state.files[from] = { path: source.path, baseHash: null,
        serverRevision: result.source.revision, serverDeleted: true };
      const pending = this.moves.get(from);
      this.moves.delete(from);
      if (pending && pending !== to) this.moves.set(to, pending);
      await this.saveBaseline(to, local.version.path, source.sha256, result.destination);
      keys.add(from);
      keys.add(to);
    }
  }

  private onVaultRename(file: TFile, oldPath: string): void {
    const oldKey = pathKey(oldPath);
    const creation = this.freshCreations.get(oldKey);
    if (creation?.file !== file) return;
    this.freshCreations.delete(oldKey);
    if (!this.isExcluded(file.path)) {
      this.freshCreations.set(pathKey(file.path), { file, createdAt: performance.now() });
    }
  }

  private clearFreshCreation(file: TFile): void {
    const currentKey = pathKey(file.path);
    if (this.freshCreations.get(currentKey)?.file === file) {
      this.freshCreations.delete(currentKey);
      return;
    }
    for (const [key, creation] of this.freshCreations) {
      if (creation.file === file) this.freshCreations.delete(key);
    }
  }

  private isFreshCreation(key: string, local: LocalFileState): boolean {
    return this.freshCreations.get(key)?.file === local.file;
  }

  private scheduleSync(delay = LOCAL_SYNC_DEBOUNCE_MS): void {
    if (!this.ready || !this.syncSettings.autoSync || !this.isConfigured()) return;
    if (this.debounceTimer !== undefined) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runSync(false);
    }, delay);
  }

  private startRemotePolling(): void {
    if (
      this.unloaded ||
      !this.ready ||
      this.app.workspace.containerEl.ownerDocument.visibilityState !== "visible" ||
      !this.syncSettings.autoSync ||
      !this.isConfigured()
    ) {
      return;
    }
    this.remotePoller?.start();
  }

  private cancelAutoWork(resetCursor = false): void {
    this.decision = undefined;
    this.lastConflicts = [];
    this.lifecycleGeneration++;
    this.index = undefined;
    this.dirty.clear();
    this.syncAgain = false;
    if (this.debounceTimer !== undefined) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.remotePoller?.stop();
    if (resetCursor) {
      this.state.serverCursor = 0;
      this.state.files = {};
    }
  }

  private isCurrentGeneration(generation: number): boolean {
    return !this.unloaded && generation === this.lifecycleGeneration;
  }

  private assertCurrentGeneration(generation: number): void {
    if (!this.isCurrentGeneration(generation)) throw new SyncCancelledError();
  }

  private async pollRemoteChanges(): Promise<void> {
    if (
      this.unloaded ||
      !this.ready ||
      !this.syncSettings.autoSync ||
      !this.isConfigured() ||
      this.syncing
    ) {
      return;
    }
    const generation = this.lifecycleGeneration;
    try {
      const index = this.index;
      if (!index || this.needsFullCheck(index)) {
        await this.runSync(false, undefined, generation);
        return;
      }
      const cursor = index.cursor;
      const page = await this.changesAfter(cursor);
      this.assertCurrentGeneration(generation);
      // A local pass can finish while this poll is in flight.
      if (this.index !== index || index.cursor !== cursor) return;
      if (Array.isArray(page?.changes) && page.changes.length === 0 &&
          page.cursor === cursor && page.hasMore === false) return;
      await this.runSync(false, page, generation);
    } catch (error) {
      if (error instanceof SyncCancelledError || !this.isCurrentGeneration(generation)) return;
      this.reportSyncError(error);
    }
  }

  private async runSync(
    userInitiated: boolean,
    page?: ChangePage,
    generation = this.lifecycleGeneration,
  ): Promise<void> {
    if (!this.isConfigured()) {
      this.setStatus(tr("Setup required", "설정 필요"));
      if (userInitiated) new Notice(tr("Enter an HTTPS URL and API token in settings.", "설정에서 HTTPS 주소와 API 토큰을 입력하세요."));
      return;
    }
    if (!this.isCurrentGeneration(generation)) return;
    if (userInitiated) this.fullRequested = true;
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    this.syncing = true;
    this.setStatus(tr("Syncing…", "동기화 중…"));
    try {
      do {
        this.syncAgain = false;
        this.assertCurrentGeneration(generation);
        await this.performSync(generation, !userInitiated, page);
        page = undefined;
        this.assertCurrentGeneration(generation);
      } while (this.syncAgain && this.isCurrentGeneration(generation));
      this.hasCompletedSync = true;
      this.state.lastSync = Date.now();
      await this.persist();
      this.assertCurrentGeneration(generation);
      if (this.lastConflicts.length > 0) {
        this.setStatus(tr("Review", "검토") + " " + this.lastConflicts.length);
        this.notifyNewConflicts();
      } else {
        this.setStatus(tr("Synced", "동기화 완료"));
        this.lastConflictSignature = "";
        this.lastErrorSignature = "";
        this.lastSyncError = "";
        if (userInitiated) new Notice(tr("Sync complete.", "동기화가 완료되었습니다."));
      }
    } catch (error) {
      if (error instanceof SyncCancelledError || !this.isCurrentGeneration(generation)) return;
      this.index = undefined;
      if (error instanceof SyncPassStaleError && this.syncSettings.autoSync) {
        this.setStatus(tr("Changes detected. Checking again…", "변경 감지 · 다시 확인 중…"));
        this.scheduleSync();
        return;
      }
      this.reportSyncError(error);
    } finally {
      this.syncing = false;
      if (
        this.syncAgain &&
        this.ready &&
        this.syncSettings.autoSync &&
        this.isConfigured() &&
        !this.unloaded
      ) {
        this.syncAgain = false;
        this.scheduleSync(0);
      }
    }
  }

  private reportSyncError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.setStatus(tr("Sync error", "동기화 오류"));
    this.lastSyncError = message;
    console.error(tr("FSync failed:", "FSync 오류"), error);
    if (message !== this.lastErrorSignature) new Notice(tr("Sync failed", "동기화 실패") + " · " + message);
    this.lastErrorSignature = message;
  }

  private needsFullCheck(index: SyncIndex): boolean {
    return this.fullRequested || performance.now() - index.checkedAt >= FULL_CHECK_MS;
  }

  private changesAfter(cursor: number): Promise<ChangePage> {
    return this.requestJson<ChangePage>("GET", `/v1/changes?after=${cursor}`);
  }

  private async performSync(generation: number, incremental = false, page?: ChangePage): Promise<void> {
    if (!this.isConfigured()) {
      this.setStatus(tr("Setup required", "설정 필요"));
      return;
    }
    if (!this.ready) throw new Error(tr("Wait for the vault to finish loading and try again.", "볼트가 열린 뒤 다시 시도하세요."));
    const previous = this.index;
    // The working maps belong only to this pass. Never reuse partial results.
    this.index = undefined;
    const dirty = this.dirty;
    this.dirty = new Set();
    const full = !incremental || !previous || this.needsFullCheck(previous);
    this.fullRequested = false;
    let delta = !full && previous ? await collectChanges(previous.cursor, async cursor => {
      this.assertCurrentGeneration(generation);
      return this.changesAfter(cursor);
    }, page) : null;
    this.assertCurrentGeneration(generation);

    let index: SyncIndex;
    let keys: Set<string>;
    if (delta && previous) {
      for (const entry of delta.entries) {
        if (this.isExcluded(entry.path) || entry.path.split("/").some(part => part.startsWith("."))) continue;
        const key = pathKey(entry.path);
        const prior = previous.remotes.get(key);
        // A restored server may have reused a sequence number for a different history.
        if (prior && entry.revision !== prior.revision + 1) {
          delta = null;
          break;
        }
        previous.remotes.set(key, entry);
        dirty.add(entry.path);
      }
    }
    if (delta && previous) {
      index = previous;
      const affected = dirty;
      // Retry pending reviews and creations even when no second event arrives.
      for (const item of this.lastConflicts) affected.add(item.path);
      for (const item of this.freshCreations.values()) affected.add(item.file.path);
      // Check cached metadata without opening unchanged files. An explicit
      // modify event still forces hashing even on coarse timestamp filesystems.
      for (const { file, version, mtime, size } of index.locals.values()) {
        if (file.path !== version.path || file.stat?.mtime !== mtime || file.stat?.size !== size) {
          affected.add(version.path);
          affected.add(file.path);
        }
      }
      keys = await this.refreshLocalPaths(index, affected, generation);
      index.cursor = delta.cursor;
    } else {
      const manifest = await this.requestJson<ManifestResponse>("GET", "/v1/manifest");
      this.assertCurrentGeneration(generation);
      if (!manifest || !Array.isArray(manifest.files) ||
          !Number.isSafeInteger(manifest.cursor) || manifest.cursor < 0) {
        throw new Error(tr("Invalid server manifest.", "서버 파일 목록이 올바르지 않습니다."));
      }
      const remotes = new Map<string, RemoteEntry>();
      for (const entry of manifest.files) {
        if (!validPath(entry.path)) throw new Error(tr("Invalid manifest path", "파일 목록 경로 오류"));
        if (this.isExcluded(entry.path) || entry.path.split("/").some(part => part.startsWith("."))) continue;
        const key = pathKey(entry.path);
        if (remotes.has(key)) throw new Error(tr(`Server paths differ only in case: ${entry.path}`, `서버 경로 대소문자 충돌: ${entry.path}`));
        remotes.set(key, entry);
      }
      const locals = await this.scanLocalFiles(generation);
      index = { cursor: manifest.cursor, checkedAt: performance.now(), locals, remotes };
      keys = new Set([
        ...Object.keys(this.state.files).filter(key => !this.isExcluded(key)),
        ...locals.keys(),
        ...remotes.keys(),
      ]);
    }
    await this.applyMoves(index, keys, generation);
    const { locals, remotes } = index;
    const conflicts: ConflictInfo[] = [];
    const approved = this.approvedDeletes;
    this.approvedDeletes = undefined;
    const decision = this.decision;
    this.decision = undefined;
    let deletes = 0;
    const transfers = new Set<string>();
    const work: string[] = [];
    for (const key of keys) {
      const remote = remotes.get(key) ?? null;
      const local = locals.get(key);
      const baseline = Object.prototype.hasOwnProperty.call(this.state.files, key) ? this.state.files[key] : null;
      const action = planPath(local?.version ?? null, remote, baseline);
      if (action.kind === "unchanged") {
        if (local) this.clearFreshCreation(local.file);
        continue;
      }
      work.push(key);
      if (action.kind === "delete-local" || action.kind === "delete-remote") deletes++;
      if ((action.kind === "upload" || action.kind === "download") &&
          (local?.size ?? 0) < LARGE_FILE && (remote?.size ?? 0) < LARGE_FILE) {
        transfers.add(key);
      }
    }

    if (deletes >= 5 && !this.state.holdDeletes) {
      this.state.holdDeletes = true;
      await this.persist();
    } else if (!deletes && this.state.holdDeletes) {
      this.state.holdDeletes = false;
      await this.persist();
    }
    await runTransfers(work.sort(), Platform?.isMobile ? 2 : 4, key => transfers.has(key), async key => {
      this.assertCurrentGeneration(generation);
      const local = locals.get(key) ?? null;
      let remote = remotes.get(key) ?? null;
      const baseline = Object.prototype.hasOwnProperty.call(this.state.files, key) ? this.state.files[key] : null;
      let action = planPath(local?.version ?? null, remote, baseline);
      const displayPath = local?.version.path ?? remote?.path ?? baseline?.path ?? key;

      if (
        action.kind === "conflict" &&
        local &&
        remote?.deleted &&
        baseline?.serverDeleted === true &&
        baseline.serverRevision === remote.revision &&
        this.isFreshCreation(key, local) &&
        !this.lastConflicts.some((conflict) => pathKey(conflict.path) === key)
      ) {
        const creation = this.freshCreations.get(key)!;
        const remaining = FRESH_CREATE_SETTLE_MS - (performance.now() - creation.createdAt);
        if (remaining > 0) {
          this.scheduleSync(remaining);
          return;
        }
        action = { kind: "upload" };
      }

      // Apply one choice only to the exact versions displayed in the dialog.
      const signature = JSON.stringify([generation, displayPath, action.kind, local?.version.sha256,
        remote?.path, remote?.revision, remote?.sha256, remote?.deleted]);
      const choice = decision?.signature === signature ? decision.kind : undefined;
      if (action.kind === "conflict") {
        if (choice === "upload" && local && remote) {
          action = { kind: "upload" };
        }
        if (choice === "download" && remote && !remote.deleted) action = { kind: "download" };
      }
      if ((this.state.holdDeletes || approved) && (action.kind === "delete-local" || action.kind === "delete-remote") && choice !== action.kind && !approved?.has(signature)) {
        conflicts.push({ path: displayPath, signature, remote: remote ?? undefined, deletion: action.kind, reason: action.kind,
          localHash: local?.version.sha256 ?? null, serverHash: remote?.sha256 ?? null });
        return;
      }
      if (action.kind === "conflict") {
        if (local && this.isFreshCreation(key, local)) {
          this.clearFreshCreation(local.file);
        }
        conflicts.push({
          path: displayPath,
          reason: action.reason, remote: remote ?? undefined,
          signature,
          localHash: local?.version.sha256 ?? null,
          serverHash: remote?.deleted ? null : remote?.sha256 ?? null,
        });
        return;
      }

      if (action.kind === "forget") {
        if (await this.app.vault.adapter.exists(displayPath)) {
          this.dirty.add(displayPath);
          this.scheduleSync(0);
          return;
        }
        this.assertCurrentGeneration(generation);
        delete this.state.files[key];
        await this.persist();
        return;
      }

      if (action.kind === "baseline") {
        if (!remote) throw new Error(tr(`Missing server entry for baseline: ${displayPath}`, `기준 서버 항목 누락: ${displayPath}`));
        if (
          local &&
          remote &&
          !remote.deleted &&
          local.version.sha256 === remote.sha256 &&
          local.version.path.normalize("NFC") !== remote.path.normalize("NFC")
        ) {
          try {
            this.assertCurrentGeneration(generation);
            const renamed = await this.requestJson<RenameResponse>("POST", "/v1/rename", {
              from: remote.path,
              to: local.version.path,
              fromBaseRevision: remote.revision,
              toBaseRevision: 0,
            });
            this.assertCurrentGeneration(generation);
            remote = renamed.destination;
          } catch (error) {
            if (error instanceof SyncApiError && error.status === 409) {
              await this.readLocalSnapshot(local, generation);
              conflicts.push({
                path: displayPath,
                reason: "server-changed-during-case-rename",
                localHash: local.version.sha256,
                serverHash: remote.sha256,
              });
              return;
            }
            throw error;
          }
        }
        await this.saveBaseline(key, local?.version.path ?? remote?.path ?? displayPath, local?.version.sha256 ?? null, remote);
        if (local) this.clearFreshCreation(local.file);
        return;
      }

      if (action.kind === "upload") {
        if (!local) throw new Error(tr(`Local file missing before upload: ${displayPath}`, `업로드할 파일 누락: ${displayPath}`));
        const currentBytes = await this.readLocalSnapshot(local, generation);
        const currentHash = local.version.sha256;
        this.assertCurrentGeneration(generation);
        try {
          const saved = await this.requestJson<EntryResponse>(
            "PUT",
            `/v1/files?path=${encodeURIComponent((remote?.path ?? local.version.path).normalize("NFC"))}`,
            currentBytes,
            { "content-type": "application/octet-stream", "x-base-revision": String(remote?.revision ?? 0) },
          );
          this.assertCurrentGeneration(generation);
          await this.saveBaseline(key, local.version.path, currentHash, saved);
          this.clearFreshCreation(local.file);
        } catch (error) {
          if (error instanceof SyncApiError && error.status === 409) {
            await this.readLocalSnapshot(local, generation);
            this.clearFreshCreation(local.file);
            conflicts.push({
              path: local.version.path,
              reason: "server-changed-during-upload",
              localHash: currentHash,
              serverHash: remote?.deleted ? null : remote?.sha256 ?? null,
            });
            return;
          }
          throw error;
        }
        return;
      }

      if (action.kind === "delete-local") {
        if (!local || !remote?.deleted) {
          throw new Error(tr(`Missing local file or server deletion record: ${displayPath}`, `삭제할 파일 또는 삭제 기록 누락: ${displayPath}`));
        }
        try {
          const original = await this.backupLocalFile(local, displayPath, generation);
          this.assertCurrentGeneration(generation);
          await this.assertLocalUnchanged(local, displayPath);
          const contentVersion = this.contentChangeVersions.get(local.file) ?? 0;
          let movedToTrash: boolean;
          try {
            movedToTrash = await this.app.fileManager.trashFile(local.file);
          } catch (error) {
            const modifiedDuringMove =
              (this.contentChangeVersions.get(local.file) ?? 0) !== contentVersion;
            const originalPresent = await this.localPathExists(displayPath);
            if (!originalPresent && !modifiedDuringMove) {
              await this.restoreLocalFile(displayPath, original, generation);
            }
            console.error(tr("FSync could not move a deleted file to trash:", "삭제된 파일을 휴지통으로 옮기지 못했습니다."), error);
            conflicts.push({
              path: displayPath,
              reason: modifiedDuringMove
                ? "local-file-changed-during-delete"
                : "local-trash-failed",
              localHash: local.version.sha256,
              serverHash: null,
            });
            return;
          }
          const originalPresent = await this.localPathExists(displayPath);
          const modifiedDuringMove =
            (this.contentChangeVersions.get(local.file) ?? 0) !== contentVersion;
          if (modifiedDuringMove) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-delete",
              localHash: local.version.sha256,
              serverHash: null,
            });
            return;
          }
          if (!movedToTrash || originalPresent) {
            if (!originalPresent) {
              await this.restoreLocalFile(displayPath, original, generation);
            }
            console.warn(`FSync could not move ${displayPath} to trash.`);
            conflicts.push({
              path: displayPath,
              reason: "local-trash-failed",
              localHash: local.version.sha256,
              serverHash: null,
            });
            return;
          }
          this.assertCurrentGeneration(generation);
          this.dirty.add(displayPath);
          await this.saveBaseline(key, remote.path, null, remote);
          this.clearFreshCreation(local.file);
        } catch (error) {
          if (error instanceof ChangedDuringSyncError) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-delete",
              localHash: local.version.sha256,
              serverHash: null,
            });
            return;
          }
          throw error;
        }
        return;
      }

      if (action.kind === "delete-remote") {
        if (
          this.app.vault.getAbstractFileByPath(displayPath) ||
          await this.app.vault.adapter.exists(displayPath)
        ) {
          conflicts.push({
            path: displayPath,
            reason: "local-file-recreated-during-sync",
            localHash: null,
            serverHash: remote?.sha256 ?? null,
          });
          return;
        }
        if (!remote || remote.deleted) {
          conflicts.push({
            path: displayPath,
            reason: "server-state-changed-during-delete",
            localHash: null,
            serverHash: remote?.sha256 ?? null,
          });
          return;
        }
        try {
          this.assertCurrentGeneration(generation);
          const deleted = await this.requestJson<EntryResponse>(
            "DELETE",
            `/v1/files?path=${encodeURIComponent(remote.path)}`,
            undefined,
            { "x-base-revision": String(remote.revision) },
          );
          this.assertCurrentGeneration(generation);
          await this.saveBaseline(key, remote.path, null, deleted);
        } catch (error) {
          if (error instanceof SyncApiError && error.status === 409) {
            if (
              this.app.vault.getAbstractFileByPath(displayPath) ||
              await this.app.vault.adapter.exists(displayPath)
            ) {
              throw new SyncPassStaleError();
            }
            conflicts.push({
              path: displayPath,
              reason: "server-changed-during-delete",
              localHash: null,
              serverHash: remote.sha256,
            });
            return;
          }
          throw error;
        }
        return;
      }

      if (action.kind === "download") {
        if (!remote || remote.deleted || !remote.sha256) {
          conflicts.push({
            path: displayPath,
            reason: "server-content-unavailable",
            localHash: local?.version.sha256 ?? null,
            serverHash: null,
          });
          return;
        }
        try {
          const downloaded = await this.downloadVersion(remote);
          this.assertCurrentGeneration(generation);
          const entry = remote;
          const installPath = local?.version.path ?? entry.path;
          await this.installs.run(async () => {
            this.assertCurrentGeneration(generation);
            await this.assertLocalUnchanged(local, displayPath);
            this.assertCurrentGeneration(generation);
            await this.installLocalFile(installPath, downloaded, local, generation);
            this.assertCurrentGeneration(generation);
            this.dirty.add(installPath);
          });
          await this.saveBaseline(key, installPath, entry.sha256, entry);
        } catch (error) {
          if (error instanceof ChangedDuringSyncError) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-download",
              localHash: local?.version.sha256 ?? null,
              serverHash: remote.sha256,
            });
            return;
          }
          throw error;
        }
        return;
      }

    });

    this.assertCurrentGeneration(generation);
    this.lastConflicts = conflicts.sort((a, b) => a.path.localeCompare(b.path));
    this.index = index;
    this.state.serverCursor = index.cursor;
  }

  private async refreshLocalPaths(
    index: SyncIndex, affected: Set<string>, generation: number,
  ): Promise<Set<string>> {
    const keys = new Set<string>();
    const candidates = new Set<TFile>();
    for (const path of affected) {
      if (this.isExcluded(path)) continue;
      const key = pathKey(path);
      keys.add(key);
      const previous = index.locals.get(key);
      // On case-sensitive filesystems both spellings might exist.
      if (previous) {
        index.locals.delete(key);
        affected.add(previous.version.path);
      }
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) candidates.add(file);
    }
    await this.scanLocalFiles(generation, candidates, index.locals);
    return keys;
  }

  private async scanLocalFiles(
    generation: number,
    files: Iterable<TFile> = this.app.vault.getFiles(),
    result = new Map<string, LocalFileState>(),
  ): Promise<Map<string, LocalFileState>> {
    for (const file of files) {
      this.assertCurrentGeneration(generation);
      if (this.isExcluded(file.path)) continue;
      const filePath = file.path;
      const key = pathKey(filePath);
      if (result.has(key)) {
        throw new Error(tr(`Local paths differ only in case: ${filePath}`, `기기 경로 대소문자 충돌: ${filePath}`));
      }
      const size = file.stat?.size;
      const mtime = file.stat?.mtime;
      const observed = this.contentChangeVersions.get(file);
      const bytes = await this.app.vault.readBinary(file);
      this.assertCurrentGeneration(generation);
      if (
        file.path !== filePath ||
        this.app.vault.getAbstractFileByPath(filePath) !== file
      ) {
        throw new SyncPassStaleError();
      }
      const hash = await sha256(bytes);
      this.assertCurrentGeneration(generation);
      if (
        file.path !== filePath ||
        this.app.vault.getAbstractFileByPath(filePath) !== file
      ) {
        throw new SyncPassStaleError();
      }
      if (observed !== this.contentChangeVersions.get(file) || size !== file.stat?.size || mtime !== file.stat?.mtime) {
        throw new SyncPassStaleError();
      }
      result.set(key, {
        file, size, mtime,
        version: { path: filePath, sha256: hash },
      });
    }
    return result;
  }

  private async readLocalSnapshot(
    local: LocalFileState,
    generation: number,
  ): Promise<ArrayBuffer> {
    const expectedPath = local.version.path;
    const current = this.app.vault.getAbstractFileByPath(expectedPath);
    if (local.file.path !== expectedPath || current !== local.file) {
      throw new SyncPassStaleError();
    }
    const bytes = await this.app.vault.readBinary(local.file);
    this.assertCurrentGeneration(generation);
    const hash = await sha256(bytes);
    this.assertCurrentGeneration(generation);
    if (
      local.file.path !== expectedPath ||
      this.app.vault.getAbstractFileByPath(expectedPath) !== local.file ||
      hash !== local.version.sha256
    ) {
      throw new SyncPassStaleError();
    }
    return bytes;
  }

  private async saveBaseline(
    key: string,
    filePath: string,
    baseHash: string | null,
    remote: ServerVersion,
  ): Promise<void> {
    const previous = this.state.files[key];
    if (previous?.path === filePath && previous.baseHash === baseHash &&
        previous.serverRevision === remote.revision && previous.serverDeleted === remote.deleted) return;
    this.state.files[key] = {
      path: filePath,
      baseHash,
      serverRevision: remote.revision,
      serverDeleted: remote.deleted,
    };
    await this.persist();
  }

  private async persist(): Promise<void> {
    this.state.settings = { ...this.syncSettings, token: "" };
    await this.saves.run(() => this.saveData(this.state));
  }

  private async request(
    method: string,
    endpoint: string,
    body?: string | ArrayBuffer,
    headers: Record<string, string> = {},
    connection: SyncSettings = this.syncSettings,
  ): Promise<RequestUrlResponse> {
    const root = connection.serverUrl.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(root);
    } catch {
      throw new Error(tr("Enter a valid server URL.", "올바른 서버 주소를 입력하세요."));
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(tr("Invalid server URL", "서버 주소 오류"));
    const localHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !localHttp) {
      throw new Error(tr("Use HTTPS. HTTP is only supported on localhost.", "HTTPS 주소를 입력하세요. HTTP는 localhost에서만 허용됩니다."));
    }
    if (connection.token.trim().length < 32) {
      throw new Error(tr("Enter an API token with at least 32 characters.", "32자 이상인 API 토큰을 입력하세요."));
    }

    const response = await requestUrl({
      url: `${root}${endpoint}`,
      method,
      headers: {
        authorization: `Bearer ${connection.token.trim()}`,
        ...headers,
      },
      body,
      throw: false,
    });
    if (response.status === 401) throw new SyncApiError(401, tr("Token rejected. Copy a fresh setup code from your server.", "토큰이 거절됐습니다. 서버에서 연결 코드를 다시 복사하세요."));
    if (response.status < 200 || response.status >= 300) {
      let message = tr(`Server request failed (${response.status})`, `서버 요청 실패 (${response.status})`);
      try {
        const payload = response.json as { message?: string; error?: string };
        if (payload?.message) message = `${payload.error ?? "ERROR"}: ${payload.message}`;
      } catch {
        // The server may return a non-JSON error body.
      }
      throw new SyncApiError(response.status, message);
    }
    return response;
  }

  private async requestJson<T>(
    method: string,
    endpoint: string,
    body?: string | ArrayBuffer | Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const isJsonObject = body !== undefined && typeof body === "object" && !(body instanceof ArrayBuffer);
    const requestBody = isJsonObject ? JSON.stringify(body) : body;
    const requestHeaders = { ...headers };
    if (isJsonObject && !requestHeaders["content-type"]) {
      requestHeaders["content-type"] = "application/json";
    }
    const response = await this.request(method, endpoint, requestBody, requestHeaders);
    return response.json as T;
  }

  private async downloadVersion(remote: ServerVersion): Promise<ArrayBuffer> {
    if (!remote.sha256) throw new Error(tr(`Missing server file hash: ${remote.path}`, `서버 해시 누락: ${remote.path}`));
    const endpoint =
      `/v1/content?path=${encodeURIComponent(remote.path)}` +
      `&revision=${encodeURIComponent(String(remote.revision))}`;
    const response = await this.request("GET", endpoint);
    const bytes = response.arrayBuffer;
    if (await sha256(bytes) !== remote.sha256) {
      throw new Error(tr(`Download verification failed: ${remote.path}`, `다운로드 검증 실패: ${remote.path}`));
    }
    return bytes;
  }

  private async assertLocalUnchanged(
    expected: LocalFileState | null,
    filePath: string,
  ): Promise<void> {
    const current = this.app.vault.getAbstractFileByPath(filePath);
    if (!expected) {
      if (current) throw new ChangedDuringSyncError();
      return;
    }
    if (
      !(current instanceof TFile) ||
      current !== expected.file ||
      expected.file.path !== filePath
    ) {
      throw new ChangedDuringSyncError();
    }
    const hash = await sha256(await this.app.vault.readBinary(current));
    if (hash !== expected.version.sha256) throw new ChangedDuringSyncError();
  }

  private internalRoot(): string {
    return `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  private async localPathExists(filePath: string): Promise<boolean> {
    return Boolean(
      this.app.vault.getAbstractFileByPath(filePath) ||
      await this.app.vault.adapter.exists(filePath)
    );
  }

  private async restoreLocalFile(
    filePath: string,
    bytes: ArrayBuffer,
    generation: number,
  ): Promise<void> {
    if (await this.localPathExists(filePath)) return;
    const parent = filePath.split("/").slice(0, -1).join("/");
    if (parent) await this.ensureFolder(parent, generation);
    this.assertCurrentGeneration(generation);
    const key = pathKey(filePath);
    this.pendingSyncCreatePaths.add(key);
    try {
      const restored = await this.app.vault.createBinary(filePath, bytes);
      this.syncCreatedFiles.add(restored);
      const restoredBytes = await this.app.vault.readBinary(restored);
      this.assertCurrentGeneration(generation);
      const restoredHash = await sha256(restoredBytes);
      const expectedHash = await sha256(bytes);
      if (restoredHash !== expectedHash) {
        throw new Error(tr(`Restore verification failed: ${filePath}`, `복구 검증 실패: ${filePath}`));
      }
    } finally {
      this.pendingSyncCreatePaths.delete(key);
    }
  }

  private async ensureFolder(folderPath: string, generation: number): Promise<void> {
    let current = "";
    for (const part of folderPath.split("/").filter(Boolean)) {
      this.assertCurrentGeneration(generation);
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) continue;
      if (existing) throw new Error(tr(`A file blocks this folder: ${current}`, `폴더 경로에 파일이 있습니다: ${current}`));
      if (!(await this.app.vault.adapter.exists(current))) {
        this.assertCurrentGeneration(generation);
        await this.app.vault.createFolder(current);
      }
    }
  }

  private async backupLocalFile(
    expectedLocal: LocalFileState,
    filePath: string,
    generation: number,
  ): Promise<ArrayBuffer> {
    const { adapter } = this.app.vault;
    const original = await this.app.vault.readBinary(expectedLocal.file);
    this.assertCurrentGeneration(generation);
    if (await sha256(original) !== expectedLocal.version.sha256) {
      throw new ChangedDuringSyncError();
    }
    this.assertCurrentGeneration(generation);
    const backups = this.internalRoot() + "/backups";
    if (!(await adapter.exists(backups))) {
      this.assertCurrentGeneration(generation);
      await adapter.mkdir(backups);
    }
    this.assertCurrentGeneration(generation);
    let directory = backups + "/" + Date.now() + "-" + createId();
    await adapter.mkdir(directory);
    for (const part of filePath.split("/").slice(0, -1)) {
      this.assertCurrentGeneration(generation);
      directory += "/" + part;
      await adapter.mkdir(directory);
    }
    const backupPath = directory + "/" + expectedLocal.file.name;
    this.assertCurrentGeneration(generation);
    await adapter.writeBinary(backupPath, original);
    const backup = await adapter.readBinary(backupPath);
    this.assertCurrentGeneration(generation);
    if (await sha256(backup) !== expectedLocal.version.sha256) {
      throw new Error(tr("Backup verification failed: ", "백업 검증 실패 · ") + filePath);
    }
    this.assertCurrentGeneration(generation);
    await this.assertLocalUnchanged(expectedLocal, filePath);
    this.assertCurrentGeneration(generation);
    return original;
  }

  private async installLocalFile(
    filePath: string,
    bytes: ArrayBuffer,
    expectedLocal: LocalFileState | null,
    generation: number,
  ): Promise<void> {
    const parent = filePath.split("/").slice(0, -1).join("/");
    if (parent) await this.ensureFolder(parent, generation);
    this.assertCurrentGeneration(generation);
    const { vault } = this.app;
    const { adapter } = vault;
    // Hidden plugin files are outside the Vault index. Never move a live note
    // into that directory or try to rename a hidden file as a TFile.
    if (!expectedLocal) {
      if (await adapter.exists(filePath)) throw new ChangedDuringSyncError();
      this.assertCurrentGeneration(generation);
      const key = pathKey(filePath);
      this.pendingSyncCreatePaths.add(key);
      try {
        const created = await vault.createBinary(filePath, bytes);
        this.syncCreatedFiles.add(created);
        this.clearFreshCreation(created);
      } finally {
        this.pendingSyncCreatePaths.delete(key);
      }
      return;
    }

    await this.backupLocalFile(expectedLocal, filePath, generation);
    this.assertCurrentGeneration(generation);
    await vault.modifyBinary(expectedLocal.file, bytes);
  }

  private statusText = "";
  onStatus?: () => void;

  summary() {
    return {
      status: this.statusText,
      time: this.state.lastSync ? new Date(this.state.lastSync).toLocaleString() : tr("Never", "기록 없음"),
      files: Object.values(this.state.files).filter(f => !f.serverDeleted && !this.isExcluded(f.path)).length,
      pending: this.lastConflicts.length,
    };
  }

  private setStatus(text: string): void {
    this.statusText = text;
    this.onStatus?.();
    this.statusItem?.setText(`FSync: ${text}`);
  }

  private notifyNewConflicts(): void {
    const signature = this.lastConflicts
      .map((item) => `${item.path}:${item.localHash}:${item.serverHash}`)
      .sort()
      .join("|");
    if (signature === this.lastConflictSignature) return;
    this.lastConflictSignature = signature;
    const paths = this.lastConflicts.slice(0, 3).map((item) => item.path).join(", ");
    new Notice(tr(`Review ${this.lastConflicts.length} pending items in FSync · ${paths}`, `FSync 검토 필요 ${this.lastConflicts.length}건 · ${paths}`));
  }

  private async preview(item: ConflictInfo, target: HTMLElement): Promise<void> {
    target.empty();
    const remote = item.remote;
    const file = this.app.vault.getAbstractFileByPath(item.path);
    const local = file instanceof TFile ? file : null;
    const text = /\.(md|txt|json|csv|canvas|yaml|yml|css|js|ts)$/i.test(item.path);
    const limit = 256 * 1024;
    const panes = target.createDiv({cls:"fsync-panes"});
    const texts: (string | null)[] = [];
    for (const side of ["local", "server"]) {
      const here = side === "local";
      const pane = panes.createDiv();
      const hash = here ? item.localHash : item.serverHash;
      const size = here ? local?.stat.size : remote?.size;
      pane.createEl("strong", {text:here ? tr("This device","이 기기") : tr("Server","서버") + " · r" + remote?.revision});
      if (!hash || size == null) {
        pane.createEl("p",{text:tr("No copy","사본 없음")});
        texts.push(null);
        continue;
      }
      pane.createEl("small",{text:size.toLocaleString() + " B · SHA-256 " + hash.slice(0,12)});
      if (!text || size > limit) {
        pane.createEl("p",{text:tr("Metadata only for attachments and files over 256 KiB.","첨부파일과 256 KiB 초과 파일은 정보만 표시합니다.")});
        texts.push(null);
        continue;
      }
      const bytes = here ? await this.app.vault.readBinary(local!) : await this.downloadVersion(remote!);
      if (await sha256(bytes) !== hash) throw new Error(tr("File changed. Sync again.","파일이 변경됐습니다. 다시 동기화하세요."));
      texts.push(new TextDecoder().decode(bytes));
    }
    const lines = texts.map(value => value?.split(/\r?\n/) ?? []);
    const boxes = Array.from(panes.children).map((pane,i) => {
      if (texts[i] === null) return;
      const pre = (pane as HTMLElement).createEl("pre");
      for (const [index,line] of lines[i].slice(0,500).entries()) {
        const changed = texts[1-i] !== null && lines[1-i][index] !== line;
        pre.createDiv({text:(index+1) + "  " + line, cls:changed ? "fsync-change" : ""});
      }
      if (lines[i].length > 500) pre.createDiv({text:tr("Preview limited to 500 lines","처음 500줄만 표시")});
      return pre;
    });
    const index = lines[0].findIndex((line,i) => line !== lines[1][i]);
    if (index > 0 && index < 500) for (const box of boxes) {
      if (box) box.scrollTop = (box.children[index] as HTMLElement | undefined)?.offsetTop ?? 0;
    }
  }

  showConflicts(): void {
    if (!this.lastConflicts.length) {
      new Notice(tr("Nothing pending.", "보류 중인 항목이 없습니다."));
      return;
    }
    const modal = new Modal(this.app);
    modal.setTitle(tr("Review conflicts and deletions", "충돌 및 삭제 검토"));
    modal.contentEl.createEl("p", {text: tr("Review each conflict separately. Cancel all closes this window and leaves reviews pending.", "충돌은 파일별로 선택하세요. 모두 취소를 누르면 변경 없이 창만 닫히며 검토 항목은 유지됩니다.")});
    const pending = this.lastConflicts.filter(item => item.signature && item.deletion);
    const localCount = pending.filter(item => item.deletion === "delete-local").length;
    const serverCount = pending.length - localCount;
    const summary = tr(`Device ${localCount} · Server ${serverCount}`, `기기 ${localCount}개 · 서버 ${serverCount}개`);
    const controls = new Setting(modal.contentEl)
      .setName(tr("Pending deletions", "삭제 보류"))
      .setDesc(summary);
    controls.addButton(b => b.setButtonText(tr("Cancel all", "모두 취소")).onClick(() => modal.close()));
    controls.addButton(b => {
      if (requireApiVersion("1.13.0")) b.setDestructive();
      else b.buttonEl.addClass("mod-warning");
      b.setButtonText(tr("Delete all", "모두 삭제")).setDisabled(!pending.length).onClick(() => {
        const confirm = new Modal(this.app);
        confirm.setTitle(tr("Delete all pending files?", "삭제 보류 파일을 모두 삭제할까요?"));
        confirm.contentEl.createEl("p", {text: summary});
        confirm.contentEl.createEl("p", {text: tr("Device files go to trash. Server deletions can propagate to other devices. Conflicts are excluded.", "기기 파일은 휴지통으로 이동합니다. 서버 삭제는 다른 기기에도 반영될 수 있습니다. 충돌 파일은 제외됩니다.")});
        new Setting(confirm.contentEl)
          .addButton(cancel => cancel.setButtonText(tr("Cancel", "취소")).onClick(() => confirm.close()))
          .addButton(ok => {
            if (requireApiVersion("1.13.0")) ok.setDestructive().setCta();
            else ok.buttonEl.addClass("mod-warning");
            ok.setButtonText(tr(pending.length === 1 ? "Delete 1 file" : `Delete ${pending.length} files`, `${pending.length}개 삭제`)).onClick(async () => {
              confirm.close();
              if (this.syncing || pending.some(item => !this.lastConflicts.includes(item))) {
                new Notice(tr("Reopen the review.", "검토 창을 다시 열어 주세요."));
                return;
              }
              modal.close();
              this.approvedDeletes = new Set(pending.map(item => item.signature!));
              try { await this.runSync(true); } finally { this.approvedDeletes = undefined; }
            });
          });
        confirm.open();
      });
    });
    const reasons: Record<string, string> = {
      "both-sides-changed": tr("Both copies changed", "양쪽에서 수정됨"),
      "initial-content-mismatch": tr("Different versions on first sync", "첫 연결에서 내용이 다름"),
      "local-file-vs-server-deletion": tr("Deleted on server", "서버에서 삭제됨"),
      "server-deleted-local-file": tr("Deleted on server", "서버에서 삭제됨"),
      "delete-local": tr("Pending local deletion", "기기 삭제 보류"),
      "delete-remote": tr("Pending server deletion", "서버 삭제 보류"),
      "local-trash-failed": tr("Could not move to trash", "휴지통 이동 실패"),
    };
    modal.modalEl.addClass("fsync-review");
    for (const item of this.lastConflicts) {
      const row = new Setting(modal.contentEl).setName(item.path).setDesc(reasons[item.reason] ?? tr(item.reason.replace(/-/g, " "), "다시 동기화하세요 · " + item.reason));
      if (!item.signature) continue;
      const detail = modal.contentEl.createDiv();
      row.addButton(b => b.setButtonText(tr("Compare","비교")).onClick(async () => {
        if (detail.childElementCount) {detail.empty(); return;}
        if (!this.lastConflicts.includes(item)) { new Notice(tr("Reopen the review.","검토 창을 다시 열어 주세요.")); return; }
        b.setDisabled(true);
        try { await this.preview(item,detail); }
        catch (error) {detail.empty(); new Notice(String(error));}
        finally {b.setDisabled(false);}
      }));
      const choose = (kind: Decision, text: string) => row.addButton(b => b.setButtonText(text).onClick(async () => {
        if (this.syncing || !this.lastConflicts.includes(item)) {
          new Notice(tr("Reopen the review.", "검토 창을 다시 열어 주세요."));
          return;
        }
        const confirm = new Modal(this.app);
        confirm.setTitle(text);
        confirm.contentEl.createEl("p",{text:item.path});
        confirm.contentEl.createEl("p",{text:kind === "upload" ? tr("Replace the server copy with this device’s version?","기기 버전으로 서버 사본을 교체할까요?") :
          kind === "download" ? tr("Use the server copy on this device?","이 기기에 서버 버전을 적용할까요?") :
          tr("Approve this deletion?","이 삭제를 승인할까요?")});
        new Setting(confirm.contentEl)
          .addButton(cancel => cancel.setButtonText(tr("Cancel","취소")).onClick(() => confirm.close()))
          .addButton(ok => {
            if (requireApiVersion("1.13.0")) ok.setDestructive().setCta();
            else ok.buttonEl.addClass("mod-warning");
            ok.setButtonText(text).onClick(async () => {
              confirm.close();
              if (this.syncing || !this.lastConflicts.includes(item)) {
                new Notice(tr("Reopen the review.","검토 창을 다시 열어 주세요."));
                return;
              }
              modal.close();
              this.decision = { signature: item.signature!, kind };
              try { await this.runSync(true); } finally { this.decision = undefined; }
            });
          });
        confirm.open();
      }));
      if (item.deletion) {
        choose(item.deletion, item.deletion === "delete-local" ? tr("Trash local", "기기에서 삭제") : tr("Delete on server", "서버에서 삭제"));
      } else {
        if (item.localHash) choose("upload", tr("Use local", "기기 버전 사용"));
        if (item.serverHash) choose("download", tr("Use server", "서버 버전 사용"));
      }
    }
    modal.open();
  }

  async recover(): Promise<void> {
    const { adapter } = this.app.vault;
    const modal = new Modal(this.app);
    modal.setTitle(tr("Recover a backup copy", "백업 사본 복원"));
    const root = this.internalRoot() + "/backups";
    const list = async (dir: string): Promise<void> => {
      const { files, folders } = await adapter.list(dir);
      for (const path of files) {
        const [stamp, ...parts] = path.slice(root.length + 1).split("/");
        if (!parts.length || parts.some(p => !p || p.startsWith(".") || p.includes("\\"))) continue;
        new Setting(modal.contentEl).setName(parts.join("/")).setDesc(new Date(Number(stamp.split("-")[0])).toLocaleString())
          .addButton(b => b.setButtonText(tr("Create copy", "사본 만들기")).onClick(async () => {
            try {
              const data = await adapter.readBinary(path);
              const target = "FSync-Recovered/" + createId() + "/" + parts.join("/");
              await this.installLocalFile(target, data, null, this.lifecycleGeneration);
              modal.close();
              new Notice(target);
            } catch (error) { this.reportSyncError(error); }
          }));
      }
      for (const folder of folders.sort().reverse()) await list(folder);
    };
    try {
      if (await adapter.exists(root)) await list(root);
      if (!modal.contentEl.childElementCount) new Notice(tr("No backups", "백업 없음"));
      else modal.open();
    } catch (error) { this.reportSyncError(error); }
  }

  async testConnection(settings: SyncSettings): Promise<number> {
    const response = await this.request("GET", "/v1/manifest", undefined, {}, settings);
    const result = response.json as ManifestResponse;
    if (!Array.isArray(result?.files) || !Number.isSafeInteger(result.cursor)) {
      throw new Error(tr("This address did not return an FSync manifest. Check the server URL.", "FSync 파일 목록을 받지 못했습니다. 서버 주소를 확인하세요."));
    }
    return result.files.filter(file => !file.deleted).length;
  }

  async syncNow(): Promise<void> {
    await this.runSync(true);
  }

  private async storeSettings(): Promise<void> {
    const id = "fsync-" + this.state.deviceId;
    this.app.secretStorage.setSecret(id, this.syncSettings.token);
    if ((this.app.secretStorage.getSecret(id) ?? "") !== this.syncSettings.token) throw new Error(tr("Keychain write failed", "키체인 저장 실패"));
    await this.persist();
  }

  async saveSettings(): Promise<void> {
    await this.storeSettings();
    if (this.ready && this.syncSettings.autoSync && this.isConfigured()) {
      this.startRemotePolling();
      this.scheduleSync(LOCAL_SYNC_DEBOUNCE_MS);
    } else {
      this.cancelAutoWork();
      this.setStatus(this.syncSettings.autoSync ? tr("Setup required", "설정 필요") : tr("Automatic sync off", "자동 동기화 꺼짐"));
    }
  }

  getSettings(): SyncSettings {
    return { ...this.syncSettings };
  }

  updateSettings(settings: SyncSettings): void {
    const serverChanged = this.syncSettings.serverUrl.trim() !== settings.serverUrl.trim();
    const tokenChanged = this.syncSettings.token !== settings.token;
    const autoSyncDisabled = this.syncSettings.autoSync && !settings.autoSync;
    const scopeChanged = this.syncSettings.folders !== settings.folders;
    if (serverChanged || tokenChanged || scopeChanged) this.moves.clear();
    if (serverChanged) this.state.lastSync = undefined;
    if (serverChanged || tokenChanged || autoSyncDisabled || scopeChanged || settings.seconds !== this.syncSettings.seconds) {
      this.cancelAutoWork(serverChanged);
    }
    this.syncSettings = { ...settings };
    this.refreshFolders();
    this.remotePoller?.setIntervalMs(this.interval());
  }
}

class SyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: FSyncPlugin,
  ) {
    super(app, plugin);
  }
  private draft?: SyncSettings;

  hide(): void {
    this.plugin.onStatus = undefined;
    this.draft = undefined;
  }

  private refreshSettings(): void {
    this.draft = undefined;
    if (requireApiVersion("1.13.0")) this.update();
    else this.renderLegacy();
  }

  // Obsidian before 1.13 calls display() instead of rendering definitions.
  display(): void { this.renderLegacy(); }

  private renderLegacy(): void {
    this.containerEl.empty();
    for (const row of this.rows()) {
      const setting = new Setting(this.containerEl).setName(row.name);
      if (row.desc) setting.setDesc(row.desc);
      row.draw(setting);
    }
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return this.rows().map(({ name, desc, draw }) => ({ name, desc, render: draw }));
  }

  private rows() {
    const rows: {name: string; desc?: string; draw: (row: Setting) => void}[] = [];
    const add = (name: string, draw: (row: Setting) => void, desc?: string) => {
      rows.push({ name, desc, draw });
    };
    // Search indexes the definitions without rendering the controls.
    // Keep secrets out of searchable names and descriptions.
    const draftSettings = () => this.draft ??= this.plugin.getSettings();
    let status: HTMLElement;
    let urlField: HTMLInputElement;
    let tokenField: HTMLInputElement;
    add(tr("Sync status", "동기화 상태"), row => {
      this.draft = this.plugin.getSettings();
      row.settingEl.addClass("fsync-summary-row");
      const panel = row.settingEl.createDiv({cls:"fsync-summary"});
      this.plugin.onStatus = () => {
        const info = this.plugin.summary();
        panel.empty();
        for (const [name,value] of [
          [tr("Status","상태"), info.status], [tr("Last scan","마지막 동기화 검사"), info.time],
          [tr("Tracked files","동기화 기록 파일"), info.files], [tr("Pending","검토 대기"), info.pending]
        ]) {
          const cell = panel.createDiv();
          cell.createEl("small", {text:String(name)});
          cell.createEl("strong", {text:String(value)});
        }
      };
      this.plugin.onStatus();
    });
    add(tr("Connection", "서버 연결"), row => {
      const settings = draftSettings();
      const connected = Boolean(settings.token && settings.serverUrl);
      status = row.descEl.createSpan({text: connected
        ? tr("Saved server · ", "저장된 서버 · ") + settings.serverUrl
        : tr("Run node setup.mjs in the server folder, then paste the private setup code here.", "서버에서 node setup.mjs를 실행하고 연결 코드를 붙여 넣으세요.")});
    });
    add(tr("Setup code", "연결 코드"), row => {
      const settings = draftSettings();
      row.addText(t => {
          t.inputEl.type = "password";
          t.inputEl.autocomplete = "off";
          t.setPlaceholder(tr("Paste code", "코드 붙여넣기")).onChange(value => {
            if (!value) return;
            try {
              const draft = parseSetupCode(value);
              settings.serverUrl = urlField.value = draft.serverUrl;
              settings.token = draft.token;
              tokenField.value = "";
              tokenField.placeholder = tr("Imported", "가져옴");
              t.inputEl.value = "";
              status.setText(tr("Check the address before connecting · ", "연결 전 주소 확인 · ") + settings.serverUrl);
            } catch {
              status.setText(tr("Paste the entire setup code or enter the URL and token manually.", "연결 코드 전체를 붙여 넣거나 주소와 토큰을 직접 입력하세요."));
            }
          });
        });
    }, tr("Includes your API token. Only use a code from your own server.", "토큰이 포함되어 있습니다. 본인 서버에서 받은 코드만 사용하세요."));
    add(tr("Server URL", "서버 주소"), row => {
      const settings = draftSettings();
      row.addText(t => {
          urlField = t.inputEl;
          t.setPlaceholder("https://sync.example.org").setValue(settings.serverUrl).onChange(value => {
            settings.serverUrl = value.trim();
            settings.token = tokenField.value = "";
            tokenField.placeholder = tr("Enter token", "토큰 입력");
          });
        });
    }, tr("Your server can read all synced files. Check this address carefully.", "서버에서 동기화된 파일을 읽을 수 있습니다. 주소를 확인하세요."));
    add(tr("API token", "API 토큰"), row => {
      const settings = draftSettings();
      const connected = Boolean(settings.token && settings.serverUrl);
      row.addText(t => {
          tokenField = t.inputEl;
          tokenField.type = "password";
          tokenField.autocomplete = "off";
          t.setPlaceholder(connected ? tr("Saved", "저장됨") : tr("Enter token", "토큰 입력")).onChange(value => { settings.token = value.trim(); });
        });
    }, tr("Stored in Obsidian Keychain.", "Obsidian 키체인에 저장됩니다."));
    add(tr("Check server every","서버 확인 주기"), row => {
      const settings = draftSettings();
      row.addDropdown(d => {
          for (const n of [2,5,15,30,60]) d.addOption(String(n), n + tr(" seconds","초"));
          d.setValue(String(settings.seconds ?? 5)).onChange(v => {settings.seconds = Number(v);});
        });
    }, tr("While the app is visible. Local changes sync after about two seconds.", "앱이 화면에 보일 때 적용됩니다. 기기 변경은 약 2초 뒤 동기화합니다."));
    add(tr("Excluded folders","제외 폴더"), row => {
      const settings = draftSettings();
      row.addTextArea(t => t.setPlaceholder("Private\nProjects/Drafts").setValue(settings.folders ?? "").onChange(v => {settings.folders = v;}));
    }, tr("One vault-relative path per line. Existing copies stay in place. Re-including resumes sync.", "볼트 기준 경로를 한 줄에 하나씩 입력하세요. 기존 사본은 남고 제외 해제 시 동기화가 재개됩니다."));
    add(tr("Automatic sync", "자동 동기화"), row => {
      const settings = draftSettings();
      row.addToggle(t => t.setValue(settings.autoSync).onChange(value => { settings.autoSync = value; }));
    }, tr("Leave off to check the connection before syncing your vault.", "첫 동기화 전에 연결만 확인하려면 꺼 두세요."));
    add(tr("Sync actions", "동기화 실행"), row => {
      const settings = draftSettings();
      const connected = Boolean(settings.token && settings.serverUrl);
      row.addButton(b => b.setCta().setButtonText(tr("Test and save", "연결 확인 후 저장")).onClick(async () => {
        const draft = { ...settings };
        b.setDisabled(true);
        status.setText(tr("Checking connection…", "연결 확인 중…"));
        try {
          const count = await this.plugin.testConnection(draft);
          if (JSON.stringify(draft) !== JSON.stringify(settings) || !status.isConnected) return;
          this.plugin.updateSettings(draft);
          await this.plugin.saveSettings();
          this.refreshSettings();
          new Notice(tr("Connected · ", "연결 성공 · 서버 파일 ") + count + tr(" server files. ", "개. ") + (draft.autoSync ? tr("Automatic sync enabled.", "자동 동기화를 켰습니다.") : tr("Select Sync now when ready.", "준비되면 지금 동기화를 누르세요.")));
        } catch (error) {
          status.setText(error instanceof Error ? error.message : tr("Check your server address and token.", "서버 주소와 토큰을 확인하세요."));
        } finally { b.setDisabled(false); }
      })).addButton(b => b.setButtonText(tr("Sync now", "지금 동기화")).setDisabled(!connected).onClick(async () => {
        if (JSON.stringify(settings) !== JSON.stringify(this.plugin.getSettings())) {
          new Notice(tr("Test and save your changes first.", "먼저 연결을 확인하고 저장하세요."));
          return;
        }
        await this.plugin.syncNow();
      }));
    });
    const saved = this.plugin.getSettings();
    if (saved.serverUrl && saved.token && saved.autoSync) {
      add(tr("Pause without connecting", "연결 없이 일시 정지"), row => {
        row.addButton(b => b.setButtonText(tr("Pause sync", "동기화 일시 정지")).onClick(async () => {
              this.plugin.updateSettings({ ...this.plugin.getSettings(), autoSync: false });
              await this.plugin.saveSettings();
              this.refreshSettings();
            }));
      });
    }
    add(tr("Review and recovery", "검토 및 복구"), row => {
      row.addButton(b => b.setButtonText(tr("Review", "검토")).onClick(() => this.plugin.showConflicts()))
        .addButton(b => b.setButtonText(tr("Backups", "백업")).onClick(() => this.plugin.recover()));
    });
    return rows;
  }
}
