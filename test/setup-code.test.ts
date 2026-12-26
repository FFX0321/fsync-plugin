import test from "node:test";
import assert from "node:assert/strict";
import { parseSetupCode } from "../setup-code";

const token = "a".repeat(64);
const code = (url:string) => JSON.stringify({fsync:1,url,token});
test("imports local and HTTPS codes", () => {
  for (const url of ["https://sync.example.org","http://127.0.0.1:3010"]) {
    assert.deepEqual(parseSetupCode(code(url)), {serverUrl:url,token});
  }
});
test("rejects malformed, insecure or ambiguous setup codes", () => {
  for (const url of ["http://sync.example.org","https://user@example.com","https://example.com?q=1","javascript:alert(1)"]) {
    assert.throws(() => parseSetupCode(code(url)));
  }
  assert.throws(() => parseSetupCode("{}"));
  assert.throws(() => parseSetupCode(code("https://sync.example.org").replace(token,"short")));
});
