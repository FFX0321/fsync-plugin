import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildSync } from "esbuild";

class TFile {
  name = "";
  constructor(public path: string) {
    this.name = path.split("/").pop() ?? path;
  }
}

class TFolder {}

const bundle = buildSync({
  entryPoints: ["main.ts"],
  bundle: true,
  external: ["obsidian"],
  format: "cjs",
  write: false,
}).outputFiles[0].text;
const host = { TFile, TFolder, Plugin: class {}, PluginSettingTab: class {} };
const Sync = new Function("require", "module", bundle + "\nreturn module.exports.default;")(
  () => host,
  { exports: {} },
);

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

function fixture(path: string, content: string, remoteFiles: object[] = []) {
  const plugin = new Sync();
  const file = new TFile(path);
  let contents = bytes(content);
  let fileExists = true;
  let readCount = 0;
  let trashCallCount = 0;
  const backupFiles = new Map<string, ArrayBuffer>();
  const trashedFiles = new Map<string, ArrayBuffer>();
  const directories = new Set<string>();
  const moveToTrash = (target: TFile, data = contents) => {
    trashedFiles.set(target.path, data);
    fileExists = false;
  };
  let trashHandler = async (target: TFile) => {
    moveToTrash(target);
    return true;
  };
  const requests: Array<{ method: string; endpoint: string; headers?: Record<string, string> }> = [];
  plugin.ready = true;
  plugin.hasCompletedSync = true;
  plugin.unloaded = false;
  plugin.lifecycleGeneration = 0;
  plugin.manifest = { id: "fsync" };
  plugin.syncSettings = { serverUrl: "https://example.org", token: "t".repeat(32), autoSync: false };
  plugin.saveData = async () => {};
  plugin.app = {
    vault: {
      configDir: ".obsidian",
      getFiles: () => fileExists ? [file] : [],
      getAbstractFileByPath: (candidate: string) =>
        fileExists && candidate === file.path ? file : null,
      readBinary: async () => {
        readCount++;
        return contents;
      },
      adapter: {
        exists: async (candidate: string) =>
          directories.has(candidate) || backupFiles.has(candidate),
        mkdir: async (directory: string) => { directories.add(directory); },
        writeBinary: async (candidate: string, data: ArrayBuffer) => {
          backupFiles.set(candidate, data);
        },
        readBinary: async (candidate: string) => backupFiles.get(candidate),
      },
    },
    fileManager: { trashFile: async (target: TFile) => {
        assert.equal(target, file);
        trashCallCount++;
        return trashHandler(target);
      }},
  };
  plugin.requestJson = async (
    method: string,
    endpoint: string,
    _body?: ArrayBuffer,
    headers?: Record<string, string>,
  ) => {
    requests.push({ method, endpoint, headers });
    if (endpoint === "/v1/manifest") return { cursor: 0, files: remoteFiles };
    if (method === "PUT") {
      const filePath = decodeURIComponent(endpoint.split("path=")[1]);
      const previous = (remoteFiles as Array<{ path: string; revision: number }>)
        .find((entry) => entry.path === filePath);
      return {
        path: filePath,
        revision: (previous?.revision ?? 0) + 1,
        sha256: "uploaded",
        deleted: false,
      };
    }
    throw new Error(`Unexpected request: ${method} ${endpoint}`);
  };
  return {
    plugin,
    file,
    requests,
    setContent: (text: string) => { contents = bytes(text); },
    readCount: () => readCount,
    isFilePresent: () => fileExists,
    trashCallCount: () => trashCallCount,
    backupFiles,
    trashedFiles,
    moveToTrash,
    setTrashHandler: (handler: (target: TFile) => Promise<boolean>) => { trashHandler = handler; },
  };
}

