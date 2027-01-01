// Theme X4 divergence: `parallel` bypasses BaseCommand per
// `01-ARCHITECTURE.md` §1.3 (no auth/registry coupling). We wire --json
// manually using `json-envelope.ts` to keep the on-the-wire shape consistent
// with BaseCommand commands.

import { lightLauncher } from "../lib/parallel-waiter";
import { Command, Flags } from "@oclif/core";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  jsonSuccess,
  writeJsonEnvelope,
} from "../lib/cli/json-envelope";
import { findRealClaudeBinary, needsWindowsCommandShell } from "../lib/claude-binary";
import {
  accountLabel,
  foreignAccount,
  markOnboarded,
  pinAccount,
  preselectOrganization,
  readPinnedAccount,
  readSignedInAccount,
  type ClaudeAccount,
} from "../lib/accounts/claude-account-pin";

const CLAUDE_PARALLEL_DIR = path.join(os.homedir(), ".claude-accounts");
const CLAUDE_PARALLEL_BACKUP_DIR = path.join(os.homedir(), ".claude-accounts-backups");
const CLAUDE_PARALLEL_SESSION_DIR = path.join(os.homedir(), ".claude-accounts-sessions");
const CLAUDE_PARALLEL_LOCK_DIR = path.join(os.homedir(), ".claude-accounts-locks");
const SKILL_PROFILE_FILE = ".authmux-skill-profile";
const CUE_PROFILE_FILE = ".authmux-cue-profile";
// "pick" is a sentinel, not a cue profile name: `resolveLaunchCommand` turns it
// into `cue launch claude --cue-pick`, which opens cue's profile/skill picker.
// Any other value becomes `cue launch claude --cue-profile <name>`, and an
// explicit `--cue-profile` override makes cue skip the picker entirely
// (`shouldForcePicker` returns false on `hasOverride`). So a concrete default
// silently pins every new account to a profile the user never chose and hides
// the picker forever. Defaulting to the sentinel means "no choice recorded yet
// — ask"; a user who wants a fixed profile sets it via `--cue-profile <name>`.
const DEFAULT_CUE_PROFILE = "pick";
const SESSION_SYNC_INTERVAL_MS = 1_000;
const DEFAULT_STALE_SESSION_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_FINAL_LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
type ShellName = "bash" | "zsh" | "fish";
type LoginProfileOptions = {
  fresh: boolean;
  requireDistinct: boolean;
  switchAccount: boolean;
};

type AuthBackup = {
  dir: string;
  files: Array<{ name: string; source: string; backup: string }>;
};

type AuthIdentity = {
  credentialsHash?: string;
  claudeAccountUuid?: string;
};

type LaunchCommand = {
  command: string;
  args: string[];
};

type SyncStatus = "synced" | "unchanged" | "conflict" | "locked";

type SyncResult = {
  status: SyncStatus;
  reason?: string;
};

type ParallelSessionEntry = {
  profile: string;
  dir: string;
  createdAt: string;
  ageMs: number;
  pid?: number;
  active: boolean;
  credentialsPresent: boolean;
  claudeAccountUuid?: string;
};

type ParallelDoctorCheck = {
  name: string;
  status: "ok" | "warn" | "error";
  message: string;
};

interface ParallelProfileEntry {
  name: string;
  configDir: string;
  skillProfile: string;
  cueProfile: string;
  credentialsPresent: boolean;
  claudeAccountStateStale: boolean;
  credentialsDuplicateOf?: string;
  claudeAccountDuplicateOf?: string;
}

