import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { wrongAccountReason } from "../commands/parallel";
import { markOnboarded, pinAccount, preselectOrganization } from "../lib/accounts/claude-account-pin";

const temp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "authmux-login-"));
const read = (dir: string, file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));

function signIn(dir: string, account: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: account } }));
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({
    oauthAccount: { accountUuid: account, emailAddress: `${account}@example.com`, organizationUuid: `org-${account}` },
  }));
}

/** Runs the real command with a `claude` that signs in as `browserAccount`. */
function runLogin(browserAccount: string, args: string[], options: { sharedWith?: string; exit?: number; other?: string } = {}) {
  const home = temp();
  const profile = path.join(home, ".claude-accounts", "work");
  signIn(profile, "right");
  // As cue leaves it: renewed tokens, an older state file.
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(path.join(profile, ".claude.json"), old, old);
  if (options.other) signIn(path.join(home, ".claude-accounts", "zz-other"), options.other);
  if (options.sharedWith) signIn(path.join(home, ".claude-accounts", options.sharedWith), "right");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.CLAUDE_CONFIG_DIR, id = ${JSON.stringify(browserAccount)};
fs.writeFileSync(path.join(${JSON.stringify(home)}, "args"), process.argv.slice(2).join(" "));
if (${options.exit ?? 0}) process.exit(${options.exit ?? 0});
fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: id } }));
fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: id + "@example.com" } }));
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [path.resolve(__dirname, "..", "index.js"), "parallel", "--login", "work", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`.replace(/\s+/g, " "),
    account: read(profile, ".claude.json").oauthAccount.accountUuid as string,
    token: read(profile, ".credentials.json").claudeAiOauth.refreshToken as string,
    pin: fs.existsSync(path.join(profile, ".authmux-account.json"))
      ? (read(profile, ".authmux-account.json").accountUuid as string)
      : undefined,
    onboarded: read(profile, ".claude.json").hasCompletedOnboarding as unknown,
    args: fs.readFileSync(path.join(home, "args"), "utf8"),
    backups: fs.existsSync(path.join(home, ".claude-accounts-backups"))
      ? fs.readdirSync(path.join(home, ".claude-accounts-backups"))
      : [],
  };
}

const posixOnly = { skip: process.platform === "win32" };

for (const args of [[], ["--fresh"]]) {
  const label = args.join(" ") || "plain";
  test(`a ${label} login with another account is undone`, posixOnly, () => {
    const run = runLogin("wrong", args);
    assert.notEqual(run.status, 0);
    assert.deepEqual([run.account, run.token, run.pin], ["right", "right", "right"]);
    assert.match(run.output, /wrong@example\.com/);
    assert.match(run.output, /right@example\.com/);
  });
}

test("a login with the right account passes and offers its e-mail", posixOnly, () => {
  const run = runLogin("right", []);
  assert.equal(run.status, 0, run.output);
  assert.equal(run.args, "auth login --email right@example.com");
  assert.equal(run.onboarded, true, "the first start must not ask for a theme");
  assert.deepEqual(run.backups, [], "no copy of the tokens stays behind");
});

test("a cancelled login leaves the profile as it was", posixOnly, () => {
  const run = runLogin("wrong", [], { exit: 1 });
  assert.notEqual(run.status, 0);
  assert.deepEqual([run.account, run.token], ["right", "right"]);
  assert.deepEqual(run.backups, []);
});

test("a profile that shares its account can be given its own without a switch", posixOnly, () => {
  const run = runLogin("own", ["--fresh", "--require-distinct"], { sharedWith: "other" });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual([run.account, run.pin], ["own", "own"]);
});

test("a login on another profile's account is not recorded, a confirmed one is", posixOnly, () => {
  const mistaken = runLogin("own", [], { sharedWith: "other", other: "own" });
  assert.deepEqual([mistaken.status, mistaken.pin], [0, undefined], mistaken.output);
  const confirmed = runLogin("right", [], { sharedWith: "other" });
  assert.deepEqual([confirmed.status, confirmed.pin], [0, "right"], confirmed.output);
});

test("--switch-account moves the profile", posixOnly, () => {
  const run = runLogin("wrong", ["--fresh", "--switch-account"]);
  assert.equal(run.status, 0, run.output);
  assert.deepEqual([run.account, run.pin], ["wrong", "wrong"]);
  assert.equal(run.args, "auth login");
});

test("a session of another account is not copied back to the profile", () => {
  const profile = temp();
  const session = temp();
  signIn(profile, "right");
  signIn(session, "wrong");
  assert.equal(wrongAccountReason(session, profile), undefined, "nothing recorded yet");
  pinAccount(profile, { accountUuid: "right", email: "right@example.com" });
  assert.match(wrongAccountReason(session, profile) ?? "", /wrong@example\.com.*right@example\.com/);
  signIn(session, "right");
  assert.equal(wrongAccountReason(session, profile), undefined);

  // Signed in outside authmux: the profile's only live token must get back.
  signIn(profile, "wrong");
  signIn(session, "wrong");
  assert.equal(wrongAccountReason(session, profile), undefined);
});

test("only a signed-in state file is marked as set up, and it keeps its time", () => {
  const dir = temp();
  signIn(dir, "right");
  const file = path.join(dir, ".claude.json");
  const old = new Date(1_700_000_000_000);
  fs.utimesSync(file, old, old);
  markOnboarded(dir);
  assert.equal(read(dir, ".claude.json").hasCompletedOnboarding, true);
  assert.equal(read(dir, ".claude.json").oauthAccount.accountUuid, "right");
  assert.equal(fs.statSync(file).mtimeMs, old.getTime());

  fs.writeFileSync(file, "{}");
  markOnboarded(dir);
  assert.deepEqual(read(dir, ".claude.json"), {});
  markOnboarded(temp());
});

test("a session preselects the profile's organization and keeps the user's settings", () => {
  const account = { accountUuid: "right", organizationUuid: "org-right" };
  const dir = temp();
  preselectOrganization(dir, account);
  assert.deepEqual(read(dir, "settings.json"), { forceLoginOrgUUID: "org-right" });

  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ theme: "dark", forceLoginOrgUUID: "mine" }));
  preselectOrganization(dir, account);
  assert.deepEqual(read(dir, "settings.json"), { theme: "dark", forceLoginOrgUUID: "mine" });

  const linked = temp();
  fs.writeFileSync(path.join(linked, "mine.json"), "{}");
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(linked, "mine.json"), path.join(linked, "settings.json"));
    preselectOrganization(linked, account);
    assert.ok(fs.lstatSync(path.join(linked, "settings.json")).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(linked, "mine.json"), "utf8"), "{}");
  }

  fs.writeFileSync(path.join(dir, "settings.json"), "{ broken");
  preselectOrganization(dir, account);
  assert.equal(fs.readFileSync(path.join(dir, "settings.json"), "utf8"), "{ broken");
});