function tombstone(path: string, revision = 5) {
  return {
    path,
    revision,
    sha256: null,
    deleted: true,
    size: 0,
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
}

function setDeletedBaseline(plugin: any, path: string, revision = 5): void {
  plugin.state.files[path.toLowerCase()] = {
    path,
    baseHash: null,
    serverRevision: revision,
    serverDeleted: true,
  };
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("Obsidian local trash paths are excluded from sync", () => {
  const { plugin } = fixture("note.md", "content");
  assert.equal(plugin.isExcluded(".trash/note.md"), true);
});

test("a new note renamed before sync uploads only its final path", async () => {
  const { plugin, file, requests } = fixture("무제.md", "test note");
  file.path = "테스트.md";
  file.name = "테스트.md";

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.endpoint), [
    "/v1/manifest",
    "/v1/files?path=%ED%85%8C%EC%8A%A4%ED%8A%B8.md",
  ]);
  assert.equal(plugin.lastConflicts.length, 0);
});

test("a rename during local snapshot validation aborts the stale upload pass", async () => {
  const { plugin, file, requests, readCount } = fixture("무제.md", "test note");
  const readBinary = plugin.app.vault.readBinary;
  plugin.app.vault.readBinary = async (target: TFile) => {
    const content = await readBinary(target);
    if (readCount() === 2) {
      file.path = "테스트.md";
      file.name = "테스트.md";
    }
    return content;
  };

  await assert.rejects(plugin.performSync(0));
  assert.deepEqual(requests.map((request) => request.method), ["GET"]);

  await plugin.performSync(0);
  assert.equal(requests[2].endpoint, "/v1/files?path=%ED%85%8C%EC%8A%A4%ED%8A%B8.md");
});

test("content changed after scanning is retried instead of uploading a stale snapshot", async () => {
  const { plugin, requests, readCount, setContent } = fixture("무제.md", "first draft");
  const readBinary = plugin.app.vault.readBinary;
  plugin.app.vault.readBinary = async (target: TFile) => {
    if (readCount() === 1) setContent("final draft");
    return readBinary(target);
  };

  await assert.rejects(plugin.performSync(0));
  assert.deepEqual(requests.map((request) => request.method), ["GET"]);

  await plugin.performSync(0);
  assert.equal(requests[2].endpoint, "/v1/files?path=%EB%AC%B4%EC%A0%9C.md");
});

test("a fresh blank note at a tombstoned name waits through a delayed rename without a conflict", async () => {
  const { plugin, file, requests } = fixture("무제.md", "", [tombstone("무제.md")]);
  setDeletedBaseline(plugin, "무제.md");
  plugin.onVaultCreate(file);
  plugin.freshCreations.get("무제.md").createdAt = performance.now() - 1500;

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 0);

  file.path = "sync-test-2026-12-26-1359.md";
  file.name = file.path;
  plugin.onVaultRename(file, "무제.md");
  await plugin.performSync(0);

  assert.equal(plugin.lastConflicts.length, 0);
  assert.equal(requests[2].endpoint, "/v1/files?path=sync-test-2026-12-26-1359.md");
  assert.equal(plugin.freshCreations.size, 0);
});

test("an explicit same-path recreation revives a tombstone with its current CAS revision", async () => {
  const { plugin, file, requests } = fixture("note.md", "new note", [tombstone("note.md", 8)]);
  setDeletedBaseline(plugin, "note.md", 8);
  plugin.onVaultCreate(file);
  plugin.freshCreations.get("note.md").createdAt = performance.now() - 4000;

  await plugin.performSync(0);

  assert.equal(requests[1].method, "PUT");
  assert.equal(requests[1].endpoint, "/v1/files?path=note.md");
  assert.equal(requests[1].headers?.["x-base-revision"], "8");
  assert.equal(plugin.lastConflicts.length, 0);
  assert.equal(plugin.freshCreations.size, 0);
});

test("create events before the first successful sync cannot authorize tombstone revival", async () => {
  const { plugin, file, requests } = fixture("note.md", "preexisting local note", [tombstone("note.md", 8)]);
  plugin.hasCompletedSync = false;
  setDeletedBaseline(plugin, "note.md", 8);
  plugin.onVaultCreate(file);

  await plugin.performSync(0);

  assert.equal(plugin.freshCreations.size, 0);
  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "server-deleted-local-file");
});

