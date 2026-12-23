import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { syncAuthFiles } from "../commands/parallel";

function login(accountUuid: string, refreshToken: string, expiresAt: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "authmux-auth-"));
  fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken, expiresAt } }));
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid }, from: refreshToken }));
  return dir;
}

const read = (dir: string, file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
const token = (dir: string): string => read(dir, ".credentials.json").claudeAiOauth.refreshToken;

test("an older session login does not replace the profile's newer one", () => {
  const session = login("a", "old", 1000);
  const profile = login("a", "new", 2000);
  syncAuthFiles(session, profile);
  assert.equal(token(profile), "new");
  assert.equal(read(profile, ".claude.json").from, "old", "settings are still copied");
});

test("a login renewed in the session reaches the profile", () => {
  const session = login("a", "new", 2000);
  const profile = login("a", "old", 1000);
  syncAuthFiles(session, profile);
  assert.equal(token(profile), "new");
});

test("switching the session to another account replaces the profile's login", () => {
  const session = login("b", "other", 1000);
  const profile = login("a", "old", 2000);
  syncAuthFiles(session, profile);
  assert.equal(token(profile), "other");
});
