/*! FSync | SPDX-License-Identifier: GPL-3.0-only */
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// main.ts
var main_exports = {};
__export(main_exports, {
  default: () => FSyncPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");

// sync-planner.ts
function planPath(local, remote, baseline) {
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
    if (!baseline.serverDeleted && remote.revision !== baseline.serverRevision && local.sha256 === baseline.baseHash) {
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
  const serverChanged = remote.revision !== baseline.serverRevision || remote.deleted !== baseline.serverDeleted || remoteHash !== baseline.baseHash;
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

// poll-controller.ts
var PollController = class {
  constructor(poll, interval, setTimer = (callback, delay) => window.setInterval(callback, delay), clearTimer = (handle) => window.clearInterval(handle), onError = (error) => console.error("FSync remote polling failed:", error)) {
    this.poll = poll;
    this.interval = interval;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onError = onError;
    this.generation = 0;
    this.inFlight = false;
  }
  setIntervalMs(value) {
    if (this.interval === value) return;
    const running = this.timer !== void 0;
    this.stop();
    this.interval = value;
    if (running) this.start();
  }
  start() {
    if (this.timer !== void 0) return;
    const generation = ++this.generation;
    this.timer = this.setTimer(() => {
      void this.tick(generation);
    }, this.interval);
  }
  stop() {
    if (this.timer === void 0) return;
    this.generation++;
    this.clearTimer(this.timer);
    this.timer = void 0;
  }
  async tick(generation) {
    if (generation !== this.generation || this.timer === void 0 || this.inFlight) return;
    this.inFlight = true;
    try {
      await this.poll();
    } catch (error) {
      this.onError(error);
    } finally {
      this.inFlight = false;
    }
  }
};

// setup-code.ts
function parseSetupCode(code) {
  const { fsync, url, token } = JSON.parse(code);
  if (fsync !== 1 || typeof url !== "string" || typeof token !== "string" || !/^[\x21-\x7e]{32,}$/.test(token)) throw new Error("Invalid setup code");
  const server = new URL(url);
  const local = server.protocol === "http:" && ["localhost", "127.0.0.1"].includes(server.hostname);
  if (!local && server.protocol !== "https:" || server.origin !== url) {
    throw new Error("Invalid server address");
  }
  return { serverUrl: url, token };
}

// main.ts
function tr(en, ko) {
  return typeof import_obsidian.getLanguage === "function" && (0, import_obsidian.getLanguage)().startsWith("ko") ? ko : en;
}
var DEFAULT_SETTINGS = {
  serverUrl: "",
  token: "",
  autoSync: false
};
var DATA_SCHEMA_VERSION = 1;
var REMOTE_POLL_INTERVAL_MS = 5e3;
var LOCAL_SYNC_DEBOUNCE_MS = 2e3;
var FRESH_CREATE_SETTLE_MS = 3e3;
var SyncApiError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
var ChangedDuringSyncError = class extends Error {
};
var SyncPassStaleError = class extends Error {
};
var SyncCancelledError = class extends Error {
};
function pathKey(filePath) {
  return filePath.normalize("NFC").toLowerCase();
}
async function sha256(data) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function createId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
var FSyncPlugin = class extends import_obsidian.Plugin {
  constructor() {
    super(...arguments);
    this.syncSettings = { ...DEFAULT_SETTINGS };
    this.state = {
      schemaVersion: DATA_SCHEMA_VERSION,
      deviceId: createId(),
      settings: { ...DEFAULT_SETTINGS },
      files: {},
      serverCursor: 0
    };
    this.ready = false;
    this.hasCompletedSync = false;
    this.unloaded = false;
    this.syncing = false;
    this.syncAgain = false;
    this.lifecycleGeneration = 0;
    this.pendingServerCursor = 0;
    this.freshCreations = /* @__PURE__ */ new Map();
    this.pendingSyncCreatePaths = /* @__PURE__ */ new Set();
    this.syncCreatedFiles = /* @__PURE__ */ new WeakSet();
    this.contentChangeVersions = /* @__PURE__ */ new WeakMap();
    this.lastConflicts = [];
    this.lastConflictSignature = "";
    this.lastErrorSignature = "";
    this.lastSyncError = "";
    this.exclusions = [];
    this.statusText = "";
  }
  async onload() {
    await this.loadStoredData();
    this.refreshFolders();
    this.remotePoller = new PollController(
      () => this.pollRemoteChanges(),
      this.interval(),
      (callback, delay) => window.setInterval(callback, delay),
      (handle) => window.clearInterval(handle)
    );
    this.addCommand({ id: "recover", name: tr("Recover a backup as a copy", "\uBC31\uC5C5\uC744 \uC0AC\uBCF8\uC73C\uB85C \uBCF5\uC6D0"), callback: () => this.recover() });
    this.addSettingTab(new SyncSettingTab(this.app, this));
    this.statusItem = this.addStatusBarItem();
    this.registerDomEvent(this.statusItem, "click", () => this.showConflicts());
    this.statusItem.addClass("fsync-status");
    this.setStatus(this.isConfigured() ? tr("Ready", "\uC900\uBE44\uB428") : tr("Setup required", "\uC124\uC815 \uD544\uC694"));
    this.addCommand({
      id: "sync-now",
      name: tr("Sync now", "\uC9C0\uAE08 \uB3D9\uAE30\uD654"),
      callback: () => this.runSync(true)
    });
    this.addCommand({
      id: "show-conflicts",
      name: tr("Review conflicts and deletions", "\uCDA9\uB3CC \uBC0F \uC0AD\uC81C \uAC80\uD1A0"),
      callback: () => this.showConflicts()
    });
    this.addCommand({
      id: "show-last-error",
      name: tr("Show last sync error", "\uB9C8\uC9C0\uB9C9 \uB3D9\uAE30\uD654 \uC624\uB958 \uBCF4\uAE30"),
      callback: () => {
        new import_obsidian.Notice(this.lastSyncError || tr("No recent sync error.", "\uCD5C\uADFC \uC624\uB958\uAC00 \uC5C6\uC2B5\uB2C8\uB2E4."), 1e4);
      }
    });
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof import_obsidian.TFile) this.onVaultCreate(file);
        this.onVaultChange(file.path);
      })
    );
    this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultModify(file)));
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof import_obsidian.TFile) this.clearFreshCreation(file);
        this.onVaultChange(file.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof import_obsidian.TFile) this.onVaultRename(file, oldPath);
        this.onVaultChange(file.path);
        this.onVaultChange(oldPath);
      })
    );
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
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
  async loadStoredData() {
    const saved = await this.loadData();
    if (saved && saved.schemaVersion === DATA_SCHEMA_VERSION && saved.files && saved.deviceId) {
      this.state = {
        schemaVersion: DATA_SCHEMA_VERSION,
        lastSync: saved.lastSync,
        holdDeletes: saved.holdDeletes,
        deviceId: saved.deviceId,
        settings: { ...DEFAULT_SETTINGS, ...saved.settings ?? {} },
        files: saved.files,
        serverCursor: Number.isSafeInteger(saved.serverCursor) && (saved.serverCursor ?? 0) >= 0 ? saved.serverCursor : 0
      };
      const id = "fsync-" + saved.deviceId;
      const legacy = this.state.settings.token;
      this.syncSettings = { ...this.state.settings, token: legacy || this.app.secretStorage.getSecret(id) || "" };
      if (legacy) await this.storeSettings();
      return;
    }
    if (saved) {
      new import_obsidian.Notice(tr("FSync could not read the previous sync state. A fresh comparison will preserve differing files.", "\uAE30\uC874 \uB3D9\uAE30\uD654 \uAE30\uB85D\uC744 \uC77D\uC744 \uC218 \uC5C6\uC2B5\uB2C8\uB2E4. \uC11C\uB85C \uB2E4\uB978 \uD30C\uC77C\uC744 \uBCF4\uC874\uD558\uACE0 \uB2E4\uC2DC \uBE44\uAD50\uD569\uB2C8\uB2E4."));
      console.error(tr("Unsupported or invalid FSync plugin data; starting in safe initial-sync mode.", "FSync \uC124\uC815 \uB370\uC774\uD130\uB97C \uC77D\uC744 \uC218 \uC5C6\uC5B4 \uCC98\uC74C\uBD80\uD130 \uBE44\uAD50\uD569\uB2C8\uB2E4."));
    }
    this.syncSettings = { ...DEFAULT_SETTINGS };
    this.state.settings = { ...this.syncSettings };
    this.state.serverCursor = 0;
  }
  isConfigured() {
    return this.syncSettings.serverUrl.trim().length > 0 && this.syncSettings.token.trim().length >= 32;
  }
  interval() {
    const value = this.syncSettings.seconds;
    return value && [2, 5, 15, 30, 60].includes(value) ? value * 1e3 : REMOTE_POLL_INTERVAL_MS;
  }
  refreshFolders() {
    this.exclusions = (this.syncSettings.folders ?? "").split("\n").map((p) => pathKey(p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))).filter(Boolean);
  }
  isExcluded(filePath) {
    const key = pathKey(filePath);
    if (this.exclusions.some((folder) => key === folder || key.startsWith(folder + "/"))) return true;
    const configDir = this.app.vault.configDir.toLowerCase();
    return filePath.split("/").some((part) => {
      const normalizedPart = part.toLowerCase();
      return normalizedPart === configDir || normalizedPart === ".trash";
    }) || filePath.split("/").some((part) => part.startsWith(".obsidian-sync-tmp-"));
  }
  onVaultChange(filePath) {
    if (this.isExcluded(filePath)) return;
    if (!this.ready || !this.syncSettings.autoSync || !this.isConfigured()) return;
    this.scheduleSync(LOCAL_SYNC_DEBOUNCE_MS);
  }
  onVaultModify(file) {
    if (file instanceof import_obsidian.TFile) {
      this.contentChangeVersions.set(file, (this.contentChangeVersions.get(file) ?? 0) + 1);
    }
    this.onVaultChange(file.path);
  }
  onVaultCreate(file) {
    if (!this.ready || !this.hasCompletedSync || this.isExcluded(file.path) || this.pendingSyncCreatePaths.has(pathKey(file.path)) || this.syncCreatedFiles.has(file)) {
      return;
    }
    this.freshCreations.set(pathKey(file.path), { file, createdAt: performance.now() });
  }
  onVaultRename(file, oldPath) {
    const oldKey = pathKey(oldPath);
    const creation = this.freshCreations.get(oldKey);
    if (creation?.file !== file) return;
    this.freshCreations.delete(oldKey);
    if (!this.isExcluded(file.path)) {
      this.freshCreations.set(pathKey(file.path), { file, createdAt: performance.now() });
    }
  }
  clearFreshCreation(file) {
    for (const [key, creation] of this.freshCreations) {
      if (creation.file === file) this.freshCreations.delete(key);
    }
  }
  isFreshCreation(key, local) {
    return this.freshCreations.get(key)?.file === local.file;
  }
  scheduleSync(delay = LOCAL_SYNC_DEBOUNCE_MS) {
    if (!this.ready || !this.syncSettings.autoSync || !this.isConfigured()) return;
    if (this.debounceTimer !== void 0) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = void 0;
      void this.runSync(false);
    }, delay);
  }
  startRemotePolling() {
    if (this.unloaded || !this.ready || document.visibilityState !== "visible" || !this.syncSettings.autoSync || !this.isConfigured()) {
      return;
    }
    this.remotePoller?.start();
  }
  cancelAutoWork(resetCursor = false) {
    this.decision = void 0;
    this.batchDecisions = void 0;
    this.lastConflicts = [];
    this.lifecycleGeneration++;
    this.syncAgain = false;
    if (this.debounceTimer !== void 0) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = void 0;
    }
    this.remotePoller?.stop();
    if (resetCursor) {
      this.state.serverCursor = 0;
      this.state.files = {};
      this.pendingServerCursor = 0;
    }
  }
  isCurrentGeneration(generation) {
    return !this.unloaded && generation === this.lifecycleGeneration;
  }
  assertCurrentGeneration(generation) {
    if (!this.isCurrentGeneration(generation)) throw new SyncCancelledError();
  }
  async pollRemoteChanges() {
    if (this.unloaded || !this.ready || !this.syncSettings.autoSync || !this.isConfigured() || this.syncing) {
      return;
    }
    const generation = this.lifecycleGeneration;
    try {
      const response = await this.requestJson(
        "GET",
        `/v1/changes?after=${encodeURIComponent(String(this.state.serverCursor))}`
      );
      this.assertCurrentGeneration(generation);
      if (!response || !Array.isArray(response.changes) || !Number.isSafeInteger(response.cursor) || response.cursor < 0) {
        throw new Error(tr("Invalid change history response.", "\uBCC0\uACBD \uAE30\uB85D \uC751\uB2F5\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4."));
      }
      if (response.changes.length === 0) return;
      const observedCursor = response.changes[response.changes.length - 1].sequence;
      if (!Number.isSafeInteger(observedCursor) || observedCursor <= this.state.serverCursor || observedCursor > response.cursor) {
        throw new Error(tr("Invalid sequence in change history.", "\uBCC0\uACBD \uAE30\uB85D \uC21C\uC11C\uAC00 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4."));
      }
      await this.runSync(false, observedCursor, generation);
    } catch (error) {
      if (error instanceof SyncCancelledError || !this.isCurrentGeneration(generation)) return;
      if (error instanceof SyncPassStaleError) {
        this.syncAgain = false;
        if (this.syncSettings.autoSync) {
          this.setStatus(tr("Changes detected. Checking again\u2026", "\uBCC0\uACBD \uAC10\uC9C0 \xB7 \uB2E4\uC2DC \uD655\uC778 \uC911\u2026"));
          this.scheduleSync(LOCAL_SYNC_DEBOUNCE_MS);
        } else {
          this.setStatus(tr("Changes detected. Run Sync now again.", "\uD30C\uC77C\uC774 \uBCC0\uACBD\uB410\uC2B5\uB2C8\uB2E4. \uC9C0\uAE08 \uB3D9\uAE30\uD654\uB97C \uB2E4\uC2DC \uC2E4\uD589\uD558\uC138\uC694."));
        }
        return;
      }
      this.reportSyncError(error);
    }
  }
  async runSync(userInitiated, observedCursor, generation = this.lifecycleGeneration) {
    if (!this.isConfigured()) {
      this.setStatus(tr("Setup required", "\uC124\uC815 \uD544\uC694"));
      if (userInitiated) new import_obsidian.Notice(tr("Enter an HTTPS URL and API token in settings.", "\uC124\uC815\uC5D0\uC11C HTTPS \uC8FC\uC18C\uC640 API \uD1A0\uD070\uC744 \uC785\uB825\uD558\uC138\uC694."));
      return;
    }
    if (!this.isCurrentGeneration(generation)) return;
    if (observedCursor !== void 0) {
      this.pendingServerCursor = Math.max(this.pendingServerCursor, observedCursor);
    }
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    this.syncing = true;
    this.setStatus(tr("Syncing\u2026", "\uB3D9\uAE30\uD654 \uC911\u2026"));
    try {
      if (observedCursor === void 0) {
        const changes = await this.requestJson(
          "GET",
          `/v1/changes?after=${encodeURIComponent(String(this.state.serverCursor))}`
        );
        this.assertCurrentGeneration(generation);
        if (!changes || !Array.isArray(changes.changes) || !Number.isSafeInteger(changes.cursor) || changes.cursor < 0) {
          throw new Error(tr("Invalid change history response.", "\uBCC0\uACBD \uAE30\uB85D \uC751\uB2F5\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4."));
        }
        if (changes.changes.length > 0) {
          const observedCursor2 = changes.changes[changes.changes.length - 1].sequence;
          if (!Number.isSafeInteger(observedCursor2) || observedCursor2 <= this.state.serverCursor || observedCursor2 > changes.cursor) {
            throw new Error(tr("Invalid sequence in change history.", "\uBCC0\uACBD \uAE30\uB85D \uC21C\uC11C\uAC00 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4."));
          }
          this.pendingServerCursor = Math.max(this.pendingServerCursor, observedCursor2);
        }
      }
      do {
        this.syncAgain = false;
        this.assertCurrentGeneration(generation);
        const cursorForPass = this.pendingServerCursor;
        await this.performSync(generation);
        this.assertCurrentGeneration(generation);
        if (cursorForPass > this.state.serverCursor) {
          this.state.serverCursor = cursorForPass;
          if (this.pendingServerCursor <= cursorForPass) this.pendingServerCursor = 0;
          await this.persist();
        }
        if (this.pendingServerCursor > this.state.serverCursor) this.syncAgain = true;
      } while (this.syncAgain && this.isCurrentGeneration(generation));
      this.hasCompletedSync = true;
      this.state.lastSync = Date.now();
      await this.persist();
      this.assertCurrentGeneration(generation);
      if (this.lastConflicts.length > 0) {
        this.setStatus(tr("Review", "\uAC80\uD1A0") + " " + this.lastConflicts.length);
        this.notifyNewConflicts();
      } else {
        this.setStatus(tr("Synced", "\uB3D9\uAE30\uD654 \uC644\uB8CC"));
        this.lastConflictSignature = "";
        this.lastErrorSignature = "";
        this.lastSyncError = "";
        if (userInitiated) new import_obsidian.Notice(tr("Sync complete.", "\uB3D9\uAE30\uD654\uAC00 \uC644\uB8CC\uB418\uC5C8\uC2B5\uB2C8\uB2E4."));
      }
    } catch (error) {
      if (error instanceof SyncCancelledError || !this.isCurrentGeneration(generation)) return;
      this.reportSyncError(error);
    } finally {
      this.syncing = false;
      if (this.syncAgain && this.ready && this.syncSettings.autoSync && this.isConfigured() && !this.unloaded) {
        this.syncAgain = false;
        this.scheduleSync(0);
      }
    }
  }
  reportSyncError(error) {
    const message = error instanceof Error ? error.message : String(error);
    this.setStatus(tr("Sync error", "\uB3D9\uAE30\uD654 \uC624\uB958"));
    this.lastSyncError = message;
    console.error(tr("FSync failed:", "FSync \uC624\uB958"), error);
    if (message !== this.lastErrorSignature) new import_obsidian.Notice(tr("Sync failed", "\uB3D9\uAE30\uD654 \uC2E4\uD328") + " \xB7 " + message);
    this.lastErrorSignature = message;
  }
  async performSync(generation) {
    if (!this.isConfigured()) {
      this.setStatus(tr("Setup required", "\uC124\uC815 \uD544\uC694"));
      return;
    }
    if (!this.ready) throw new Error(tr("Wait for the vault to finish loading and try again.", "\uBCFC\uD2B8\uAC00 \uC5F4\uB9B0 \uB4A4 \uB2E4\uC2DC \uC2DC\uB3C4\uD558\uC138\uC694."));
    const manifest = await this.requestJson("GET", "/v1/manifest");
    this.assertCurrentGeneration(generation);
    if (!manifest || !Array.isArray(manifest.files)) {
      throw new Error(tr("Invalid server manifest.", "\uC11C\uBC84 \uD30C\uC77C \uBAA9\uB85D\uC774 \uC62C\uBC14\uB974\uC9C0 \uC54A\uC2B5\uB2C8\uB2E4."));
    }
    const locals = await this.scanLocalFiles(generation);
    const remotes = /* @__PURE__ */ new Map();
    for (const entry of manifest.files) {
      if (typeof entry.path !== "string" || entry.path.includes("\\") || entry.path.includes(":") || entry.path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(tr("Invalid manifest path", "\uD30C\uC77C \uBAA9\uB85D \uACBD\uB85C \uC624\uB958"));
      if (this.isExcluded(entry.path) || entry.path.split("/").some((part) => part.startsWith("."))) continue;
      const key = pathKey(entry.path);
      if (remotes.has(key)) throw new Error(tr(`Server paths differ only in case: ${entry.path}`, `\uC11C\uBC84 \uACBD\uB85C \uB300\uC18C\uBB38\uC790 \uCDA9\uB3CC: ${entry.path}`));
      remotes.set(key, entry);
    }
    const keys = /* @__PURE__ */ new Set([
      ...Object.keys(this.state.files).filter((key) => !this.isExcluded(key)),
      ...locals.keys(),
      ...remotes.keys()
    ]);
    const conflicts = [];
    const decision = this.decision;
    this.decision = void 0;
    const batchDecisions = this.batchDecisions;
    this.batchDecisions = void 0;
    let deletes = 0;
    for (const [key, remote] of remotes) {
      const action = planPath(locals.get(key)?.version ?? null, remote, this.state.files[key] ?? null);
      if (action.kind === "delete-local" || action.kind === "delete-remote") deletes++;
    }
    if (deletes >= 5 && !this.state.holdDeletes) {
      this.state.holdDeletes = true;
      await this.persist();
    } else if (!deletes && this.state.holdDeletes) {
      this.state.holdDeletes = false;
      await this.persist();
    }
    for (const key of Array.from(keys).sort()) {
      this.assertCurrentGeneration(generation);
      const local = locals.get(key) ?? null;
      let remote = remotes.get(key) ?? null;
      const baseline = Object.prototype.hasOwnProperty.call(this.state.files, key) ? this.state.files[key] : null;
      let action = planPath(local?.version ?? null, remote, baseline);
      const displayPath = local?.version.path ?? remote?.path ?? baseline?.path ?? key;
      if (action.kind === "conflict" && local && remote?.deleted && baseline?.serverDeleted === true && baseline.serverRevision === remote.revision && this.isFreshCreation(key, local) && !this.lastConflicts.some((conflict) => pathKey(conflict.path) === key)) {
        const creation = this.freshCreations.get(key);
        const remaining = FRESH_CREATE_SETTLE_MS - (performance.now() - creation.createdAt);
        if (remaining > 0) {
          this.scheduleSync(remaining);
          continue;
        }
        action = { kind: "upload" };
      }
      const signature = JSON.stringify([
        generation,
        displayPath,
        action.kind,
        local?.version.sha256,
        remote?.path,
        remote?.revision,
        remote?.sha256,
        remote?.deleted
      ]);
      const choice = decision?.signature === signature ? decision.kind : batchDecisions?.get(signature);
      if (action.kind === "conflict") {
        if (choice === "upload" && local && (remote || action.reason === "server-entry-missing")) {
          action = { kind: "upload" };
        }
        if (choice === "download" && remote && !remote.deleted) action = { kind: "download" };
      }
      if (this.state.holdDeletes && (action.kind === "delete-local" || action.kind === "delete-remote") && choice !== action.kind) {
        conflicts.push({
          path: displayPath,
          signature,
          remote: remote ?? void 0,
          deletion: action.kind,
          reason: action.kind,
          localHash: local?.version.sha256 ?? null,
          serverHash: remote?.sha256 ?? null
        });
        continue;
      }
      if (action.kind === "conflict") {
        if (local && this.isFreshCreation(key, local)) {
          this.clearFreshCreation(local.file);
        }
        conflicts.push({
          path: displayPath,
          reason: action.reason,
          remote: remote ?? void 0,
          signature: remote || local && action.reason === "server-entry-missing" ? signature : void 0,
          localHash: local?.version.sha256 ?? null,
          serverHash: remote?.deleted ? null : remote?.sha256 ?? null
        });
        continue;
      }
      if (action.kind === "unchanged") {
        if (local) this.clearFreshCreation(local.file);
        continue;
      }
      if (action.kind === "forget") {
        if (await this.app.vault.adapter.exists(displayPath)) {
          this.scheduleSync(0);
          continue;
        }
        this.assertCurrentGeneration(generation);
        delete this.state.files[key];
        await this.persist();
        continue;
      }
      if (action.kind === "baseline") {
        if (!remote) throw new Error(tr(`Missing server entry for baseline: ${displayPath}`, `\uAE30\uC900 \uC11C\uBC84 \uD56D\uBAA9 \uB204\uB77D: ${displayPath}`));
        if (local && remote && !remote.deleted && local.version.sha256 === remote.sha256 && local.version.path.normalize("NFC") !== remote.path.normalize("NFC")) {
          try {
            this.assertCurrentGeneration(generation);
            const renamed = await this.requestJson("POST", "/v1/rename", {
              from: remote.path,
              to: local.version.path,
              fromBaseRevision: remote.revision,
              toBaseRevision: 0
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
                serverHash: remote.sha256
              });
              continue;
            }
            throw error;
          }
        }
        await this.saveBaseline(key, local?.version.path ?? remote?.path ?? displayPath, local?.version.sha256 ?? null, remote);
        if (local) this.clearFreshCreation(local.file);
        continue;
      }
      if (action.kind === "upload") {
        if (!local) throw new Error(tr(`Local file missing before upload: ${displayPath}`, `\uC5C5\uB85C\uB4DC\uD560 \uD30C\uC77C \uB204\uB77D: ${displayPath}`));
        const currentBytes = await this.readLocalSnapshot(local, generation);
        const currentHash = local.version.sha256;
        this.assertCurrentGeneration(generation);
        try {
          const saved = await this.requestJson(
            "PUT",
            `/v1/files?path=${encodeURIComponent((remote?.path ?? local.version.path).normalize("NFC"))}`,
            currentBytes,
            { "content-type": "application/octet-stream", "x-base-revision": String(remote?.revision ?? 0) }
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
              serverHash: remote?.deleted ? null : remote?.sha256 ?? null
            });
            continue;
          }
          throw error;
        }
        continue;
      }
      if (action.kind === "delete-local") {
        if (!local || !remote?.deleted) {
          throw new Error(tr(`Missing local file or server deletion record: ${displayPath}`, `\uC0AD\uC81C\uD560 \uD30C\uC77C \uB610\uB294 \uC0AD\uC81C \uAE30\uB85D \uB204\uB77D: ${displayPath}`));
        }
        try {
          const original = await this.backupLocalFile(local, displayPath, generation);
          this.assertCurrentGeneration(generation);
          await this.assertLocalUnchanged(local, displayPath);
          const contentVersion = this.contentChangeVersions.get(local.file) ?? 0;
          let movedToTrash;
          try {
            movedToTrash = await this.app.fileManager.trashFile(local.file);
          } catch (error) {
            const modifiedDuringMove2 = (this.contentChangeVersions.get(local.file) ?? 0) !== contentVersion;
            const originalPresent2 = await this.localPathExists(displayPath);
            if (!originalPresent2 && !modifiedDuringMove2) {
              await this.restoreLocalFile(displayPath, original, generation);
            }
            console.error(tr("FSync could not move a deleted file to trash:", "\uC0AD\uC81C\uB41C \uD30C\uC77C\uC744 \uD734\uC9C0\uD1B5\uC73C\uB85C \uC62E\uAE30\uC9C0 \uBABB\uD588\uC2B5\uB2C8\uB2E4."), error);
            conflicts.push({
              path: displayPath,
              reason: modifiedDuringMove2 ? "local-file-changed-during-delete" : "local-trash-failed",
              localHash: local.version.sha256,
              serverHash: null
            });
            continue;
          }
          const originalPresent = await this.localPathExists(displayPath);
          const modifiedDuringMove = (this.contentChangeVersions.get(local.file) ?? 0) !== contentVersion;
          if (modifiedDuringMove) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-delete",
              localHash: local.version.sha256,
              serverHash: null
            });
            continue;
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
              serverHash: null
            });
            continue;
          }
          await this.saveBaseline(key, remote.path, null, remote);
          this.clearFreshCreation(local.file);
        } catch (error) {
          if (error instanceof ChangedDuringSyncError) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-delete",
              localHash: local.version.sha256,
              serverHash: null
            });
            continue;
          }
          throw error;
        }
        continue;
      }
      if (action.kind === "delete-remote") {
        if (this.app.vault.getAbstractFileByPath(displayPath) || await this.app.vault.adapter.exists(displayPath)) {
          conflicts.push({
            path: displayPath,
            reason: "local-file-recreated-during-sync",
            localHash: null,
            serverHash: remote?.sha256 ?? null
          });
          continue;
        }
        if (!remote || remote.deleted) {
          conflicts.push({
            path: displayPath,
            reason: "server-state-changed-during-delete",
            localHash: null,
            serverHash: remote?.sha256 ?? null
          });
          continue;
        }
        try {
          this.assertCurrentGeneration(generation);
          const deleted = await this.requestJson(
            "DELETE",
            `/v1/files?path=${encodeURIComponent(remote.path)}`,
            void 0,
            { "x-base-revision": String(remote.revision) }
          );
          this.assertCurrentGeneration(generation);
          await this.saveBaseline(key, remote.path, null, deleted);
        } catch (error) {
          if (error instanceof SyncApiError && error.status === 409) {
            if (this.app.vault.getAbstractFileByPath(displayPath) || await this.app.vault.adapter.exists(displayPath)) {
              throw new SyncPassStaleError();
            }
            conflicts.push({
              path: displayPath,
              reason: "server-changed-during-delete",
              localHash: null,
              serverHash: remote.sha256
            });
            continue;
          }
          throw error;
        }
        continue;
      }
      if (action.kind === "download") {
        if (!remote || remote.deleted || !remote.sha256) {
          conflicts.push({
            path: displayPath,
            reason: "server-content-unavailable",
            localHash: local?.version.sha256 ?? null,
            serverHash: null
          });
          continue;
        }
        try {
          const downloaded = await this.downloadVersion(remote);
          this.assertCurrentGeneration(generation);
          await this.assertLocalUnchanged(local, displayPath);
          this.assertCurrentGeneration(generation);
          const installPath = local?.version.path ?? remote.path;
          await this.installLocalFile(installPath, downloaded, local, generation);
          await this.saveBaseline(key, installPath, remote.sha256, remote);
        } catch (error) {
          if (error instanceof ChangedDuringSyncError) {
            conflicts.push({
              path: displayPath,
              reason: "local-file-changed-during-download",
              localHash: local?.version.sha256 ?? null,
              serverHash: remote.sha256
            });
            continue;
          }
          throw error;
        }
        continue;
      }
    }
    this.lastConflicts = conflicts;
  }
  async scanLocalFiles(generation) {
    const result = /* @__PURE__ */ new Map();
    for (const file of this.app.vault.getFiles()) {
      this.assertCurrentGeneration(generation);
      if (this.isExcluded(file.path)) continue;
      const filePath = file.path;
      const key = pathKey(filePath);
      if (result.has(key)) {
        throw new Error(tr(`Local paths differ only in case: ${filePath}`, `\uAE30\uAE30 \uACBD\uB85C \uB300\uC18C\uBB38\uC790 \uCDA9\uB3CC: ${filePath}`));
      }
      const bytes = await this.app.vault.readBinary(file);
      this.assertCurrentGeneration(generation);
      if (file.path !== filePath || this.app.vault.getAbstractFileByPath(filePath) !== file) {
        throw new SyncPassStaleError();
      }
      const hash = await sha256(bytes);
      this.assertCurrentGeneration(generation);
      if (file.path !== filePath || this.app.vault.getAbstractFileByPath(filePath) !== file) {
        throw new SyncPassStaleError();
      }
      result.set(key, {
        file,
        version: { path: filePath, sha256: hash }
      });
    }
    return result;
  }
  async readLocalSnapshot(local, generation) {
    const expectedPath = local.version.path;
    const current = this.app.vault.getAbstractFileByPath(expectedPath);
    if (local.file.path !== expectedPath || current !== local.file) {
      throw new SyncPassStaleError();
    }
    const bytes = await this.app.vault.readBinary(local.file);
    this.assertCurrentGeneration(generation);
    const hash = await sha256(bytes);
    this.assertCurrentGeneration(generation);
    if (local.file.path !== expectedPath || this.app.vault.getAbstractFileByPath(expectedPath) !== local.file || hash !== local.version.sha256) {
      throw new SyncPassStaleError();
    }
    return bytes;
  }
  async saveBaseline(key, filePath, baseHash, remote) {
    const previous = this.state.files[key];
    if (previous?.path === filePath && previous.baseHash === baseHash && previous.serverRevision === remote.revision && previous.serverDeleted === remote.deleted) return;
    this.state.files[key] = {
      path: filePath,
      baseHash,
      serverRevision: remote.revision,
      serverDeleted: remote.deleted
    };
    await this.persist();
  }
  async persist() {
    this.state.settings = { ...this.syncSettings, token: "" };
    await this.saveData(this.state);
  }
  async request(method, endpoint, body, headers = {}, connection = this.syncSettings) {
    const root = connection.serverUrl.trim().replace(/\/+$/, "");
    let parsed;
    try {
      parsed = new URL(root);
    } catch {
      throw new Error(tr("Enter a valid server URL.", "\uC62C\uBC14\uB978 \uC11C\uBC84 \uC8FC\uC18C\uB97C \uC785\uB825\uD558\uC138\uC694."));
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(tr("Invalid server URL", "\uC11C\uBC84 \uC8FC\uC18C \uC624\uB958"));
    const localHttp = parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !localHttp) {
      throw new Error(tr("Use HTTPS. HTTP is only supported on localhost.", "HTTPS \uC8FC\uC18C\uB97C \uC785\uB825\uD558\uC138\uC694. HTTP\uB294 localhost\uC5D0\uC11C\uB9CC \uD5C8\uC6A9\uB429\uB2C8\uB2E4."));
    }
    if (connection.token.trim().length < 32) {
      throw new Error(tr("Enter an API token with at least 32 characters.", "32\uC790 \uC774\uC0C1\uC778 API \uD1A0\uD070\uC744 \uC785\uB825\uD558\uC138\uC694."));
    }
    const response = await (0, import_obsidian.requestUrl)({
      url: `${root}${endpoint}`,
      method,
      headers: {
        authorization: `Bearer ${connection.token.trim()}`,
        ...headers
      },
      body,
      throw: false
    });
    if (response.status === 401) throw new SyncApiError(401, tr("Token rejected. Copy a fresh setup code from your server.", "\uD1A0\uD070\uC774 \uAC70\uC808\uB410\uC2B5\uB2C8\uB2E4. \uC11C\uBC84\uC5D0\uC11C \uC5F0\uACB0 \uCF54\uB4DC\uB97C \uB2E4\uC2DC \uBCF5\uC0AC\uD558\uC138\uC694."));
    if (response.status < 200 || response.status >= 300) {
      let message = tr(`Server request failed (${response.status})`, `\uC11C\uBC84 \uC694\uCCAD \uC2E4\uD328 (${response.status})`);
      try {
        const payload = response.json;
        if (payload?.message) message = `${payload.error ?? "ERROR"}: ${payload.message}`;
      } catch {
      }
      throw new SyncApiError(response.status, message);
    }
    return response;
  }
  async requestJson(method, endpoint, body, headers = {}) {
    const isJsonObject = body !== void 0 && typeof body === "object" && !(body instanceof ArrayBuffer);
    const requestBody = isJsonObject ? JSON.stringify(body) : body;
    const requestHeaders = { ...headers };
    if (isJsonObject && !requestHeaders["content-type"]) {
      requestHeaders["content-type"] = "application/json";
    }
    const response = await this.request(method, endpoint, requestBody, requestHeaders);
    return response.json;
  }
  async downloadVersion(remote) {
    if (!remote.sha256) throw new Error(tr(`Missing server file hash: ${remote.path}`, `\uC11C\uBC84 \uD574\uC2DC \uB204\uB77D: ${remote.path}`));
    const endpoint = `/v1/content?path=${encodeURIComponent(remote.path)}&revision=${encodeURIComponent(String(remote.revision))}`;
    const response = await this.request("GET", endpoint);
    const bytes = response.arrayBuffer;
    if (await sha256(bytes) !== remote.sha256) {
      throw new Error(tr(`Download verification failed: ${remote.path}`, `\uB2E4\uC6B4\uB85C\uB4DC \uAC80\uC99D \uC2E4\uD328: ${remote.path}`));
    }
    return bytes;
  }
  async assertLocalUnchanged(expected, filePath) {
    const current = this.app.vault.getAbstractFileByPath(filePath);
    if (!expected) {
      if (current) throw new ChangedDuringSyncError();
      return;
    }
    if (!(current instanceof import_obsidian.TFile) || current !== expected.file || expected.file.path !== filePath) {
      throw new ChangedDuringSyncError();
    }
    const hash = await sha256(await this.app.vault.readBinary(current));
    if (hash !== expected.version.sha256) throw new ChangedDuringSyncError();
  }
  internalRoot() {
    return `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }
  async localPathExists(filePath) {
    return Boolean(
      this.app.vault.getAbstractFileByPath(filePath) || await this.app.vault.adapter.exists(filePath)
    );
  }
  async restoreLocalFile(filePath, bytes, generation) {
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
        throw new Error(tr(`Restore verification failed: ${filePath}`, `\uBCF5\uAD6C \uAC80\uC99D \uC2E4\uD328: ${filePath}`));
      }
    } finally {
      this.pendingSyncCreatePaths.delete(key);
    }
  }
  async ensureFolder(folderPath, generation) {
    let current = "";
    for (const part of folderPath.split("/").filter(Boolean)) {
      this.assertCurrentGeneration(generation);
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof import_obsidian.TFolder) continue;
      if (existing) throw new Error(tr(`A file blocks this folder: ${current}`, `\uD3F4\uB354 \uACBD\uB85C\uC5D0 \uD30C\uC77C\uC774 \uC788\uC2B5\uB2C8\uB2E4: ${current}`));
      if (!await this.app.vault.adapter.exists(current)) {
        this.assertCurrentGeneration(generation);
        await this.app.vault.createFolder(current);
      }
    }
  }
  async backupLocalFile(expectedLocal, filePath, generation) {
    const { adapter } = this.app.vault;
    const original = await this.app.vault.readBinary(expectedLocal.file);
    this.assertCurrentGeneration(generation);
    if (await sha256(original) !== expectedLocal.version.sha256) {
      throw new ChangedDuringSyncError();
    }
    this.assertCurrentGeneration(generation);
    const backups = this.internalRoot() + "/backups";
    if (!await adapter.exists(backups)) {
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
      throw new Error(tr("Backup verification failed: ", "\uBC31\uC5C5 \uAC80\uC99D \uC2E4\uD328 \xB7 ") + filePath);
    }
    this.assertCurrentGeneration(generation);
    await this.assertLocalUnchanged(expectedLocal, filePath);
    this.assertCurrentGeneration(generation);
    return original;
  }
  async installLocalFile(filePath, bytes, expectedLocal, generation) {
    const parent = filePath.split("/").slice(0, -1).join("/");
    if (parent) await this.ensureFolder(parent, generation);
    this.assertCurrentGeneration(generation);
    const { vault } = this.app;
    const { adapter } = vault;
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
  summary() {
    return {
      status: this.statusText,
      time: this.state.lastSync ? new Date(this.state.lastSync).toLocaleString() : tr("Never", "\uAE30\uB85D \uC5C6\uC74C"),
      files: Object.values(this.state.files).filter((f) => !f.serverDeleted && !this.isExcluded(f.path)).length,
      pending: this.lastConflicts.length
    };
  }
  setStatus(text) {
    this.statusText = text;
    this.onStatus?.();
    this.statusItem?.setText(`FSync: ${text}`);
  }
  notifyNewConflicts() {
    const signature = this.lastConflicts.map((item) => `${item.path}:${item.localHash}:${item.serverHash}`).sort().join("|");
    if (signature === this.lastConflictSignature) return;
    this.lastConflictSignature = signature;
    const paths = this.lastConflicts.slice(0, 3).map((item) => item.path).join(", ");
    new import_obsidian.Notice(tr(`Review ${this.lastConflicts.length} pending items in FSync \xB7 ${paths}`, `FSync \uAC80\uD1A0 \uD544\uC694 ${this.lastConflicts.length}\uAC74 \xB7 ${paths}`));
  }
  async preview(item, target) {
    target.empty();
    const remote = item.remote;
    const file = this.app.vault.getAbstractFileByPath(item.path);
    const local = file instanceof import_obsidian.TFile ? file : null;
    const text = /\.(md|txt|json|csv|canvas|yaml|yml|css|js|ts)$/i.test(item.path);
    const limit = 256 * 1024;
    const panes = target.createDiv({ cls: "fsync-panes" });
    const texts = [];
    for (const side of ["local", "server"]) {
      const here = side === "local";
      const pane = panes.createDiv();
      const hash = here ? item.localHash : item.serverHash;
      const size = here ? local?.stat.size : remote?.size;
      pane.createEl("strong", { text: here ? tr("This device", "\uC774 \uAE30\uAE30") : tr("Server", "\uC11C\uBC84") + " \xB7 r" + remote?.revision });
      if (!hash || size == null) {
        pane.createEl("p", { text: tr("No copy", "\uC0AC\uBCF8 \uC5C6\uC74C") });
        texts.push(null);
        continue;
      }
      pane.createEl("small", { text: size.toLocaleString() + " B \xB7 SHA-256 " + hash.slice(0, 12) });
      if (!text || size > limit) {
        pane.createEl("p", { text: tr("Metadata only for attachments and files over 256 KiB.", "\uCCA8\uBD80\uD30C\uC77C\uACFC 256 KiB \uCD08\uACFC \uD30C\uC77C\uC740 \uC815\uBCF4\uB9CC \uD45C\uC2DC\uD569\uB2C8\uB2E4.") });
        texts.push(null);
        continue;
      }
      const bytes = here ? await this.app.vault.readBinary(local) : await this.downloadVersion(remote);
      if (await sha256(bytes) !== hash) throw new Error(tr("File changed. Sync again.", "\uD30C\uC77C\uC774 \uBCC0\uACBD\uB410\uC2B5\uB2C8\uB2E4. \uB2E4\uC2DC \uB3D9\uAE30\uD654\uD558\uC138\uC694."));
      texts.push(new TextDecoder().decode(bytes));
    }
    const lines = texts.map((value) => value?.split(/\r?\n/) ?? []);
    const boxes = Array.from(panes.children).map((pane, i) => {
      if (texts[i] === null) return;
      const pre = pane.createEl("pre");
      for (const [index2, line] of lines[i].slice(0, 500).entries()) {
        const changed = texts[1 - i] !== null && lines[1 - i][index2] !== line;
        pre.createDiv({ text: index2 + 1 + "  " + line, cls: changed ? "fsync-change" : "" });
      }
      if (lines[i].length > 500) pre.createDiv({ text: tr("Preview limited to 500 lines", "\uCC98\uC74C 500\uC904\uB9CC \uD45C\uC2DC") });
      return pre;
    });
    const index = lines[0].findIndex((line, i) => line !== lines[1][i]);
    if (index > 0 && index < 500) for (const box of boxes) {
      if (box) box.scrollTop = box.children[index]?.offsetTop ?? 0;
    }
  }
  showConflicts() {
    if (!this.lastConflicts.length) {
      new import_obsidian.Notice(tr("Nothing pending.", "\uBCF4\uB958 \uC911\uC778 \uD56D\uBAA9\uC774 \uC5C6\uC2B5\uB2C8\uB2E4."));
      return;
    }
    const modal = new import_obsidian.Modal(this.app);
    modal.setTitle(tr("Review conflicts and deletions", "\uCDA9\uB3CC \uBC0F \uC0AD\uC81C \uAC80\uD1A0"));
    modal.contentEl.createEl("p", { text: tr("The chosen version replaces the other copy. Approve deletions individually.", "\uC120\uD0DD\uD55C \uBC84\uC804\uC73C\uB85C \uBC18\uB300\uCABD \uD30C\uC77C\uC744 \uAD50\uCCB4\uD569\uB2C8\uB2E4. \uC0AD\uC81C\uB294 \uD30C\uC77C\uBCC4\uB85C \uC2B9\uC778\uD558\uC138\uC694.") });
    const reasons = {
      "both-sides-changed": tr("Both copies changed", "\uC591\uCABD\uC5D0\uC11C \uC218\uC815\uB428"),
      "initial-content-mismatch": tr("Different versions on first sync", "\uCCAB \uC5F0\uACB0\uC5D0\uC11C \uB0B4\uC6A9\uC774 \uB2E4\uB984"),
      "server-entry-missing": tr("Missing server entry", "\uC11C\uBC84 \uD56D\uBAA9 \uB204\uB77D"),
      "local-file-vs-server-deletion": tr("Deleted on server", "\uC11C\uBC84\uC5D0\uC11C \uC0AD\uC81C\uB428"),
      "server-deleted-local-file": tr("Deleted on server", "\uC11C\uBC84\uC5D0\uC11C \uC0AD\uC81C\uB428"),
      "delete-local": tr("Pending local deletion", "\uAE30\uAE30 \uC0AD\uC81C \uBCF4\uB958"),
      "delete-remote": tr("Pending server deletion", "\uC11C\uBC84 \uC0AD\uC81C \uBCF4\uB958"),
      "local-trash-failed": tr("Could not move to trash", "\uD734\uC9C0\uD1B5 \uC774\uB3D9 \uC2E4\uD328")
    };
    modal.modalEl.addClass("fsync-review");
    const missing = this.lastConflicts.filter(
      (item) => item.reason === "server-entry-missing" && item.localHash && item.signature
    );
    if (missing.length > 1) {
      new import_obsidian.Setting(modal.contentEl).setName(tr(`Upload ${missing.length} missing files`, `\uC11C\uBC84\uC5D0 \uC5C6\uB294 \uD30C\uC77C ${missing.length}\uAC1C \uC5C5\uB85C\uB4DC`)).setDesc(tr(
        "Only files still absent from the server are uploaded. Existing server files are preserved.",
        "\uC11C\uBC84\uC5D0 \uC5EC\uC804\uD788 \uC5C6\uB294 \uD30C\uC77C\uB9CC \uC5C5\uB85C\uB4DC\uD569\uB2C8\uB2E4. \uC11C\uBC84\uC758 \uAE30\uC874 \uD30C\uC77C\uC740 \uC720\uC9C0\uB429\uB2C8\uB2E4."
      )).addButton((button) => button.setWarning().setButtonText(tr("Review batch", "\uC77C\uAD04 \uC5C5\uB85C\uB4DC \uAC80\uD1A0")).onClick(() => {
        const confirm = new import_obsidian.Modal(this.app);
        confirm.setTitle(tr("Upload missing files?", "\uB204\uB77D \uD30C\uC77C\uC744 \uC5C5\uB85C\uB4DC\uD560\uAE4C\uC694?"));
        confirm.contentEl.createEl("p", { text: tr(
          `Upload ${missing.length} local files to the server. Changed files will be skipped.`,
          `\uB85C\uCEEC \uD30C\uC77C ${missing.length}\uAC1C\uB97C \uC11C\uBC84\uC5D0 \uC5C5\uB85C\uB4DC\uD569\uB2C8\uB2E4. \uBCC0\uACBD\uB41C \uD30C\uC77C\uC740 \uAC74\uB108\uB701\uB2C8\uB2E4.`
        ) });
        new import_obsidian.Setting(confirm.contentEl).addButton((cancel) => cancel.setButtonText(tr("Cancel", "\uCDE8\uC18C")).onClick(() => confirm.close())).addButton((accept) => accept.setWarning().setButtonText(tr("Upload", "\uC5C5\uB85C\uB4DC")).onClick(async () => {
          confirm.close();
          if (this.syncing || missing.some((item) => !this.lastConflicts.includes(item))) {
            new import_obsidian.Notice(tr("Reopen the review.", "\uAC80\uD1A0 \uCC3D\uC744 \uB2E4\uC2DC \uC5F4\uC5B4 \uC8FC\uC138\uC694."));
            return;
          }
          modal.close();
          this.batchDecisions = new Map(missing.map((item) => [item.signature, "upload"]));
          try {
            await this.runSync(true);
          } finally {
            this.batchDecisions = void 0;
          }
        }));
        confirm.open();
      }));
    }
    for (const item of this.lastConflicts) {
      const row = new import_obsidian.Setting(modal.contentEl).setName(item.path).setDesc(reasons[item.reason] ?? tr(item.reason.replace(/-/g, " "), "\uB2E4\uC2DC \uB3D9\uAE30\uD654\uD558\uC138\uC694 \xB7 " + item.reason));
      if (!item.signature) continue;
      const detail = modal.contentEl.createDiv();
      row.addButton((b) => b.setButtonText(tr("Compare", "\uBE44\uAD50")).onClick(async () => {
        if (detail.childElementCount) {
          detail.empty();
          return;
        }
        if (!this.lastConflicts.includes(item)) {
          new import_obsidian.Notice(tr("Reopen the review.", "\uAC80\uD1A0 \uCC3D\uC744 \uB2E4\uC2DC \uC5F4\uC5B4 \uC8FC\uC138\uC694."));
          return;
        }
        b.setDisabled(true);
        try {
          await this.preview(item, detail);
        } catch (error) {
          detail.empty();
          new import_obsidian.Notice(String(error));
        } finally {
          b.setDisabled(false);
        }
      }));
      const choose = (kind, text) => row.addButton((b) => b.setButtonText(text).onClick(async () => {
        if (this.syncing || !this.lastConflicts.includes(item)) {
          new import_obsidian.Notice(tr("Reopen the review.", "\uAC80\uD1A0 \uCC3D\uC744 \uB2E4\uC2DC \uC5F4\uC5B4 \uC8FC\uC138\uC694."));
          return;
        }
        const confirm = new import_obsidian.Modal(this.app);
        confirm.setTitle(text);
        confirm.contentEl.createEl("p", { text: item.path });
        confirm.contentEl.createEl("p", { text: kind === "upload" ? tr("Replace the server copy with this device\u2019s version?", "\uAE30\uAE30 \uBC84\uC804\uC73C\uB85C \uC11C\uBC84 \uC0AC\uBCF8\uC744 \uAD50\uCCB4\uD560\uAE4C\uC694?") : kind === "download" ? tr("Use the server copy on this device?", "\uC774 \uAE30\uAE30\uC5D0 \uC11C\uBC84 \uBC84\uC804\uC744 \uC801\uC6A9\uD560\uAE4C\uC694?") : tr("Approve this deletion?", "\uC774 \uC0AD\uC81C\uB97C \uC2B9\uC778\uD560\uAE4C\uC694?") });
        new import_obsidian.Setting(confirm.contentEl).addButton((cancel) => cancel.setButtonText(tr("Cancel", "\uCDE8\uC18C")).onClick(() => confirm.close())).addButton((ok) => ok.setWarning().setButtonText(text).onClick(async () => {
          confirm.close();
          if (this.syncing || !this.lastConflicts.includes(item)) {
            new import_obsidian.Notice(tr("Reopen the review.", "\uAC80\uD1A0 \uCC3D\uC744 \uB2E4\uC2DC \uC5F4\uC5B4 \uC8FC\uC138\uC694."));
            return;
          }
          modal.close();
          this.decision = { signature: item.signature, kind };
          try {
            await this.runSync(true);
          } finally {
            this.decision = void 0;
          }
        }));
        confirm.open();
      }));
      if (item.deletion) {
        choose(item.deletion, item.deletion === "delete-local" ? tr("Trash local", "\uAE30\uAE30\uC5D0\uC11C \uC0AD\uC81C") : tr("Delete on server", "\uC11C\uBC84\uC5D0\uC11C \uC0AD\uC81C"));
      } else {
        if (item.localHash) choose("upload", tr("Use local", "\uAE30\uAE30 \uBC84\uC804 \uC0AC\uC6A9"));
        if (item.serverHash) choose("download", tr("Use server", "\uC11C\uBC84 \uBC84\uC804 \uC0AC\uC6A9"));
      }
    }
    modal.open();
  }
  async recover() {
    const { adapter } = this.app.vault;
    const modal = new import_obsidian.Modal(this.app);
    modal.setTitle(tr("Recover a backup copy", "\uBC31\uC5C5 \uC0AC\uBCF8 \uBCF5\uC6D0"));
    const root = this.internalRoot() + "/backups";
    const list = async (dir) => {
      const { files, folders } = await adapter.list(dir);
      for (const path of files) {
        const [stamp, ...parts] = path.slice(root.length + 1).split("/");
        if (!parts.length || parts.some((p) => !p || p.startsWith(".") || p.includes("\\"))) continue;
        new import_obsidian.Setting(modal.contentEl).setName(parts.join("/")).setDesc(new Date(Number(stamp.split("-")[0])).toLocaleString()).addButton((b) => b.setButtonText(tr("Create copy", "\uC0AC\uBCF8 \uB9CC\uB4E4\uAE30")).onClick(async () => {
          try {
            const data = await adapter.readBinary(path);
            const target = "FSync-Recovered/" + createId() + "/" + parts.join("/");
            await this.installLocalFile(target, data, null, this.lifecycleGeneration);
            modal.close();
            new import_obsidian.Notice(target);
          } catch (error) {
            this.reportSyncError(error);
          }
        }));
      }
      for (const folder of folders.sort().reverse()) await list(folder);
    };
    try {
      if (await adapter.exists(root)) await list(root);
      if (!modal.contentEl.childElementCount) new import_obsidian.Notice(tr("No backups", "\uBC31\uC5C5 \uC5C6\uC74C"));
      else modal.open();
    } catch (error) {
      this.reportSyncError(error);
    }
  }
  async testConnection(settings) {
    const response = await this.request("GET", "/v1/manifest", void 0, {}, settings);
    const result = response.json;
    if (!Array.isArray(result?.files) || !Number.isSafeInteger(result.cursor)) {
      throw new Error(tr("This address did not return an FSync manifest. Check the server URL.", "FSync \uD30C\uC77C \uBAA9\uB85D\uC744 \uBC1B\uC9C0 \uBABB\uD588\uC2B5\uB2C8\uB2E4. \uC11C\uBC84 \uC8FC\uC18C\uB97C \uD655\uC778\uD558\uC138\uC694."));
    }
    return result.files.filter((file) => !file.deleted).length;
  }
  async syncNow() {
    await this.runSync(true);
  }
  async storeSettings() {
    const id = "fsync-" + this.state.deviceId;
    this.app.secretStorage.setSecret(id, this.syncSettings.token);
    if ((this.app.secretStorage.getSecret(id) ?? "") !== this.syncSettings.token) throw new Error(tr("Keychain write failed", "\uD0A4\uCCB4\uC778 \uC800\uC7A5 \uC2E4\uD328"));
    await this.persist();
  }
  async saveSettings() {
    await this.storeSettings();
    if (this.ready && this.syncSettings.autoSync && this.isConfigured()) {
      this.startRemotePolling();
      this.scheduleSync(LOCAL_SYNC_DEBOUNCE_MS);
    } else {
      this.cancelAutoWork();
      this.setStatus(this.syncSettings.autoSync ? tr("Setup required", "\uC124\uC815 \uD544\uC694") : tr("Automatic sync off", "\uC790\uB3D9 \uB3D9\uAE30\uD654 \uAEBC\uC9D0"));
    }
  }
  getSettings() {
    return { ...this.syncSettings };
  }
  updateSettings(settings) {
    const serverChanged = this.syncSettings.serverUrl.trim() !== settings.serverUrl.trim();
    const tokenChanged = this.syncSettings.token !== settings.token;
    const autoSyncDisabled = this.syncSettings.autoSync && !settings.autoSync;
    const scopeChanged = this.syncSettings.folders !== settings.folders;
    if (serverChanged) this.state.lastSync = void 0;
    if (serverChanged || tokenChanged || autoSyncDisabled || scopeChanged || settings.seconds !== this.syncSettings.seconds) {
      this.cancelAutoWork(serverChanged);
    }
    this.syncSettings = { ...settings };
    this.refreshFolders();
    this.remotePoller?.setIntervalMs(this.interval());
  }
};
var SyncSettingTab = class extends import_obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  hide() {
    this.plugin.onStatus = void 0;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    const panel = containerEl.createDiv({ cls: "fsync-summary" });
    this.plugin.onStatus = () => {
      const info = this.plugin.summary();
      panel.empty();
      for (const [name, value] of [
        [tr("Status", "\uC0C1\uD0DC"), info.status],
        [tr("Last scan", "\uB9C8\uC9C0\uB9C9 \uB3D9\uAE30\uD654 \uAC80\uC0AC"), info.time],
        [tr("Tracked files", "\uB3D9\uAE30\uD654 \uAE30\uB85D \uD30C\uC77C"), info.files],
        [tr("Pending", "\uAC80\uD1A0 \uB300\uAE30"), info.pending]
      ]) {
        const cell = panel.createDiv();
        cell.createEl("small", { text: String(name) });
        cell.createEl("strong", { text: String(value) });
      }
    };
    this.plugin.onStatus();
    new import_obsidian.Setting(containerEl).setName(tr("Connection", "\uC11C\uBC84 \uC5F0\uACB0")).setHeading();
    const settings = this.plugin.getSettings();
    const connected = Boolean(settings.token && settings.serverUrl);
    const status = containerEl.createEl("p", { text: connected ? tr("Saved server \xB7 ", "\uC800\uC7A5\uB41C \uC11C\uBC84 \xB7 ") + settings.serverUrl : tr("Run node setup.mjs in the server folder, then paste the private setup code here.", "\uC11C\uBC84\uC5D0\uC11C node setup.mjs\uB97C \uC2E4\uD589\uD558\uACE0 \uC5F0\uACB0 \uCF54\uB4DC\uB97C \uBD99\uC5EC \uB123\uC73C\uC138\uC694.") });
    let urlField;
    let tokenField;
    new import_obsidian.Setting(containerEl).setName(tr("Setup code", "\uC5F0\uACB0 \uCF54\uB4DC")).setDesc(tr("Includes your API token. Only use a code from your own server.", "\uD1A0\uD070\uC774 \uD3EC\uD568\uB418\uC5B4 \uC788\uC2B5\uB2C8\uB2E4. \uBCF8\uC778 \uC11C\uBC84\uC5D0\uC11C \uBC1B\uC740 \uCF54\uB4DC\uB9CC \uC0AC\uC6A9\uD558\uC138\uC694.")).addText((t) => {
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "off";
      t.setPlaceholder(tr("Paste code", "\uCF54\uB4DC \uBD99\uC5EC\uB123\uAE30")).onChange((value) => {
        if (!value) return;
        try {
          const draft = parseSetupCode(value);
          settings.serverUrl = urlField.value = draft.serverUrl;
          settings.token = draft.token;
          tokenField.value = "";
          tokenField.placeholder = tr("Imported", "\uAC00\uC838\uC634");
          t.inputEl.value = "";
          status.setText(tr("Check the address before connecting \xB7 ", "\uC5F0\uACB0 \uC804 \uC8FC\uC18C \uD655\uC778 \xB7 ") + settings.serverUrl);
        } catch {
          status.setText(tr("Paste the entire setup code or enter the URL and token manually.", "\uC5F0\uACB0 \uCF54\uB4DC \uC804\uCCB4\uB97C \uBD99\uC5EC \uB123\uAC70\uB098 \uC8FC\uC18C\uC640 \uD1A0\uD070\uC744 \uC9C1\uC811 \uC785\uB825\uD558\uC138\uC694."));
        }
      });
    });
    new import_obsidian.Setting(containerEl).setName(tr("Server URL", "\uC11C\uBC84 \uC8FC\uC18C")).setDesc(tr("Your server can read all synced files. Check this address carefully.", "\uC11C\uBC84\uC5D0\uC11C \uB3D9\uAE30\uD654\uB41C \uD30C\uC77C\uC744 \uC77D\uC744 \uC218 \uC788\uC2B5\uB2C8\uB2E4. \uC8FC\uC18C\uB97C \uD655\uC778\uD558\uC138\uC694.")).addText((t) => {
      urlField = t.inputEl;
      t.setPlaceholder("https://sync.example.org").setValue(settings.serverUrl).onChange((value) => {
        settings.serverUrl = value.trim();
        settings.token = tokenField.value = "";
        tokenField.placeholder = tr("Enter token", "\uD1A0\uD070 \uC785\uB825");
      });
    });
    new import_obsidian.Setting(containerEl).setName(tr("API token", "API \uD1A0\uD070")).setDesc(tr("Stored in Obsidian Keychain.", "Obsidian \uD0A4\uCCB4\uC778\uC5D0 \uC800\uC7A5\uB429\uB2C8\uB2E4.")).addText((t) => {
      tokenField = t.inputEl;
      tokenField.type = "password";
      tokenField.autocomplete = "off";
      t.setPlaceholder(connected ? tr("Saved", "\uC800\uC7A5\uB428") : tr("Enter token", "\uD1A0\uD070 \uC785\uB825")).onChange((value) => {
        settings.token = value.trim();
      });
    });
    new import_obsidian.Setting(containerEl).setName(tr("Sync preferences", "\uB3D9\uAE30\uD654 \uC635\uC158")).setHeading();
    new import_obsidian.Setting(containerEl).setName(tr("Check server every", "\uC11C\uBC84 \uD655\uC778 \uC8FC\uAE30")).setDesc(tr("While the app is visible. Local changes sync after about one second.", "\uC571\uC774 \uD654\uBA74\uC5D0 \uBCF4\uC77C \uB54C \uC801\uC6A9\uB429\uB2C8\uB2E4. \uAE30\uAE30 \uBCC0\uACBD\uC740 \uC57D 1\uCD08 \uB4A4 \uB3D9\uAE30\uD654\uD569\uB2C8\uB2E4.")).addDropdown((d) => {
      for (const n of [2, 5, 15, 30, 60]) d.addOption(String(n), n + tr(" seconds", "\uCD08"));
      d.setValue(String(settings.seconds ?? 5)).onChange((v) => {
        settings.seconds = Number(v);
      });
    });
    new import_obsidian.Setting(containerEl).setName(tr("Excluded folders", "\uC81C\uC678 \uD3F4\uB354")).setDesc(tr("One vault-relative path per line. Existing copies stay in place. Re-including resumes sync.", "\uBCFC\uD2B8 \uAE30\uC900 \uACBD\uB85C\uB97C \uD55C \uC904\uC5D0 \uD558\uB098\uC529 \uC785\uB825\uD558\uC138\uC694. \uAE30\uC874 \uC0AC\uBCF8\uC740 \uB0A8\uACE0 \uC81C\uC678 \uD574\uC81C \uC2DC \uB3D9\uAE30\uD654\uAC00 \uC7AC\uAC1C\uB429\uB2C8\uB2E4.")).addTextArea((t) => t.setPlaceholder("Private\nProjects/Drafts").setValue(settings.folders ?? "").onChange((v) => {
      settings.folders = v;
    }));
    new import_obsidian.Setting(containerEl).setName(tr("Automatic sync", "\uC790\uB3D9 \uB3D9\uAE30\uD654")).setDesc(tr("Leave off to check the connection before syncing your vault.", "\uCCAB \uB3D9\uAE30\uD654 \uC804\uC5D0 \uC5F0\uACB0\uB9CC \uD655\uC778\uD558\uB824\uBA74 \uAEBC \uB450\uC138\uC694.")).addToggle((t) => t.setValue(settings.autoSync).onChange((value) => {
      settings.autoSync = value;
    }));
    new import_obsidian.Setting(containerEl).addButton((b) => b.setCta().setButtonText(tr("Test and save", "\uC5F0\uACB0 \uD655\uC778 \uD6C4 \uC800\uC7A5")).onClick(async () => {
      const draft = { ...settings };
      b.setDisabled(true);
      status.setText(tr("Checking connection\u2026", "\uC5F0\uACB0 \uD655\uC778 \uC911\u2026"));
      try {
        const count = await this.plugin.testConnection(draft);
        if (JSON.stringify(draft) !== JSON.stringify(settings) || !status.isConnected) return;
        this.plugin.updateSettings(draft);
        await this.plugin.saveSettings();
        this.display();
        new import_obsidian.Notice(tr("Connected \xB7 ", "\uC5F0\uACB0 \uC131\uACF5 \xB7 \uC11C\uBC84 \uD30C\uC77C ") + count + tr(" server files. ", "\uAC1C. ") + (draft.autoSync ? tr("Automatic sync enabled.", "\uC790\uB3D9 \uB3D9\uAE30\uD654\uB97C \uCF30\uC2B5\uB2C8\uB2E4.") : tr("Select Sync now when ready.", "\uC900\uBE44\uB418\uBA74 \uC9C0\uAE08 \uB3D9\uAE30\uD654\uB97C \uB204\uB974\uC138\uC694.")));
      } catch (error) {
        status.setText(error instanceof Error ? error.message : tr("Check your server address and token.", "\uC11C\uBC84 \uC8FC\uC18C\uC640 \uD1A0\uD070\uC744 \uD655\uC778\uD558\uC138\uC694."));
      } finally {
        b.setDisabled(false);
      }
    })).addButton((b) => b.setButtonText(tr("Sync now", "\uC9C0\uAE08 \uB3D9\uAE30\uD654")).setDisabled(!connected).onClick(async () => {
      if (JSON.stringify(settings) !== JSON.stringify(this.plugin.getSettings())) {
        new import_obsidian.Notice(tr("Test and save your changes first.", "\uBA3C\uC800 \uC5F0\uACB0\uC744 \uD655\uC778\uD558\uACE0 \uC800\uC7A5\uD558\uC138\uC694."));
        return;
      }
      await this.plugin.syncNow();
    }));
    if (connected && settings.autoSync) {
      new import_obsidian.Setting(containerEl).setName(tr("Pause without connecting", "\uC5F0\uACB0 \uC5C6\uC774 \uC77C\uC2DC \uC815\uC9C0")).addButton((b) => b.setButtonText(tr("Pause sync", "\uB3D9\uAE30\uD654 \uC77C\uC2DC \uC815\uC9C0")).onClick(async () => {
        this.plugin.updateSettings({ ...this.plugin.getSettings(), autoSync: false });
        await this.plugin.saveSettings();
        this.display();
      }));
    }
    new import_obsidian.Setting(containerEl).setName(tr("Review and recovery", "\uAC80\uD1A0 \uBC0F \uBCF5\uAD6C")).addButton((b) => b.setButtonText(tr("Review", "\uAC80\uD1A0")).onClick(() => this.plugin.showConflicts())).addButton((b) => b.setButtonText(tr("Backups", "\uBC31\uC5C5")).onClick(() => this.plugin.recover()));
  }
};