test("a previously reported conflict is not cleared by a later fresh-create marker", async () => {
  const { plugin, file, requests } = fixture("note.md", "new note", [tombstone("note.md", 8)]);
  setDeletedBaseline(plugin, "note.md", 8);
  plugin.lastConflicts = [{
    path: "note.md",
    reason: "server-deleted-local-file",
    localHash: "old local content",
    serverHash: null,
  }];
  plugin.onVaultCreate(file);
  plugin.freshCreations.get("note.md").createdAt = performance.now() - 4000;

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "server-deleted-local-file");
});

test("a local edit against a server deletion remains a conflict without fresh-create intent", async () => {
  const { plugin, requests } = fixture("note.md", "edited local note", [tombstone("note.md", 8)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: "old local content",
    serverRevision: 7,
    serverDeleted: false,
  };

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "server-deleted-local-file");
});

test("a fresh create cannot revive a tombstone newer than the known baseline", async () => {
  const { plugin, file, requests } = fixture("note.md", "new note", [tombstone("note.md", 9)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: "old content",
    serverRevision: 8,
    serverDeleted: false,
  };
  plugin.onVaultCreate(file);
  plugin.freshCreations.get("note.md").createdAt = performance.now() - 4000;

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "server-deleted-local-file");
});

test("server deletion removes an unchanged local copy only after a verified backup", async () => {
  const { plugin, requests, isFilePresent, trashCallCount, backupFiles, trashedFiles } =
    fixture("note.md", "unchanged content", [tombstone("note.md", 2)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: hash("unchanged content"),
    serverRevision: 1,
    serverDeleted: false,
  };

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(trashCallCount(), 1);
  assert.equal(isFilePresent(), false);
  assert.equal(backupFiles.size, 1);
  assert.equal(
    new TextDecoder().decode([...backupFiles.values()][0]),
    "unchanged content",
  );
  assert.equal(new TextDecoder().decode(trashedFiles.get("note.md")), "unchanged content");
  assert.equal(plugin.lastConflicts.length, 0);
  assert.equal(plugin.state.files["note.md"].serverDeleted, true);
});

test("an edited local copy remains in place when the server deletes its version", async () => {
  const { plugin, requests, isFilePresent, trashCallCount, backupFiles } =
    fixture("note.md", "local edit", [tombstone("note.md", 2)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: hash("common version"),
    serverRevision: 1,
    serverDeleted: false,
  };

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(trashCallCount(), 0);
  assert.equal(isFilePresent(), true);
  assert.equal(backupFiles.size, 0);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "server-deleted-local-file");
});

test("a local edit during deletion backup aborts deletion and reports a conflict", async () => {
  const { plugin, setContent, isFilePresent, trashCallCount, backupFiles } =
    fixture("note.md", "unchanged content", [tombstone("note.md", 2)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: hash("unchanged content"),
    serverRevision: 1,
    serverDeleted: false,
  };
  const writeBackup = plugin.app.vault.adapter.writeBinary;
  plugin.app.vault.adapter.writeBinary = async (path: string, data: ArrayBuffer) => {
    const result = await writeBackup(path, data);
    setContent("concurrent local edit");
    return result;
  };

  await plugin.performSync(0);

  assert.equal(trashCallCount(), 0);
  assert.equal(isFilePresent(), true);
  assert.equal(backupFiles.size, 1);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "local-file-changed-during-delete");
});

test("a concurrent edit during trash movement is retained in trash and reported", async () => {
  const { plugin, setContent, moveToTrash, trashedFiles, isFilePresent, trashCallCount, setTrashHandler } =
    fixture("note.md", "unchanged content", [tombstone("note.md", 2)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: hash("unchanged content"),
    serverRevision: 1,
    serverDeleted: false,
  };
  setTrashHandler(async (target: TFile) => {
    setContent("edit during trash move");
    plugin.onVaultModify(target);
    moveToTrash(target, bytes("edit during trash move"));
    return true;
  });

  await plugin.performSync(0);

  assert.equal(trashCallCount(), 1);
  assert.equal(isFilePresent(), false);
  assert.equal(
    new TextDecoder().decode(trashedFiles.get("note.md")),
    "edit during trash move",
  );
  assert.equal(plugin.state.files["note.md"].serverDeleted, false);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "local-file-changed-during-delete");
});

test("a failed trash move keeps the source file and its old sync baseline", async () => {
  const { plugin, setTrashHandler, isFilePresent, trashCallCount } =
    fixture("note.md", "unchanged content", [tombstone("note.md", 2)]);
  plugin.state.files["note.md"] = {
    path: "note.md",
    baseHash: hash("unchanged content"),
    serverRevision: 1,
    serverDeleted: false,
  };
  setTrashHandler(async () => false);

  await plugin.performSync(0);

  assert.equal(trashCallCount(), 1);
  assert.equal(isFilePresent(), true);
  assert.equal(plugin.state.files["note.md"].serverDeleted, false);
  assert.equal(plugin.state.files["note.md"].serverRevision, 1);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "local-trash-failed");
});

