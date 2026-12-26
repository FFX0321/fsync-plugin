import assert from "node:assert/strict";
import test from "node:test";
import { LocalVersion, ServerVersion, SyncBaseline, planPath } from "../sync-planner";

const local = (sha256: string): LocalVersion => ({ path: "note.md", sha256 });
const remote = (
  sha256: string | null,
  revision = 1,
  deleted = sha256 === null,
): ServerVersion => ({ path: "note.md", sha256, revision, deleted });
const baseline = (
  baseHash: string | null,
  serverRevision = 1,
  serverDeleted = baseHash === null,
): SyncBaseline => ({ path: "note.md", baseHash, serverRevision, serverDeleted });

test("initial sync never replaces different local and server contents", () => {
  assert.deepEqual(planPath(local("local"), remote("server"), null), {
    kind: "conflict",
    reason: "initial-content-mismatch",
  });
});

test("initial sync uploads or downloads one-sided files without treating absence as deletion", () => {
  assert.deepEqual(planPath(local("local"), null, null), { kind: "upload" });
  assert.deepEqual(planPath(null, remote("server"), null), { kind: "download" });
  assert.deepEqual(planPath(null, remote(null, 2, true), null), { kind: "baseline" });
});

test("initial sync holds a local file against an unpaired server tombstone", () => {
  assert.equal(planPath(local("local"), remote(null, 2, true), null).kind, "conflict");
});

test("a local file uploads when the server entry is absent despite an old baseline", () => {
  assert.deepEqual(planPath(local("local"), null, baseline("old", 3)), { kind: "upload" });
  assert.deepEqual(planPath(null, null, baseline("old", 3)), { kind: "forget" });
});

test("only safe one-sided changes propagate after a common baseline", () => {
  assert.equal(planPath(local("new-local"), remote("base"), baseline("base")).kind, "upload");
  assert.equal(planPath(local("base"), remote("new-server", 2), baseline("base")).kind, "download");
  assert.equal(planPath(null, remote("base"), baseline("base")).kind, "delete-remote");
  assert.equal(
    planPath(local("base"), remote(null, 2, true), baseline("base")).kind,
    "delete-local",
  );
  assert.equal(
    planPath(local("new-local"), remote(null, 2, true), baseline("base")).kind,
    "conflict",
  );
});

test("a tombstone known at baseline does not delete a locally recreated file", () => {
  assert.equal(
    planPath(local("new-local"), remote(null, 2, true), baseline(null, 2, true)).kind,
    "conflict",
  );
});

test("simultaneous different edits conflict, while identical results converge", () => {
  assert.equal(
    planPath(local("new-local"), remote("new-server", 2), baseline("base")).kind,
    "conflict",
  );
  assert.equal(
    planPath(local("same"), remote("same", 2), baseline("base")).kind,
    "baseline",
  );
});
