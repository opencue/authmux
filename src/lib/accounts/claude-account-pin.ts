/**
 * Which Anthropic account a parallel profile belongs to. Claude Code's `/login`
 * takes whatever account the browser happens to be signed in to, so without a
 * record one wrong click silently turns profile A into a copy of profile B.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const PIN_FILE = ".authmux-account.json";

export type ClaudeAccount = {
  accountUuid: string;
  email?: string;
  organizationUuid?: string;
};

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The account a Claude config dir is signed in to, from its `.claude.json`. */
export function readSignedInAccount(dir: string): ClaudeAccount | undefined {
  const oauth = readJson(path.join(dir, ".claude.json"))?.oauthAccount as Record<string, unknown> | undefined;
  const accountUuid = text(oauth?.accountUuid);
  if (!accountUuid) return undefined;
  return { accountUuid, email: text(oauth?.emailAddress), organizationUuid: text(oauth?.organizationUuid) };
}

export function readPinnedAccount(profileDir: string): ClaudeAccount | undefined {
  const pin = readJson(path.join(profileDir, PIN_FILE));
  const accountUuid = text(pin?.accountUuid);
  if (!accountUuid) return undefined;
  return { accountUuid, email: text(pin?.email), organizationUuid: text(pin?.organizationUuid) };
}

export function pinAccount(profileDir: string, account: ClaudeAccount): void {
  writeJson(path.join(profileDir, PIN_FILE), account);
}

/** The profile's account: the recorded one, else the one it is signed in to (recorded now). */
export function ensurePinnedAccount(profileDir: string): ClaudeAccount | undefined {
  const pinned = readPinnedAccount(profileDir);
  if (pinned) return pinned;
  const current = readSignedInAccount(profileDir);
  if (current) pinAccount(profileDir, current);
  return current;
}

/** The account `dir` is signed in to, when that is not the expected one. */
export function foreignAccount(dir: string, expected: ClaudeAccount | undefined): ClaudeAccount | undefined {
  const actual = readSignedInAccount(dir);
  return expected && actual && actual.accountUuid !== expected.accountUuid ? actual : undefined;
}

export function accountLabel(account: ClaudeAccount): string {
  return account.email ?? account.accountUuid;
}

/**
 * Makes `/login` inside a session preselect the profile's organization. It is
 * only a preselection (Claude Code enforces it from managed settings alone), so
 * a value the user set stays, and unreadable settings are left untouched.
 */
export function preselectOrganization(sessionDir: string, account: ClaudeAccount | undefined): void {
  if (!account?.organizationUuid) return;
  const file = path.join(sessionDir, "settings.json");
  const settings = fs.existsSync(file) ? readJson(file) : {};
  if (!settings || settings.forceLoginOrgUUID !== undefined) return;
  writeJson(file, { ...settings, forceLoginOrgUUID: account.organizationUuid });
}