test("different concurrent edits to an existing file remain a conflict", async () => {
  const remoteFiles = [{
    path: "existing.md",
    revision: 2,
    sha256: "server-edit",
    deleted: false,
    size: 11,
    updatedAt: "2026-12-26T00:00:00.000Z",
  }];
  const { plugin, requests } = fixture("existing.md", "local edit", remoteFiles);
  plugin.state.files["existing.md"] = {
    path: "existing.md",
    baseHash: "common base",
    serverRevision: 1,
    serverDeleted: false,
  };

  await plugin.performSync(0);

  assert.deepEqual(requests.map((request) => request.method), ["GET"]);
  assert.equal(plugin.lastConflicts.length, 1);
  assert.equal(plugin.lastConflicts[0].reason, "both-sides-changed");
});

test("missing server entry uploads automatically at revision zero", async () => {
  const { plugin, requests } = fixture("note.md", "kept locally");
  plugin.state.files["note.md"] = {
    path: "note.md", baseHash: hash("old"), serverRevision: 3, serverDeleted: false,
  };

  await plugin.performSync(0);
  const upload = requests.find(request => request.method === "PUT");
  assert.equal(upload?.headers?.["x-base-revision"], "0");
  assert.equal(plugin.lastConflicts.length, 0);
  assert.equal(plugin.state.files["note.md"].serverRevision, 1);
});

test("multiple local files missing from server upload without conflicts", async () => {
  const { plugin, file, requests } = fixture("first.md", "first");
  const second = new TFile("second.md");
  plugin.app.vault.getFiles = () => [file, second];
  plugin.app.vault.getAbstractFileByPath = (path: string) =>
    path === second.path ? second : path === file.path ? file : null;
  plugin.app.vault.readBinary = async (target: TFile) => bytes(target === second ? "second" : "first");
  for (const [path, content] of [["first.md", "first"], ["second.md", "second"]]) {
    plugin.state.files[path] = {
      path, baseHash: hash(content), serverRevision: 2, serverDeleted: false,
    };
  }
  await plugin.performSync(0);
  assert.deepEqual(requests.filter(request => request.method === "PUT").map(request =>
    decodeURIComponent(request.endpoint.split("path=")[1])).sort(), ["first.md", "second.md"]);
  assert.equal(plugin.lastConflicts.length, 0);
});

test("stale baseline for a file absent on both sides is removed without review", async () => {
  const { plugin, requests } = fixture("old.md", "");
  plugin.app.vault.getFiles = () => [];
  plugin.app.vault.getAbstractFileByPath = () => null;
  plugin.app.vault.adapter.exists = async () => false;
  plugin.state.files["old.md"] = {
    path: "old.md", baseHash: hash("old"), serverRevision: 3, serverDeleted: false,
  };

  await plugin.performSync(0);
  assert.equal(plugin.state.files["old.md"], undefined);
  assert.deepEqual(plugin.lastConflicts, []);
  assert.deepEqual(requests.map(request => request.method), ["GET"]);
});

