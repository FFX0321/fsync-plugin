import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { buildSync } from "esbuild";
import type { RemoteEntry } from "../sync-engine";
import { collectChanges, LARGE_FILE, runTransfers } from "../sync-engine";

class TFile {
  stat = { mtime: 1, size: 1 };
  constructor(public path: string, public text = "a") {}
}
class TFolder {}
const bundle = buildSync({
  entryPoints: ["main.ts"], bundle: true, external: ["obsidian"], format: "cjs", write: false,
}).outputFiles[0].text;
const data = (s: string) => new TextEncoder().encode(s).buffer;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const entry = (path: string, text: string, revision = 1) =>
  ({ path, sha256: hash(text), size: data(text).byteLength, revision, deleted: false });

function fixture(mobile = false, waitFor = 1) {
  const host = { TFile, TFolder, Platform: { isMobile: mobile }, Plugin: class {}, PluginSettingTab: class {} };
  const Sync = new Function("require", "module", bundle + "\nreturn module.exports.default;")(() => host, {exports:{}});
  const plugin = new Sync();
  plugin.ready = true;
  plugin.syncSettings = {serverUrl: "https://example.org", token: "t".repeat(32), autoSync: false};
  const files = new Map<string, TFile>();
  const reads: string[] = [];
  const requests: string[] = [];
  const remote = new Map<string, ReturnType<typeof entry>>();
  const log: RemoteEntry[] = [];
  const writes: string[] = [];
  const counts = { enumerations: 0, writes: 0, active: 0, peak: 0, saves: 0, peakSaves: 0 };
  const add = (path: string) => {
    const file = new TFile(path);
    files.set(path, file);
    return file;
  };
  const seed = (path: string) => {
    const file = add(path);
    const initial = entry(path, file.text);
    remote.set(path, initial);
    plugin.state.files[path] = {path,baseHash:initial.sha256,serverRevision:1,serverDeleted:false};
    return file;
  };
  // Keep the first wave in flight until every expected slot is occupied.
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const transfer = async () => {
    counts.active++;
    counts.peak = Math.max(counts.peak, counts.active);
    if (counts.active === waitFor) release();
    await barrier;
    await tick();
    counts.active--;
  };
  plugin.saveData = async () => {
    counts.saves++;
    counts.peakSaves = Math.max(counts.peakSaves, counts.saves);
    await tick();
    counts.saves--;
  };
  plugin.app = { vault: {
    configDir: ".obsidian",
    getFiles: () => { counts.enumerations++; return [...files.values()]; },
    getAbstractFileByPath: (path: string) => files.get(path) ?? null,
    readBinary: async (file: TFile) => { reads.push(file.path); return data(file.text); },
    adapter: { exists: async (path: string) => files.has(path) },
    createBinary: async (path: string, bytes: ArrayBuffer) => {
      assert.equal(counts.writes++, 0);
      await tick();
      assert.equal(files.has(path), false);
      const file = add(path);
      file.text = new TextDecoder().decode(bytes);
      writes.push(path);
      counts.writes--;
      return file;
    },
  }};
  plugin.requestJson = async (method: string, url: string, body: ArrayBuffer, headers: Record<string,string>) => {
    requests.push(url);
    if (url === "/v1/manifest") return {cursor:log.length,files:[...remote.values()]};
    if (url.startsWith("/v1/changes?after=")) {
      const after = Number(url.split("=")[1]);
      const rows = log.slice(after, after + 3);
      const cursor = Math.min(after + rows.length, log.length);
      return {cursor, hasMore:cursor < log.length,
        changes:rows.map((row,i) => ({...row,sequence:after + i + 1}))};
    }
    if (method === "PUT") {
      await transfer();
      const path = decodeURIComponent(url.split("=")[1]);
      const revision = remote.get(path)?.revision ?? 0;
      assert.equal(headers["x-base-revision"], String(revision));
      const row = entry(path, new TextDecoder().decode(body), revision+1);
      remote.set(path,row);
      log.push(row);
      return row;
    }
    throw Error("Unexpected " + method + " " + url);
  };
  plugin.request = async (method: string, url: string) => {
    assert.equal(method, "GET");
    await transfer();
    const path = new URL(url, "https://example.org").searchParams.get("path");
    return {arrayBuffer: data("server-" + path)};
  };
  return {plugin,add,seed,files,remote,log,counts,reads,writes,requests};
}