function getProfiles(): string[] {
  if (!fs.existsSync(CLAUDE_PARALLEL_DIR)) return [];
  return fs.readdirSync(CLAUDE_PARALLEL_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

function detectDefaultShell(): ShellName {
  const shell = process.env.SHELL || "/bin/bash";
  if (shell.includes("fish")) return "fish";
  if (shell.includes("zsh")) return "zsh";
  return "bash";
}

function resolveShellName(shell: string | undefined): ShellName {
  if (!shell || shell === "auto") return detectDefaultShell();
  return shell as ShellName;
}

function shellRcPath(shell: ShellName): string {
  if (shell === "zsh") return path.join(os.homedir(), ".zshrc");
  return path.join(os.homedir(), ".bashrc");
}

function fishFunctionsDir(): string {
  return path.join(os.homedir(), ".config", "fish", "functions");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function fishQuote(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function readSkillProfile(name: string): string | undefined {
  const file = path.join(CLAUDE_PARALLEL_DIR, name, SKILL_PROFILE_FILE);
  if (!fs.existsSync(file)) return undefined;
  const profile = fs.readFileSync(file, "utf8").trim();
  return profile.length > 0 ? profile : undefined;
}

function writeSkillProfile(name: string, skillProfile: string): void {
  const file = path.join(CLAUDE_PARALLEL_DIR, name, SKILL_PROFILE_FILE);
  fs.writeFileSync(file, `${skillProfile.trim()}\n`);
}

function readCueProfile(name: string): string | undefined {
  const file = path.join(CLAUDE_PARALLEL_DIR, name, CUE_PROFILE_FILE);
  if (!fs.existsSync(file)) return undefined;
  const profile = fs.readFileSync(file, "utf8").trim();
  return profile.length > 0 ? profile : undefined;
}

function writeCueProfile(name: string, cueProfile: string): void {
  const file = path.join(CLAUDE_PARALLEL_DIR, name, CUE_PROFILE_FILE);
  fs.writeFileSync(file, `${cueProfile.trim()}\n`);
}

function profileDirFor(name: string): string {
  return path.join(CLAUDE_PARALLEL_DIR, name);
}

function credentialsPathForDir(dir: string): string {
  return path.join(dir, ".credentials.json");
}

function credentialsPathForProfile(name: string): string {
  return credentialsPathForDir(profileDirFor(name));
}

function claudeStatePathForDir(dir: string): string {
  return path.join(dir, ".claude.json");
}

function claudeStatePathForProfile(name: string): string {
  return claudeStatePathForDir(profileDirFor(name));
}

function authFilePathsForProfile(name: string): Array<{ name: string; source: string }> {
  return [
    { name: ".credentials.json", source: credentialsPathForProfile(name) },
    { name: ".claude.json", source: claudeStatePathForProfile(name) },
  ];
}

function backupTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1Z");
}

function backupProfileAuthFiles(name: string, reason: string): AuthBackup | undefined {
  const files = authFilePathsForProfile(name).filter((file) => fs.existsSync(file.source));
  if (!files.length) return undefined;

  const backupDir = path.join(CLAUDE_PARALLEL_BACKUP_DIR, `${name}-${reason}-${backupTimestamp()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const backup: AuthBackup = { dir: backupDir, files: [] };

  for (const file of files) {
    const backupPath = path.join(backupDir, file.name);
    fs.renameSync(file.source, backupPath);
    backup.files.push({ ...file, backup: backupPath });
  }

  return backup;
}

// Unlike backupProfileAuthFiles this leaves the profile signed in: a login
// without --fresh must still be undoable when it lands on the wrong account.
function snapshotProfileAuthFiles(name: string, reason: string): AuthBackup | undefined {
  const files = authFilePathsForProfile(name).filter((file) => fs.existsSync(file.source));
  if (!files.length) return undefined;

  const dir = path.join(CLAUDE_PARALLEL_BACKUP_DIR, `${name}-${reason}-${backupTimestamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    files: files.map((file) => {
      const backup = path.join(dir, file.name);
      atomicCopyAuthFile(file.source, backup);
      return { ...file, backup };
    }),
  };
}

/** Drops an undo copy, so no second copy of the tokens stays behind. */
function discardSnapshot(backup: AuthBackup | undefined): void {
  if (backup) fs.rmSync(backup.dir, { recursive: true, force: true });
}

function restoreProfileAuthBackup(backup: AuthBackup | undefined): void {
  if (!backup) return;

  for (const file of backup.files) {
    if (fs.existsSync(file.source)) continue;
    fs.mkdirSync(path.dirname(file.source), { recursive: true });
    fs.renameSync(file.backup, file.source);
  }
}

function numericEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockNameForProfile(name: string): string {
  return `${Buffer.from(name).toString("base64url")}.sync.lock`;
}

function lockDirForProfile(name: string): string {
  return path.join(CLAUDE_PARALLEL_LOCK_DIR, lockNameForProfile(name));
}

function acquireProfileSyncLock(name: string, waitMs: number): string | undefined {
  const lockDir = lockDirForProfile(name);
  const deadline = Date.now() + waitMs;

  fs.mkdirSync(CLAUDE_PARALLEL_LOCK_DIR, { recursive: true });
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(
        path.join(lockDir, "owner.json"),
        `${JSON.stringify({
          profile: name,
          pid: process.pid,
          createdAt: new Date().toISOString(),
        })}\n`,
      );
      return lockDir;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw error;

      const stat = fs.statSync(lockDir, { throwIfNoEntry: false });
      if (!stat || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }

      if (Date.now() >= deadline) {
        return undefined;
      }
      sleepSync(Math.min(100, Math.max(0, deadline - Date.now())));
    }
  }
}

function releaseProfileSyncLock(lockDir: string | undefined): void {
  if (!lockDir) return;
  fs.rmSync(lockDir, { recursive: true, force: true });
}

function atomicCopyAuthFile(source: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${Date.now()}.tmp`,
  );
  fs.copyFileSync(source, temp);
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, destination);
}

function readLogin(dir: string): { accountUuid?: string; expiresAt: number } {
  const read = (file: string) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch {
      return undefined;
    }
  };
  const expiresAt = read(".credentials.json")?.claudeAiOauth?.expiresAt;
  return {
    accountUuid: read(".claude.json")?.oauthAccount?.accountUuid,
    expiresAt: typeof expiresAt === "number" ? expiresAt : 0,
  };
}

/**
 * Why a session's login must not become the profile's: it is another account's.
 * When the profile itself is signed in to the session's account, whatever the
 * record says, the login goes back: a refresh revoked the profile's copy, and
 * holding the new one here would log the profile out.
 */
export function wrongAccountReason(sessionDir: string, profileDir: string): string | undefined {
  const expected = readPinnedAccount(profileDir);
  const actual = foreignAccount(sessionDir, expected);
  if (!expected || !actual) return undefined;
  if (readSignedInAccount(profileDir)?.accountUuid === actual.accountUuid) return undefined;
  return `the session is signed in as ${accountLabel(actual)}, but the profile belongs to ${accountLabel(expected)}`;
}

/**
 * Copies a session's login back to its profile. A refresh revokes the refresh
 * token of every other copy, so when the profile already holds a newer login of
 * the same account (cue publishes it there), the session's older one is dead:
 * writing it back would log the account out.
 */
export function syncAuthFiles(sessionDir: string, profileDir: string): void {
  const session = readLogin(sessionDir);
  const profile = readLogin(profileDir);
  const sameAccount = Boolean(session.accountUuid) && session.accountUuid === profile.accountUuid;
  if (sameAccount && profile.expiresAt > session.expiresAt) {
    const state = path.join(sessionDir, ".claude.json");
    if (fs.existsSync(state)) atomicCopyAuthFile(state, path.join(profileDir, ".claude.json"));
    return;
  }
  copyAuthFiles(sessionDir, profileDir);
}

function copyAuthFiles(fromDir: string, toDir: string): void {
  fs.mkdirSync(toDir, { recursive: true });
  for (const file of [".credentials.json", ".claude.json"]) {
    const source = path.join(fromDir, file);
    const destination = path.join(toDir, file);
    if (fs.existsSync(source)) {
      atomicCopyAuthFile(source, destination);
    } else {
      fs.rmSync(destination, { force: true });
    }
  }
}

function commandExists(command: string): boolean {
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];

  return pathEntries.some((entry) =>
    extensions.some((extension) => fs.existsSync(path.join(entry, `${command}${extension}`))),
  );
}

function createProfileSessionDir(name: string): string {
  const sessionDir = path.join(CLAUDE_PARALLEL_SESSION_DIR, name, `${backupTimestamp()}-${process.pid}`);
  fs.mkdirSync(path.dirname(sessionDir), { recursive: true });
  return sessionDir;
}

// Entries that must never be *copied* into the throwaway session dir. The dir is
// deleted in the launch's `finally`, and only auth files are synced back to the
// profile — so a copy of `projects` means every transcript Claude writes during
// the session dies with it on exit (observed 2026-09-10: a full conversation
// history lost this way). Link them to the profile instead: writes land in the
// durable account dir, and the teardown's rmSync removes only the link.
const SESSION_LINKED_ENTRIES = ["projects"] as const;

export function copyProfileToSession(profileDir: string, sessionDir: string): void {
  const linked = new Set<string>(SESSION_LINKED_ENTRIES);
  // Compare entry names, not paths: Windows can expand a short temp path
  // inside cpSync, making it look unrelated to the original profile path.
  const entries = fs.readdirSync(profileDir);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  for (const name of entries) {
    if (linked.has(process.platform === "win32" ? name.toLowerCase() : name)) continue;
    fs.cpSync(path.join(profileDir, name), path.join(sessionDir, name), { recursive: true });
  }
  for (const name of SESSION_LINKED_ENTRIES) {
    const target = path.join(profileDir, name);
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(path.resolve(target), path.join(sessionDir, name), process.platform === "win32" ? "junction" : "dir");
  }
}

function hashFileIfPresent(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

function statFileIfPresent(file: string): fs.Stats | undefined {
  return fs.statSync(file, { throwIfNoEntry: false }) ?? undefined;
}

function readClaudeAccountUuidFromDir(dir: string, credentialsMtimeMs?: number): {
  uuid?: string;
  stale: boolean;
} {
  const file = claudeStatePathForDir(dir);
  const stateStat = statFileIfPresent(file);
  if (!stateStat) return { stale: false };

  if (credentialsMtimeMs !== undefined && stateStat.mtimeMs < credentialsMtimeMs) {
    return { stale: true };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      oauthAccount?: { accountUuid?: unknown };
    };
    const uuid = parsed.oauthAccount?.accountUuid;
    return {
      uuid: typeof uuid === "string" && uuid.length > 0 ? uuid : undefined,
      stale: false,
    };
  } catch {
    return { stale: false };
  }
}

function readClaudeAccountUuid(name: string, credentialsMtimeMs?: number): {
  uuid?: string;
  stale: boolean;
} {
  return readClaudeAccountUuidFromDir(profileDirFor(name), credentialsMtimeMs);
}

function readAuthIdentity(dir: string): AuthIdentity {
  const credentialsPath = credentialsPathForDir(dir);
  const credentialsStat = statFileIfPresent(credentialsPath);
  const claudeAccount = readClaudeAccountUuidFromDir(dir, credentialsStat?.mtimeMs);
  return {
    credentialsHash: credentialsStat ? hashFileIfPresent(credentialsPath) : undefined,
    claudeAccountUuid: claudeAccount.uuid,
  };
}

function hasAuthIdentity(identity: AuthIdentity): boolean {
  return Boolean(identity.claudeAccountUuid || identity.credentialsHash);
}

function authIdentitiesEqual(left: AuthIdentity, right: AuthIdentity): boolean {
  if (left.claudeAccountUuid && right.claudeAccountUuid) {
    return left.claudeAccountUuid === right.claudeAccountUuid;
  }
  if (left.credentialsHash && right.credentialsHash) {
    return left.credentialsHash === right.credentialsHash;
  }
  return false;
}

function authFileHashes(dir: string): Map<string, string | undefined> {
  return new Map(
    [".credentials.json", ".claude.json"].map((file) => [
      file,
      hashFileIfPresent(path.join(dir, file)),
    ]),
  );
}

function authHashesChanged(
  previous: Map<string, string | undefined>,
  current: Map<string, string | undefined>,
): boolean {
  for (const [file, hash] of current) {
    if (previous.get(file) !== hash) return true;
  }
  return false;
}

function isProcessActive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sessionPidFromDirName(name: string): number | undefined {
  const match = name.match(/-(\d+)$/);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function listSessionEntries(): ParallelSessionEntry[] {
  if (!fs.existsSync(CLAUDE_PARALLEL_SESSION_DIR)) return [];
  const now = Date.now();
  const entries: ParallelSessionEntry[] = [];

  for (const profileEntry of fs.readdirSync(CLAUDE_PARALLEL_SESSION_DIR, { withFileTypes: true })) {
    if (!profileEntry.isDirectory()) continue;
    const profileDir = path.join(CLAUDE_PARALLEL_SESSION_DIR, profileEntry.name);
    for (const sessionEntry of fs.readdirSync(profileDir, { withFileTypes: true })) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDir = path.join(profileDir, sessionEntry.name);
      const stat = fs.statSync(sessionDir, { throwIfNoEntry: false });
      if (!stat) continue;
      const credentialsStat = statFileIfPresent(credentialsPathForDir(sessionDir));
      const claudeAccount = readClaudeAccountUuidFromDir(sessionDir, credentialsStat?.mtimeMs);
      const pid = sessionPidFromDirName(sessionEntry.name);
      entries.push({
        profile: profileEntry.name,
        dir: sessionDir,
        createdAt: new Date(stat.mtimeMs).toISOString(),
        ageMs: Math.max(0, now - stat.mtimeMs),
        pid,
        active: isProcessActive(pid),
        credentialsPresent: Boolean(credentialsStat),
        claudeAccountUuid: claudeAccount.uuid,
      });
    }
  }

  return entries.sort((a, b) => a.profile.localeCompare(b.profile) || a.createdAt.localeCompare(b.createdAt));
}

function cleanupStaleSessions(maxAgeMs = numericEnv("AUTHMUX_PARALLEL_STALE_SESSION_MS", DEFAULT_STALE_SESSION_MS)): {
  removed: ParallelSessionEntry[];
  kept: ParallelSessionEntry[];
} {
  const removed: ParallelSessionEntry[] = [];
  const kept: ParallelSessionEntry[] = [];

  for (const entry of listSessionEntries()) {
    if (!entry.active && entry.ageMs >= maxAgeMs) {
      fs.rmSync(entry.dir, { recursive: true, force: true });
      removed.push(entry);
    } else {
      kept.push(entry);
    }
  }

  return { removed, kept };
}

function shouldSyncSessionAuth(profileDir: string, sessionDir: string, initialIdentity: AuthIdentity): SyncResult {
  const sessionIdentity = readAuthIdentity(sessionDir);
  const profileIdentity = readAuthIdentity(profileDir);

  if (
    hasAuthIdentity(profileIdentity) &&
    !authIdentitiesEqual(profileIdentity, initialIdentity) &&
    !authIdentitiesEqual(profileIdentity, sessionIdentity)
  ) {
    return {
      status: "conflict",
      reason: "canonical profile changed in another session",
    };
  }

  const wrongAccount = wrongAccountReason(sessionDir, profileDir);
  if (wrongAccount) return { status: "conflict", reason: wrongAccount };

  return { status: "synced" };
}

function syncSessionAuthToProfile(
  name: string,
  profileDir: string,
  sessionDir: string,
  initialIdentity: AuthIdentity,
  options: { waitMs: number },
): SyncResult {
  const lockDir = acquireProfileSyncLock(name, options.waitMs);
  if (!lockDir) {
    return { status: "locked", reason: "sync lock is held by another process" };
  }

  try {
    const decision = shouldSyncSessionAuth(profileDir, sessionDir, initialIdentity);
    if (decision.status !== "synced") return decision;
    syncAuthFiles(sessionDir, profileDir);
    return { status: "synced" };
  } finally {
    releaseProfileSyncLock(lockDir);
  }
}

type SessionSync = {
  initialIdentity: AuthIdentity;
  hashes: Record<string, string | undefined>;
  preserve: boolean;
};

function syncChanges(
  name: string, sessionDir: string, state: SessionSync, waitMs: number, warn: (message: string) => void,
): SyncStatus {
  const current = authFileHashes(sessionDir);
  if (!authHashesChanged(new Map(Object.entries(state.hashes)), current)) return "unchanged";
  const result = syncSessionAuthToProfile(name, profileDirFor(name), sessionDir, state.initialIdentity, { waitMs });
  if (result.status === "synced") {
    state.hashes = Object.fromEntries(current);
  } else if (!state.preserve) {
    state.preserve = true;
    warn(
      `Claude auth changes for "${name}" were not copied back because ${result.reason ?? "sync failed"}. ` +
        `Kept this session copy at ${sessionDir} for recovery.`,
    );
  }
  return result.status;
}

const SYNC_STATE = ".authmux-sync";
function saveSessionSync(directory: string, state: SessionSync): void {
  const file = path.join(directory, SYNC_STATE);
  const data = JSON.stringify(state);
  const checksum = createHash("sha256").update(data).digest("hex");
  const temp = file + "." + process.pid;
  fs.writeFileSync(temp, checksum + "\n" + data, { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
}

// Private entry point for the waiter. Derive all destinations from the original
// session path, never from the session's mutable checkpoint.
if (require.main === module) {
  const [, , mode, directory] = process.argv;
  try {
    // A profile may be nested, such as team/work.
    const name = path.relative(CLAUDE_PARALLEL_SESSION_DIR, path.dirname(directory));
    if ((mode !== "tick" && mode !== "flush" && mode !== "final") ||
        !name || path.isAbsolute(name) || name.split(path.sep).includes("..") ||
        sessionPidFromDirName(path.basename(directory)) !== process.ppid) throw new Error();
    const raw = fs.readFileSync(path.join(directory, SYNC_STATE), "utf8");
    const data = raw.slice(65);
    if (raw.slice(0, 65) !== createHash("sha256").update(data).digest("hex") + "\n") throw new Error();
    const state: SessionSync = JSON.parse(data);
    if (!state.initialIdentity || !state.hashes || typeof state.preserve !== "boolean") throw new Error();
    const final = mode === "final";
    const status = syncChanges(name, directory, state,
      mode === "tick" ? 0 : numericEnv("AUTHMUX_PARALLEL_SYNC_LOCK_WAIT_MS", DEFAULT_FINAL_LOCK_WAIT_MS),
      message => console.error("Warning:", message));
    if (final) {
      if (!state.preserve) fs.rmSync(directory, { recursive: true, force: true });
    } else {
      saveSessionSync(directory, state);
      // A held lock or changed profile can clear without another session write.
      if (status === "locked" || status === "conflict") process.exitCode = 2;
    }
  } catch {
    // Never log a parse error containing checkpoint contents.
    process.exitCode = 1;
  }
}

function duplicateOwner<T extends string | undefined>(
  value: T,
  seen: Map<string, string>,
  profile: string,
): string | undefined {
  if (!value) return undefined;
  const existing = seen.get(value);
  if (existing) return existing;
  seen.set(value, profile);
  return undefined;
}

function buildProfileEntries(profiles = getProfiles()): ParallelProfileEntry[] {
  const seenCredentialHashes = new Map<string, string>();
  const seenClaudeAccountUuids = new Map<string, string>();

  return profiles.map((p) => {
    const credentialsPath = credentialsPathForProfile(p);
    const credentialsStat = statFileIfPresent(credentialsPath);
    const credentialHash = credentialsStat ? hashFileIfPresent(credentialsPath) : undefined;
    const claudeAccount = readClaudeAccountUuid(p, credentialsStat?.mtimeMs);

    return {
      name: p,
      configDir: path.join(CLAUDE_PARALLEL_DIR, p),
      skillProfile: readSkillProfile(p) ?? "base",
      cueProfile: readCueProfile(p) ?? DEFAULT_CUE_PROFILE,
      credentialsPresent: Boolean(credentialHash),
      claudeAccountStateStale: claudeAccount.stale,
      credentialsDuplicateOf: duplicateOwner(credentialHash, seenCredentialHashes, p),
      claudeAccountDuplicateOf: duplicateOwner(claudeAccount.uuid, seenClaudeAccountUuids, p),
    };
  });
}

function sharesAccount(name: string, account: ClaudeAccount): boolean {
  return getProfiles().some(
    (other) => other !== name && readSignedInAccount(profileDirFor(other))?.accountUuid === account.accountUuid,
  );
}

/**
 * The account a profile belongs to: the recorded one, else the one it is signed
 * in to, recorded now. An account that another profile holds too is not taken:
 * one of the two is a mistaken login, and recording it would refuse the repair.
 * File times say nothing here: cue renews the tokens alone, so `.claude.json`
 * is normally the older file.
 */
function profileAccount(name: string): ClaudeAccount | undefined {
  const dir = profileDirFor(name);
  const pinned = readPinnedAccount(dir);
  if (pinned) return pinned;

  const current = readSignedInAccount(dir);
  if (!current || !statFileIfPresent(credentialsPathForProfile(name)) || sharesAccount(name, current)) return undefined;
  pinAccount(dir, current);
  return current;
}

export default class ClaudeParallel extends Command {
  static description = "Manage parallel Claude Code accounts via CLAUDE_CONFIG_DIR";
  static strict = false;

  static flags = {
    add: Flags.string({ description: "Add a new profile name" }),
    login: Flags.string({ description: "Run Claude Code login inside a parallel profile" }),
    run: Flags.string({ description: "Run Claude Code with a session-isolated parallel profile" }),
    fresh: Flags.boolean({ description: "Back up and remove existing Claude auth before --login" }),
    "require-distinct": Flags.boolean({
      description: "Fail --login if the result matches another Claude profile",
    }),
    "switch-account": Flags.boolean({
      description: "Let --login move the profile to a different Anthropic account",
    }),
    remove: Flags.string({ description: "Remove a profile" }),
    aliases: Flags.boolean({ description: "Print shell aliases for all profiles" }),
    install: Flags.boolean({ description: "Install aliases into shell rc file" }),
    sessions: Flags.boolean({ description: "List Claude parallel session copies" }),
    "clean-sessions": Flags.boolean({ description: "Remove stale inactive Claude parallel session copies" }),
    doctor: Flags.boolean({ description: "Check Claude parallel wrapper and profile health" }),
    list: Flags.boolean({ char: "l", description: "List profiles" }),
    "skill-profile": Flags.string({ description: "Soul skill profile for this Claude profile" }),
    "cue-profile": Flags.string({ description: "Cue profile used by generated claude-<name> aliases" }),
    shell: Flags.string({
      description: "Shell syntax for --aliases/--install",
      options: ["auto", "bash", "zsh", "fish"],
      default: "auto",
    }),
    json: Flags.boolean({
      description: "Emit a single JSON envelope to stdout (Theme X4).",
      default: false,
    }),
  } as const;

  static examples = [
    "agent-auth parallel --add work",
    "agent-auth parallel --add frontend --skill-profile frontend",
    "agent-auth parallel --add personal",
    "agent-auth parallel --login work",
    "agent-auth parallel --login work --fresh --require-distinct",
    "agent-auth parallel --run work -- --model opus",
    "agent-auth parallel --sessions",
    "agent-auth parallel --clean-sessions",
    "agent-auth parallel --doctor",
    "agent-auth parallel --list",
    "agent-auth parallel --aliases",
    "agent-auth parallel --install",
  ];

  private jsonMode = false;

  async run(): Promise<void> {
    const { flags, argv } = await this.parse(ClaudeParallel);
    this.jsonMode = Boolean(flags.json);
    const shell = resolveShellName(flags.shell);

    if (flags.add) {
      this.addProfile(flags.add, flags["skill-profile"], flags["cue-profile"]);
    } else if (flags.login) {
      this.loginProfile(flags.login, {
        fresh: Boolean(flags.fresh),
        requireDistinct: Boolean(flags["require-distinct"]),
        switchAccount: Boolean(flags["switch-account"]),
      });
    } else if (flags.run) {
      await this.runProfile(flags.run, {
        cueProfile: flags["cue-profile"],
        args: argv as string[],
      });
    } else if (flags.remove) {
      this.removeProfile(flags.remove);
    } else if (flags.install) {
      this.installAliases(shell);
    } else if (flags.aliases) {
      this.printAliases(shell);
    } else if (flags.sessions) {
      this.listSessions();
    } else if (flags["clean-sessions"]) {
      this.cleanSessions();
    } else if (flags.doctor) {
      this.doctor(shell);
    } else {
      this.listProfiles();
    }
  }

  private addProfile(name: string, skillProfile?: string, cueProfile?: string): void {
    const dir = path.join(CLAUDE_PARALLEL_DIR, name);
    const existed = fs.existsSync(dir);
    if (!existed) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (skillProfile) {
      writeSkillProfile(name, skillProfile);
    }
    // Deliberately does NOT fall back to `skillProfile`: a skill-profile name
    // ("base", "frontend") is not a cue-profile name, and cue hard-errors on an
    // unknown one (`cue launch: Profile "base" not found in profiles/`), which
    // leaves the generated alias unable to start at all. Only an explicit
    // `--cue-profile`, an already-recorded choice, or the sentinel default.
    const resolvedCueProfile = cueProfile ?? readCueProfile(name) ?? DEFAULT_CUE_PROFILE;
    if (cueProfile || !readCueProfile(name)) {
      writeCueProfile(name, resolvedCueProfile);
    }

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "add" as const,
        profile: name,
        dir,
        created: !existed,
        skillProfile: skillProfile ?? readSkillProfile(name) ?? "base",
        cueProfile: resolvedCueProfile,
      }));
      return;
    }

    if (existed) {
      this.log(`Profile "${name}" already exists at ${dir}`);
      if (skillProfile) {
        this.log(`  Skill profile: ${skillProfile}`);
      }
      this.log(`  Cue profile: ${resolvedCueProfile}`);
      return;
    }
    this.log(`Created profile: ${name}`);
    this.log(`  Config dir: ${dir}`);
    this.log(`  Skill profile: ${skillProfile ?? "base"}`);
    this.log(`  Cue profile: ${resolvedCueProfile}`);
    this.log(`  Run: CLAUDE_CONFIG_DIR=${dir} claude`);
    this.log(`\nTo install shell aliases: agent-auth parallel --install`);
  }

  private loginProfile(name: string, options: LoginProfileOptions): void {
    if (this.jsonMode) {
      this.error("parallel --login is interactive and does not support --json.");
    }

    const dir = profileDirFor(name);
    const existed = fs.existsSync(dir);
    if (!existed) {
      fs.mkdirSync(dir, { recursive: true });
      writeCueProfile(name, DEFAULT_CUE_PROFILE);
      this.log(`Created profile: ${name}`);
      this.log(`  Config dir: ${dir}`);
    }

    const expected = options.switchAccount ? undefined : profileAccount(name);
    const previous = readSignedInAccount(dir);
    const existingBackup = options.fresh
      ? backupProfileAuthFiles(name, "fresh-login")
      : snapshotProfileAuthFiles(name, "before-login");
    const undoLogin = (): void => {
      restoreProfileAuthBackup(existingBackup);
      if (!options.fresh) discardSnapshot(existingBackup);
    };
    if (options.fresh && existingBackup) {
      this.log(`Backed up existing Claude auth for "${name}" to ${existingBackup.dir}.`);
    }

    // Spawn the real CLI, not cue's shim: the shim routes into `cue launch`,
    // which relocates CLAUDE_CONFIG_DIR to cue's runtime dir, so the login
    // would never land in `dir`. `claude login` is not a subcommand either —
    // Claude Code takes it as the opening prompt; `auth login` is the real one.
    const claudeBin = findRealClaudeBinary();
    if (!claudeBin) {
      undoLogin();
      this.error("`claude` CLI was not found in PATH. Install Claude Code first, then retry.");
    }

    const credentialsPath = credentialsPathForProfile(name);
    const before = fs.statSync(credentialsPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (expected) {
      this.log(`"${name}" belongs to ${accountLabel(expected)}. Approve the login with that account in the browser.`);
    }
    // cmd.exe would interpret special characters in the address.
    const viaShell = needsWindowsCommandShell(claudeBin);
    const loginArgs = ["auth", "login", ...(expected?.email && !viaShell ? ["--email", expected.email] : [])];
    const result = spawnSync(claudeBin, loginArgs, {
      stdio: "inherit",
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: dir,
      },
      shell: viaShell,
    });

    if (result.error) {
      undoLogin();
      throw result.error;
    }

    if (result.status !== 0) {
      undoLogin();
      this.error(`\`claude auth login\` failed with exit code ${result.status ?? "unknown"}.`);
    }

    const after = fs.statSync(credentialsPath, { throwIfNoEntry: false });
    if (!after) {
      undoLogin();
      this.error(`Claude login completed but did not write ${credentialsPath}.`);
    }

    const wrong = foreignAccount(dir, expected);
    if (expected && wrong) {
      const wrongBackup = backupProfileAuthFiles(name, "wrong-account-login");
      undoLogin();
      this.error(
        `You signed in as ${accountLabel(wrong)}, but "${name}" belongs to ${accountLabel(expected)}. ` +
          `The profile keeps its previous login; the new one was moved to ${wrongBackup?.dir ?? "a backup directory"}. ` +
          `Switch account on claude.ai and try again, or run \`authmux parallel --login ${name} --fresh --switch-account\` ` +
          "if the profile should move to the new account.",
      );
    }

    const duplicateEntry = buildProfileEntries().find((p) => p.name === name);
    const duplicateOwner = duplicateEntry?.credentialsDuplicateOf ?? duplicateEntry?.claudeAccountDuplicateOf;
    if (options.requireDistinct && duplicateOwner) {
      const duplicateBackup = backupProfileAuthFiles(name, "duplicate-login");
      if (!options.fresh) undoLogin();
      this.error(
        `Claude login for "${name}" produced the same account as "${duplicateOwner}". ` +
          `The duplicate auth was moved to ${duplicateBackup?.dir ?? "a backup directory"}. ` +
          `Run \`authmux parallel --login ${name} --fresh --require-distinct --switch-account\` ` +
          "and choose a different Anthropic account.",
      );
    }

    markOnboarded(dir);
    const signedIn = readSignedInAccount(dir);
    // Another profile's account is recorded only when it was clearly meant:
    // asked for, or the one this profile already had.
    if (
      signedIn &&
      (options.switchAccount || previous?.accountUuid === signedIn.accountUuid || !sharesAccount(name, signedIn))
    ) {
      pinAccount(dir, signedIn);
    }
    if (!options.fresh) discardSnapshot(existingBackup);

    const suffix = after.mtimeMs > before ? "refreshed" : "present";
    this.log(`Claude credentials ${suffix} for "${name}" at ${credentialsPath}.`);
    this.warnIfProfileDuplicates(name);
  }

  private removeProfile(name: string): void {
    const dir = profileDirFor(name);
    if (!fs.existsSync(dir)) {
      this.error(`Profile "${name}" not found.`);
    }
    fs.rmSync(dir, { recursive: true });

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "remove" as const,
        profile: name,
        dir,
      }));
      return;
    }
    this.log(`Removed profile: ${name}`);
  }

  private listProfiles(): void {
    const profiles = getProfiles();
    const entries = buildProfileEntries(profiles);

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "list" as const,
        profiles: entries,
      }));
      return;
    }

    if (!profiles.length) {
      this.log("No Claude Code parallel profiles configured.");
      this.log("Add one: agent-auth parallel --add <name>");
      return;
    }
    this.log("Claude Code parallel profiles:\n");
    for (const p of entries) {
      const duplicateBits = [
        p.credentialsDuplicateOf ? `credentialsDuplicateOf=${p.credentialsDuplicateOf}` : undefined,
        p.claudeAccountDuplicateOf ? `claudeAccountDuplicateOf=${p.claudeAccountDuplicateOf}` : undefined,
        p.claudeAccountStateStale ? "claudeAccountState=stale" : undefined,
      ].filter(Boolean);
      const duplicateSuffix = duplicateBits.length ? ` ${duplicateBits.join(" ")}` : "";
      this.log(
        `  • ${p.name}  →  ${p.configDir}  skillProfile=${p.skillProfile} cueProfile=${p.cueProfile}` +
          ` credentials=${p.credentialsPresent ? "present" : "missing"}${duplicateSuffix}`,
      );
    }
    this.warnForDuplicateEntries(entries);
    this.log(`\nRun any profile: claude-<name> (after installing aliases)`);
  }

  private warnIfProfileDuplicates(name: string): void {
    const entry = buildProfileEntries().find((p) => p.name === name);
    if (!entry) return;

    if (entry.credentialsDuplicateOf || entry.claudeAccountDuplicateOf) {
      const other = entry.credentialsDuplicateOf ?? entry.claudeAccountDuplicateOf;
      this.warn(
        `Profile "${name}" uses the same Claude login as "${other}". ` +
          "Those profiles are not independent; logging in or out of one can invalidate the other.",
      );
      this.warn("Log this profile in with a different Anthropic account to run true parallel sessions.");
    }
  }

  private warnForDuplicateEntries(entries: ParallelProfileEntry[]): void {
    const duplicates = entries.filter((p) => p.credentialsDuplicateOf || p.claudeAccountDuplicateOf);
    if (!duplicates.length) return;

    for (const entry of duplicates) {
      const other = entry.credentialsDuplicateOf ?? entry.claudeAccountDuplicateOf;
      this.warn(
        `Profile "${entry.name}" shares a Claude login with "${other}". ` +
          "Use a different Anthropic account if these should run independently.",
      );
    }
  }

  private listSessions(): void {
    const sessions = listSessionEntries();
    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "sessions" as const,
        sessions,
      }));
      return;
    }

    if (!sessions.length) {
      this.log("No Claude parallel session copies found.");
      return;
    }

    this.log("Claude parallel session copies:\n");
    for (const session of sessions) {
      const pidSuffix = session.pid ? ` pid=${session.pid}` : "";
      const uuidSuffix = session.claudeAccountUuid ? ` claudeAccount=${session.claudeAccountUuid}` : "";
      this.log(
        `  ${session.profile}  ${session.active ? "active" : "inactive"}${pidSuffix}` +
          ` ageMs=${session.ageMs} credentials=${session.credentialsPresent ? "present" : "missing"}` +
          `${uuidSuffix} dir=${session.dir}`,
      );
    }
  }

  private cleanSessions(): void {
    const maxAgeMs = numericEnv("AUTHMUX_PARALLEL_STALE_SESSION_MS", DEFAULT_STALE_SESSION_MS);
    const result = cleanupStaleSessions(maxAgeMs);
    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "clean-sessions" as const,
        maxAgeMs,
        removed: result.removed,
        kept: result.kept,
      }));
      return;
    }

    this.log(`Removed ${result.removed.length} stale Claude parallel session copy/copies.`);
    if (result.kept.length) {
      this.log(`Kept ${result.kept.length} active or fresh session copy/copies.`);
    }
  }

  private doctor(shell: ShellName): void {
    const checks = this.buildDoctorChecks(shell);
    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "doctor" as const,
        shell,
        checks,
      }));
      return;
    }

    for (const check of checks) {
      this.log(`${check.status.toUpperCase()} ${check.name}: ${check.message}`);
    }
  }

  private buildDoctorChecks(shell: ShellName): ParallelDoctorCheck[] {
    const profiles = getProfiles();
    const entries = buildProfileEntries(profiles);
    const sessions = listSessionEntries();
    const staleSessions = sessions.filter((session) => !session.active && session.ageMs >= DEFAULT_STALE_SESSION_MS);
    const checks: ParallelDoctorCheck[] = [
      {
        name: "parallel-run",
        status: "ok",
        message: "`authmux parallel --run` is available.",
      },
      {
        name: "profiles",
        status: profiles.length ? "ok" : "warn",
        message: profiles.length
          ? `${profiles.length} Claude parallel profile(s) configured.`
          : "No Claude parallel profiles configured.",
      },
      {
        name: "claude-cli",
        status: commandExists("claude") ? "ok" : "warn",
        message: commandExists("claude")
          ? "`claude` is available in PATH."
          : "`claude` was not found in PATH; profile launch will fail until Claude Code is installed.",
      },
      {
        name: "cue-cli",
        status: commandExists("cue") ? "ok" : "warn",
        message: commandExists("cue")
          ? "`cue` is available for profile launches."
          : "`cue` was not found; wrappers will fall back to direct `claude` launch.",
      },
      {
        name: "sessions",
        status: staleSessions.length ? "warn" : "ok",
        message: staleSessions.length
          ? `${staleSessions.length} stale inactive session copy/copies can be removed with \`authmux parallel --clean-sessions\`.`
          : `${sessions.length} session copy/copies found; none are stale.`,
      },
    ];

    for (const entry of entries) {
      checks.push({
        name: `credentials:${entry.name}`,
        status: entry.credentialsPresent ? "ok" : "warn",
        message: entry.credentialsPresent
          ? `Credentials present for "${entry.name}".`
          : `Credentials missing for "${entry.name}"; run \`claude-${entry.name}\` or \`authmux parallel --login ${entry.name}\`.`,
      });

      const pinned = readPinnedAccount(entry.configDir);
      const foreign = foreignAccount(entry.configDir, pinned);
      if (pinned && foreign) {
        checks.push({
          name: `account:${entry.name}`,
          status: "warn",
          message:
            `"${entry.name}" belongs to ${accountLabel(pinned)} but is signed in as ${accountLabel(foreign)}; ` +
            `run \`authmux parallel --login ${entry.name} --fresh\`, with \`--switch-account\` to keep the new account.`,
        });
      }

      if (entry.credentialsDuplicateOf || entry.claudeAccountDuplicateOf) {
        const other = entry.credentialsDuplicateOf ?? entry.claudeAccountDuplicateOf;
        checks.push({
          name: `duplicate:${entry.name}`,
          status: "warn",
          message: `"${entry.name}" shares Claude auth with "${other}".`,
        });
      }
    }

    checks.push(...this.wrapperDoctorChecks(shell, profiles));
    return checks;
  }

  private wrapperDoctorChecks(shell: ShellName, profiles: string[]): ParallelDoctorCheck[] {
    if (!profiles.length) return [];

    if (shell === "fish") {
      return profiles.map((profile): ParallelDoctorCheck => {
        const file = path.join(fishFunctionsDir(), `claude-${profile}.fish`);
        if (!fs.existsSync(file)) {
          return {
            name: `wrapper:${profile}`,
            status: "warn",
            message: `Fish function ${file} is not installed.`,
          };
        }

        const body = fs.readFileSync(file, "utf8");
        const ok = body.includes("authmux parallel --run");
        return {
          name: `wrapper:${profile}`,
          status: ok ? "ok" : "error",
          message: ok
            ? `Fish function for "${profile}" uses session-isolated runner.`
            : `Fish function for "${profile}" is stale; run \`authmux parallel --install --shell fish\`.`,
        };
      });
    }

    const rc = shellRcPath(shell);
    if (!fs.existsSync(rc)) {
      return [{
        name: "wrapper",
        status: "warn",
        message: `${rc} does not exist.`,
      }];
    }

    const body = fs.readFileSync(rc, "utf8");
    const ok = body.includes("authmux parallel --run");
    return [{
      name: "wrapper",
      status: ok ? "ok" : "error",
      message: ok
        ? `${rc} uses session-isolated runner.`
        : `${rc} has stale Claude parallel aliases; run \`authmux parallel --install --shell ${shell}\`.`,
    }];
  }

  private resolveLaunchCommand(cueProfile: string, args: string[]): LaunchCommand {
    if (commandExists("cue") && !process.env.AUTHMUX_SKIP_CUE_LAUNCH) {
      if (cueProfile === "pick") {
        return {
          command: "cue",
          args: ["launch", "claude", "--cue-pick", ...args],
        };
      }
      return {
        command: "cue",
        args: ["launch", "claude", "--cue-profile", cueProfile, ...args],
      };
    }

    return {
      command: "claude",
      args,
    };
  }

  private async runProfile(
    name: string,
    options: { cueProfile?: string; args: string[] },
  ): Promise<void> {
    if (this.jsonMode) {
      this.error("parallel --run is interactive and does not support --json.");
    }

    const profileDir = profileDirFor(name);
    if (!fs.existsSync(profileDir)) {
      this.error(`Profile "${name}" not found.`);
    }

    cleanupStaleSessions();
    const sessionDir = createProfileSessionDir(name);
    copyProfileToSession(profileDir, sessionDir);
    preselectOrganization(sessionDir, profileAccount(name));
    markOnboarded(sessionDir);
    const state: SessionSync = {
      initialIdentity: readAuthIdentity(sessionDir),
      hashes: Object.fromEntries(authFileHashes(sessionDir)),
      preserve: false,
    };
    const cueProfile = options.cueProfile ?? readCueProfile(name) ?? DEFAULT_CUE_PROFILE;
    const launch = this.resolveLaunchCommand(cueProfile, options.args);
    const exec = lightLauncher();
    if (exec) {
      try {
        saveSessionSync(sessionDir, state);
        exec([process.execPath, __filename, sessionDir, String(SESSION_SYNC_INTERVAL_MS / 1000),
          launch.command, ...launch.args]);
      } catch {
        // If handoff preparation fails, the original launcher still owns the session.
      }
    }

    const syncIfChanged = (waitMs: number) =>
      syncChanges(name, sessionDir, state, waitMs, message => this.warn(message));
    let interval: NodeJS.Timeout | undefined;
    try {
      const child = spawn(launch.command, launch.args, {
        stdio: "inherit",
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: sessionDir,
        },
      });

      interval = setInterval(() => syncIfChanged(0), SESSION_SYNC_INTERVAL_MS);
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal }));
      });

      syncIfChanged(numericEnv("AUTHMUX_PARALLEL_SYNC_LOCK_WAIT_MS", DEFAULT_FINAL_LOCK_WAIT_MS));

      if (result.signal) {
        this.error(`${launch.command} was terminated by signal ${result.signal}.`);
      }
      if (result.code && result.code !== 0) {
        this.exit(result.code);
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        this.error(`\`${launch.command}\` was not found in PATH.`);
      }
      throw error;
    } finally {
      if (interval) clearInterval(interval);
      if (!state.preserve) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    }
  }

  private generateBashAliases(): string {
    const profiles = getProfiles();
    if (!profiles.length) return "";
    const lines = [
      "# Claude Code parallel accounts (managed by agent-auth)",
      "__authmux_claude_account() {",
      "  local name=\"$1\"",
      "  local skill_profile=\"${2:-base}\"",
      `  local cue_profile="\${3:-${DEFAULT_CUE_PROFILE}}"`,
      "  shift 3",
      "  local dir=\"$HOME/.claude-accounts/$name\"",
      "  command authmux skills activate \"$skill_profile\" --agent claude --target \"$dir/skills\" >/dev/null 2>&1 || true",
      "  if [ \"${1:-}\" = \"login\" ]; then",
      "    command authmux parallel --login \"$name\" --fresh --require-distinct",
      "    return $?",
      "  fi",
      "  if [ \"${1:-}\" = \"logout\" ]; then",
      "    CLAUDE_CONFIG_DIR=\"$dir\" command claude \"$@\"",
      "    return $?",
      "  fi",
      "  if [ \"$#\" -eq 0 ] && [ ! -s \"$dir/.credentials.json\" ]; then",
      "    command authmux parallel --login \"$name\" --fresh --require-distinct || return $?",
      "  fi",
      "  command authmux parallel --run \"$name\" --cue-profile \"$cue_profile\" -- \"$@\"",
      "}",
      ...profiles.map((p) => {
        const skillProfile = readSkillProfile(p) ?? "base";
        const cueProfile = readCueProfile(p) ?? DEFAULT_CUE_PROFILE;
        return `alias claude-${p}="__authmux_claude_account ${shellQuote(p)} ${shellQuote(skillProfile)} ${shellQuote(cueProfile)}"`;
      }),
    ];
    return lines.join("\n");
  }

  private generateFishFunction(profile: string): string {
    const skillProfile = readSkillProfile(profile) ?? "base";
    const cueProfile = readCueProfile(profile) ?? DEFAULT_CUE_PROFILE;
    const lines = [
      `function claude-${profile} --description ${fishQuote(`Claude Code with ${profile} config`)}`,
      `    set -l name ${fishQuote(profile)}`,
      `    set -l skill_profile ${fishQuote(skillProfile)}`,
      `    set -l cue_profile ${fishQuote(cueProfile)}`,
      "    set -l dir \"$HOME/.claude-accounts/$name\"",
      "    command authmux skills activate \"$skill_profile\" --agent claude --target \"$dir/skills\" >/dev/null 2>&1; or true",
      "    set -lx CLAUDE_CONFIG_DIR \"$dir\"",
      "    if set -q argv[1]; and test \"$argv[1]\" = login",
      "        command authmux parallel --login \"$name\" --fresh --require-distinct",
      "        return $status",
      "    end",
      "    if set -q argv[1]; and test \"$argv[1]\" = logout",
      "        command claude $argv",
      "        return $status",
      "    end",
      "    if not set -q argv[1]; and not test -s \"$dir/.credentials.json\"",
      "        command authmux parallel --login \"$name\" --fresh --require-distinct",
      "        or return $status",
      "    end",
      "    command authmux parallel --run \"$name\" --cue-profile \"$cue_profile\" -- $argv",
      "end",
    ];
    return lines.join("\n");
  }

  private generateAliases(shell: ShellName): string {
    if (shell === "fish") {
      return getProfiles().map((p) => this.generateFishFunction(p)).join("\n\n");
    }
    return this.generateBashAliases();
  }

  private printAliases(shell: ShellName): void {
    const aliases = this.generateAliases(shell);
    const profiles = getProfiles();

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "aliases" as const,
        shell,
        profiles,
        aliases,
      }));
      return;
    }

    if (!aliases) {
      this.log("No profiles. Add one first: agent-auth parallel --add <name>");
      return;
    }
    this.log(aliases);
  }

  private installAliases(shell: ShellName): void {
    const profiles = getProfiles();
    if (!profiles.length) {
      this.error("No profiles. Add one first: agent-auth parallel --add <name>");
    }

    if (shell === "fish") {
      this.installFishFunctions(profiles);
      return;
    }

    const rc = shellRcPath(shell);
    const marker = "# >>> agent-auth parallel >>>";
    const endMarker = "# <<< agent-auth parallel <<<";
    const block = [marker, this.generateAliases(shell), endMarker].join("\n");

    let content = "";
    if (fs.existsSync(rc)) {
      content = fs.readFileSync(rc, "utf-8");
      const startIdx = content.indexOf(marker);
      const endIdx = content.indexOf(endMarker);
      if (startIdx !== -1 && endIdx !== -1) {
        content = content.slice(0, startIdx) + content.slice(endIdx + endMarker.length + 1);
      }
    }

    content = content.trimEnd() + "\n\n" + block + "\n";
    fs.writeFileSync(rc, content);

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "install" as const,
        shell,
        rc,
        profiles,
      }));
      return;
    }
    this.log(`Installed aliases in ${rc}`);
    this.log(`Run: source ${rc}`);
    this.log(`\nAvailable commands:`);
    for (const p of profiles) {
      this.log(`  claude-${p}`);
    }
  }

  private installFishFunctions(profiles: string[]): void {
    const functionsDir = fishFunctionsDir();
    fs.mkdirSync(functionsDir, { recursive: true });
    const files = profiles.map((p) => {
      const file = path.join(functionsDir, `claude-${p}.fish`);
      fs.writeFileSync(file, `${this.generateFishFunction(p)}\n`);
      return file;
    });

    if (this.jsonMode) {
      writeJsonEnvelope(jsonSuccess({
        action: "install" as const,
        shell: "fish" as const,
        functionsDir,
        files,
        profiles,
      }));
      return;
    }

    this.log(`Installed Fish functions in ${functionsDir}`);
    this.log(`\nAvailable commands:`);
    for (const p of profiles) {
      this.log(`  claude-${p}`);
    }
  }
}