test("mass deletion requires individual approval even after count falls below five", async () => {
  const remote = Array.from({length: 5}, (_, i) => ({path: i + ".md", sha256: "old", revision: 1, deleted: false}));
  const {plugin} = fixture("unused.md", "", remote);
  plugin.app.vault.getFiles = () => [];
  for (const f of remote) plugin.state.files[f.path] = {path:f.path, baseHash:"old", serverRevision:1, serverDeleted:false};
  const removed: string[] = [];
  plugin.requestJson = async (method: string, url: string) => {
    if (method === "GET") return {cursor: 0, files: remote};
    assert.equal(method, "DELETE");
    const path = url.split("=")[1];
    removed.push(path);
    return Object.assign(remote.find(f => f.path === path)!, {deleted:true, revision:2, sha256:null});
  };
  await plugin.performSync(0);
  assert.equal(plugin.lastConflicts.length, 5);
  assert.deepEqual(removed, []);
  plugin.decision = {signature: plugin.lastConflicts[0].signature, kind:"delete-remote"};
  await plugin.performSync(0);
  await plugin.performSync(0);
  assert.deepEqual(removed, ["0.md"]);
  assert.equal(plugin.lastConflicts.length, 4);
});

test("conflict choices expire when server revision changes", async () => {
  const entry = {path:"n.md", sha256:"other", revision:1, deleted:false};
  const {plugin, requests} = fixture("n.md","local",[entry]);
  await plugin.performSync(0);
  plugin.decision = {signature:plugin.lastConflicts[0].signature, kind:"upload"};
  entry.revision++;
  await plugin.performSync(0);
  assert.equal(requests.some(r => r.method === "PUT"), false);
  plugin.decision = {signature:plugin.lastConflicts[0].signature, kind:"upload"};
  await plugin.performSync(0);
  assert.equal(requests.filter(r => r.method === "PUT").length, 1);
});

test("legacy secret migrates without changing baselines", async () => {
  const {plugin} = fixture("n.md","local");
  const secrets = new Map<string,string>();
  plugin.app.secretStorage = {setSecret:(k:string,v:string)=>secrets.set(k,v), getSecret:(k:string)=>secrets.get(k)};
  const saved = {schemaVersion:1, deviceId:"abc", settings:plugin.syncSettings, files:{"n.md":{serverRevision:42}}};
  plugin.loadData = async () => saved;
  plugin.saveData = async (data:typeof saved) => {
    assert.equal(data.settings.token, "");
    assert.deepEqual(data.files, saved.files);
  };
  await plugin.loadStoredData();
  assert.equal(secrets.get("fsync-abc"), saved.settings.token);
});

test("excluded paths ignore both copies and retain their baseline", async () => {
  const path = "Private/a.md";
  const {plugin,requests} = fixture(path, "local", [{path,revision:2,deleted:true,sha256:null}]);
  plugin.state.files["private/a.md"] = {path, baseHash:"before", serverRevision:1, serverDeleted:false};
  plugin.updateSettings({...plugin.syncSettings,folders:"private/\nSub/Folder"});
  assert.equal(plugin.isExcluded("Private2/a.md"),false);
  assert.equal(plugin.isExcluded("Sub/Folder/a.md"),true);
  await plugin.performSync(plugin.lifecycleGeneration);
  assert.equal(requests.length,1);
  assert.equal(plugin.lastConflicts.length,0);
  assert.equal(plugin.state.files["private/a.md"].serverRevision,1);
  assert.equal(plugin.summary().files,0);
});

test("comparison verifies both copies and highlights changed lines as plain text", async () => {
  const {plugin,file} = fixture("n.md", "same\n<local>");
  Object.assign(file, {stat:{size:12}});
  plugin.downloadVersion = async () => bytes("same\nremote");
  const hash = (v:string) => createHash("sha256").update(v).digest("hex");
  class Pane {
    children:Pane[] = [];
    empty(){ this.children = []; }
    createDiv(opts?:{cls?:string;text?:string}){
      if (opts?.cls === "fsync-change") changed.push(opts.text);
      const child = new Pane();
      this.children.push(child);
      return child;
    }
    createEl(){return this.createDiv();}
  }
  const changed:unknown[] = [];
  const item = {path:"n.md",localHash:hash("same\n<local>"),serverHash:hash("same\nremote"),remote:{revision:2,size:11}};
  await plugin.preview(item,new Pane());
  assert.deepEqual(changed,["2  <local>","2  remote"]);
  await assert.rejects(plugin.preview({...item,localHash:"stale"},new Pane()));
});