test("one same-size edit in 10,000 files only reads the edited path after warm-up", async () => {
  const {plugin,seed,reads,counts,requests,remote} = fixture();
  const file = seed("edited.md");
  for (let i=1;i<10000;i++) seed(i + ".md");
  await plugin.performSync(0,true);
  assert.equal(reads.length,10000);
  reads.length = 0;
  file.text = "b";
  plugin.onVaultModify(file);
  await plugin.performSync(0,true);
  assert.deepEqual(reads, ["edited.md","edited.md"]); // scan and pre-upload verification
  assert.equal(remote.get(file.path)?.sha256,hash("b"));
  assert.equal(counts.enumerations,1);
  assert.equal(requests.filter(u=>u==="/v1/manifest").length,1);
  assert.equal(requests.filter(u=>u.startsWith("/v1/files?")).length,1);
});

test("metadata change, manual checks and periodic checks invalidate cached content", async () => {
  const {plugin,seed,reads,counts} = fixture();
  const f=seed("a.md");
  seed("b.md");
  await plugin.performSync(0,true);
  reads.length=0;
  f.text="x"; f.stat.mtime++;
  await plugin.performSync(0,true);
  assert.deepEqual(reads,["a.md","a.md"]);
  plugin.index.checkedAt -= 31*60*1000;
  await plugin.performSync(0,true);
  await plugin.performSync(0);
  assert.equal(counts.enumerations,3);
});

for (const mobile of [false,true]) {
  const limit=mobile?2:4;
  test(`small uploads overlap with limit ${limit} and serialized saves`,async()=>{
    const {plugin,add,counts,remote}=fixture(mobile,limit);
    for(let i=0;i<9;i++) add(i+".md");
    await plugin.performSync(0,true);
    assert.equal(counts.peak,limit);
    assert.equal(remote.size,9);
    assert.equal(counts.peakSaves,1);
  });

  test(`paged server changes overlap downloads with limit ${limit} and serialized installs`,async()=>{
    const {plugin,seed,log,counts,requests,writes,reads}=fixture(mobile,limit);
    seed("untouched.md");
    await plugin.performSync(0,true);
    reads.length=0;
    for(let i=0;i<8;i++) log.push(entry(i+".md","server-"+i+".md"));
    plugin.syncSettings.autoSync=true;
    await plugin.pollRemoteChanges();
    assert.equal(counts.peak,limit);
    assert.equal(writes.length,8);
    assert.equal(plugin.state.serverCursor,8);
    assert.deepEqual(requests,["/v1/manifest","/v1/changes?after=0","/v1/changes?after=3","/v1/changes?after=6"]);
    assert.deepEqual(reads,[]);
    await plugin.pollRemoteChanges();
    assert.equal(counts.enumerations,1);
    assert.equal(requests[requests.length-1],"/v1/changes?after=8");
    assert.equal(reads.length,0);
  });
}

test("large uploads run alone",async()=>{
  const {plugin,add,counts}=fixture();
  for(let i=0;i<4;i++) add(i+".bin").stat.size=LARGE_FILE;
  await plugin.performSync(0,true);
  assert.equal(counts.peak,1);
});

test("a failed worker drains active transfers and stops assigning new ones",async()=>{
  const visited:string[]=[];
  await assert.rejects(runTransfers(["a","b","c","d"],2,()=>true,async key=>{
    if(key==="a") throw Error("offline");
    await tick();
    visited.push(key);
  }),/offline/);
  assert.deepEqual(visited,["b"]);
});

test("incomplete or malformed deltas request a full comparison",async()=>{
  for(const page of [
    {cursor:4,hasMore:false,changes:[]},
    {cursor:1,hasMore:true,changes:[]},
    {cursor:3,hasMore:false,changes:[{...entry("a","a"),sequence:3}]},
    {cursor:2,hasMore:false,changes:[{...entry("../outside","x"),sequence:2}]},
    {cursor:2,hasMore:false,changes:[{...entry("a","x"),sequence:2,sha256:""}]},
  ]) assert.equal(await collectChanges(1, async()=>page),null);
  const {plugin,seed,counts}=fixture();
  seed("test.md");
  await plugin.performSync(0,true);
  await plugin.performSync(0,true,{cursor:5,hasMore:false,changes:[]});
  assert.equal(counts.enumerations,2);
});

