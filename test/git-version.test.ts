import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkGitVersion, isSupportedGitVersion, parseGitVersion } from "../src/exec/git.ts";

describe("git version", () => {
  it("parses common git --version formats", () => {
    assert.deepEqual(parseGitVersion("git version 2.43.0\n"), [2, 43]);
    assert.deepEqual(parseGitVersion("git version 2.39.3 (Apple Git-146)"), [2, 39]);
    assert.deepEqual(parseGitVersion("git version 2.45.1.windows.1"), [2, 45]);
    assert.equal(parseGitVersion("something else"), undefined);
  });

  it("requires at least 2.38", () => {
    assert.equal(isSupportedGitVersion([2, 37]), false);
    assert.equal(isSupportedGitVersion([1, 99]), false);
    assert.equal(isSupportedGitVersion([2, 38]), true);
    assert.equal(isSupportedGitVersion([2, 50]), true);
    assert.equal(isSupportedGitVersion([3, 0]), true);
  });

  it("accepts the git this machine has (tests need >= 2.38 anyway)", async () => {
    await checkGitVersion();
  });
});