test("folder moves use server rename even for a previously deleted destination", async () => {
  const {plugin,file}=fixture("new/n.md","text");
  const before={path:"old/n.md",deleted:false,revision:2,sha256:hash("text"),size:4};
  const dest=tombstone("new/n.md",4);
  plugin.state.files[before.path]={path:before.path,baseHash:before.sha256,serverRevision:2,serverDeleted:false};
  plugin.state.files[dest.path]={path:dest.path,baseHash:null,serverRevision:4,serverDeleted:true};
  plugin.trackMove("old","middle",true);
  plugin.trackMove("middle","new",true);
  let count=0;
  plugin.requestJson=async(method:string,url:string,body:object)=>{
    if(method==="GET")return {cursor:6,files:[before,dest]};
    assert.equal(url,"/v1/rename");
    assert.deepEqual(body,{from:before.path,to:file.path,fromBaseRevision:2,toBaseRevision:4});
    count++;
    return {source:tombstone(before.path,3),destination:{...before,path:file.path,revision:5}};
  };
  await plugin.performSync(0);
  assert.equal(count,1);
  assert.equal(plugin.lastConflicts.length,0);
  assert.equal(plugin.state.files[file.path].serverRevision,5);
  assert.equal(plugin.state.files[before.path].serverDeleted,true);
});

test("batch approval ignores newer revisions and newly pending deletions", async()=>{
  const rows=Array.from({length:6},(_,n)=>({path:n+".md",revision:1,deleted:false,sha256:"old"}));
  const {plugin}=fixture("unused","",rows);
  plugin.app.vault.getFiles=()=>[];
  const removed:string[]=[];
  for (const r of rows) plugin.state.files[r.path]={path:r.path,serverRevision:1,serverDeleted:false,baseHash:"old"};
  plugin.requestJson=async(method:string,url:string)=>{
    if(method==="GET")return {cursor:7,files:rows};
    assert.equal(method,"DELETE");
    const path=url.split("=")[1];
    removed.push(path);
    return tombstone(path,2);
  };
  await plugin.performSync(0);
  plugin.approvedDeletes=new Set(plugin.lastConflicts.slice(0,5).map((item:{signature:string})=>item.signature));
  rows[1].revision++;
  await plugin.performSync(0);
  assert.deepEqual(removed,["0.md","2.md","3.md","4.md"]);
  assert.equal(plugin.lastConflicts.length,2);
});

test("cancel all only closes review and bulk deletion requires a second click", async()=>{
  const buttons=new Map<string,()=>Promise<void>>();
  let closed=0;
  class Modal {
    contentEl={createEl(){},createDiv(){},empty(){}};
    modalEl={addClass(){}};
    open(){} close(){closed++} setTitle(){}
  }
  class Button {
    label="";
    setButtonText(value:string){this.label=value;return this;}
    setDisabled(){return this;}
    setDestructive(){return this;}
    setCta(){return this;}
    onClick(cb:()=>Promise<void>){buttons.set(this.label,cb);return this;}
  }
  class Setting {
    setName(){return this;} setDesc(){return this;}
    addButton(cb:(button:Button)=>void){cb(new Button());return this;}
  }
  const Review=new Function("require","module",bundle+"\nreturn module.exports.default;")(
    ()=>({...host,Modal,Setting,requireApiVersion:()=>true}),{exports:{}});
  const p=new Review();
  const list=[{path:"x",signature:"x",deletion:"delete-local",reason:"delete-local"},
    {path:"y",signature:"y",reason:"both-sides-changed",localHash:"a",serverHash:"b"}];
  p.lastConflicts=list;
  let runs=0;
  p.runSync=async()=>{runs++;assert.deepEqual([...p.approvedDeletes],["x"]);};
  p.showConflicts();
  await buttons.get("Cancel all")!();
  assert.equal(closed,1);
  assert.equal(runs,0);
  assert.equal(p.lastConflicts,list);
  p.showConflicts();
  await buttons.get("Delete all")!();
  assert.equal(runs,0);
  await buttons.get("Delete 1 file")!();
  assert.equal(runs,1);
  assert.equal(p.approvedDeletes,undefined);
});