test("concurrent edits and a server deletion stay in review across delta passes",async()=>{
  const {plugin,seed,log,requests}=fixture();
  const file=seed("one.md");
  await plugin.performSync(0,true);
  file.text="local";
  plugin.onVaultModify(file);
  log.push(entry(file.path,"remote",2));
  await plugin.performSync(0,true);
  assert.equal(plugin.lastConflicts[0].reason,"both-sides-changed");
  await plugin.performSync(0,true);
  assert.equal(plugin.lastConflicts.length,1);
  log.push({...entry(file.path,"",3),deleted:true,sha256:null});
  await plugin.performSync(0,true);
  assert.equal(plugin.lastConflicts[0].reason,"server-deleted-local-file");
  assert.equal(file.text,"local");
  assert.equal(requests.some(url=>url.startsWith("/v1/files")),false);
});

test("failed downloads leave the cursor unchanged and force a full retry", async()=>{
  const {plugin,seed,log,remote,counts,files}=fixture();
  seed("keep.md");
  await plugin.performSync(0,true);
  const row=entry("next.md","server-next.md");
  log.push(row);
  remote.set(row.path,row);
  const request=plugin.request;
  plugin.request=async()=>{throw Error("offline");};
  await assert.rejects(plugin.performSync(0,true),/offline/);
  assert.equal(plugin.state.serverCursor,0);
  assert.equal(files.has(row.path),false);
  plugin.request=request;
  await plugin.performSync(0,true);
  assert.equal(counts.enumerations,2);
  assert.equal(plugin.state.serverCursor,1);
  assert.equal(files.get(row.path)?.text,"server-next.md");
});

test("local edits queued during a transfer are picked up on the next pass",async()=>{
  const {plugin,seed,remote}=fixture();
  const a=seed("a.md");
  const b=seed("b.md");
  await plugin.performSync(0,true);
  a.text="edit";
  plugin.onVaultModify(a);
  const send=plugin.requestJson;
  plugin.requestJson=async (...args:unknown[])=>{
    if(args[0]==="PUT" && b.text==="a"){
      b.text="late";
      plugin.onVaultModify(b);
    }
    return send(...args);
  };
  await plugin.performSync(0,true);
  await plugin.performSync(0,true);
  assert.equal(remote.get("b.md")?.sha256,hash("late"));
});

test("a batch of deleted paths still requires individual review",async()=>{
  const {plugin,seed,files,requests}=fixture();
  for(let i=0;i<5;i++) seed(i+".md");
  await plugin.performSync(0,true);
  for(const path of files.keys()) plugin.onVaultChange(path);
  files.clear();
  await plugin.performSync(0,true);
  assert.equal(plugin.lastConflicts.length,5);
  assert.equal(plugin.state.holdDeletes,true);
  assert.equal(requests.some(url=>url.startsWith("/v1/files")),false);
});

test("a reused cursor with a regressing path revision forces a fresh manifest",async()=>{
  const {plugin,seed,counts,log,requests}=fixture();
  seed("original.md");
  await plugin.performSync(0,true);
  log.push(entry("original.md","other history",1));
  await plugin.performSync(0,true);
  assert.equal(counts.enumerations,2);
  assert.equal(requests.filter(url=>url==="/v1/manifest").length,2);
  assert.equal(plugin.lastConflicts.length,0);
});

test("a case collision during incremental refresh aborts before any write",async()=>{
  const {plugin,seed,add,requests}=fixture();
  seed("note.md");
  await plugin.performSync(0,true);
  add("Note.md");
  plugin.onVaultChange("Note.md");
  await assert.rejects(plugin.performSync(0,true),/differ only in case/);
  assert.equal(requests.some(url=>url.startsWith("/v1/files")),false);
});

test("cancelling while downloads are in flight prevents stale installs",async()=>{
  const {plugin,log,writes}=fixture();
  await plugin.performSync(0,true);
  log.push(entry("a.md","server-a.md"));
  const request=plugin.request;
  plugin.request=async (...args:unknown[])=>{
    const result=await request(...args);
    plugin.cancelAutoWork();
    return result;
  };
  await assert.rejects(plugin.performSync(0,true));
  assert.deepEqual(writes,[]);
  assert.equal(plugin.state.serverCursor,0);
  assert.equal(plugin.index,undefined);
});
