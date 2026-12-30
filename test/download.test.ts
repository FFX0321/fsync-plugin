import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

class TFile {
  path = "note.md";
  name = this.path;
}

// Load the real plugin with a minimal Obsidian host. Hidden paths have no TFile.
const bundle = buildSync({
  entryPoints: ["main.ts"], bundle: true, external: ["obsidian"], format: "cjs", write: false,
}).outputFiles[0].text;
const host = { TFile, Plugin: class {}, PluginSettingTab: class {} };
const Sync = new Function("require", "module", bundle + "\nreturn module.exports.default;")(
  () => host, { exports: {} },
);

function fixture() {
  const plugin = new Sync();
  plugin.unloaded = false;
  plugin.lifecycleGeneration = 0;
  const file = new TFile();
  const hidden = new Map<string, ArrayBuffer>();
  const bytes = (s: string) => new TextEncoder().encode(s).buffer;
  let live = bytes("old");
  const adapter = {
    exists: async (p: string) => hidden.has(p),
    mkdir: async () => {},
    writeBinary: async (p: string, data: ArrayBuffer) => hidden.set(p, data),
    readBinary: async (p: string) => hidden.get(p),
  };
  plugin.manifest = { id: "fsync" };
  plugin.app = { vault: {
    configDir: ".obsidian", adapter,
    getAbstractFileByPath: (p: string) => p === file.path ? file : null,
    readBinary: async () => live,
    modifyBinary: async (f: TFile, data: ArrayBuffer) => { assert.equal(f, file); live = data; },
    createBinary: async (p: string, data: ArrayBuffer) => {
      assert.equal(p, "new.md");
      live = data;
      return new TFile();
    },
  }};
  const version = { path: file.path, sha256: "cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4" };
  return { plugin, local: { file, version }, bytes, hidden, adapter, read: () => live };
}

test("new download goes directly to a visible vault path", async () => {
  const { plugin, bytes, read, hidden } = fixture();
  await plugin.installLocalFile("new.md", bytes("new"), null, 0);
  assert.deepEqual(read(), bytes("new"));
  assert.equal(hidden.size, 0);
});

test("update keeps an independently verified backup outside the index", async () => {
  const { plugin, bytes, read, hidden, local } = fixture();
  await plugin.installLocalFile("note.md", bytes("new"), local, 0);
  assert.deepEqual(read(), bytes("new"));
  assert.deepEqual([...hidden.values()], [bytes("old")]);
});

test("a failed backup never replaces the live file", async () => {
  const { plugin, bytes, read, adapter, local } = fixture();
  adapter.readBinary = async () => bytes("corrupt");
  await assert.rejects(plugin.installLocalFile("note.md", bytes("new"), local, 0), /Backup verification failed/);
  assert.deepEqual(read(), bytes("old"));
});

test("a cancelled download never replaces the live file after backup I/O", async () => {
  const { plugin, bytes, read, adapter, local } = fixture();
  const writeBackup = adapter.writeBinary;
  adapter.writeBinary = async (path: string, data: ArrayBuffer) => {
    const result = await writeBackup(path, data);
    plugin.lifecycleGeneration++;
    return result;
  };

  await assert.rejects(plugin.installLocalFile("note.md", bytes("new"), local, 0));
  assert.deepEqual(read(), bytes("old"));
});

test("an unindexed file on disk blocks remote deletion", async () => {
  const { plugin, hidden, bytes } = fixture();
  plugin.lifecycleGeneration = 0;
  hidden.set("note.md", bytes("old"));
  plugin.ready = true;
  plugin.syncSettings = { serverUrl: "https://example.org", token: "a".repeat(32) };
  plugin.app.vault.getFiles = () => [];
  plugin.app.vault.getAbstractFileByPath = () => null;
  plugin.state.files["note.md"] = { path: "note.md", baseHash: "old", serverRevision: 1, serverDeleted: false };
  plugin.requestJson = async (method: string) => {
    assert.equal(method, "GET");
    return { cursor: 0, files: [{ path: "note.md", revision: 1, sha256: "old", deleted: false }] };
  };
  await plugin.performSync(0);
  assert.equal(plugin.lastConflicts.length, 1);
});
