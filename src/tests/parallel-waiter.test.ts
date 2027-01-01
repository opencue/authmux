import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const linux = process.platform === "linux";
const skip = !(linux || process.platform === "darwin") || typeof process.execve !== "function" ||
  spawnSync("python3", ["-IS", "-c", "import os; os.posix_spawnp"]).status !== 0;

const agent = `#!/bin/sh
dir="$CLAUDE_CONFIG_DIR"
login() {
  echo "{\\"claudeAiOauth\\":{\\"refreshToken\\":\\"$1\\"}}" > "$dir/.credentials.json"
  echo '{"oauthAccount":{"accountUuid":"a"}}' > "$dir/.claude.json"
}
trap 'login closed; exit 23' HUP TERM
echo "$dir" > "$HOME/session"
echo $$ > "$HOME/ready"
[ -z "$IGNORE_HUP" ] || trap 'echo hup > "$HOME/hup"' HUP
while [ ! -f "$HOME/action-$$" ]; do sleep .05; done
case "$(cat "$HOME/action-$$")" in
  die) kill -KILL $$ ;;
  other) login other; exit 0 ;;
  exit) login final; exit 37 ;;
esac
`;

async function until(predicate: () => boolean, info: () => string) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(50);
  }
  assert.fail("Timed out. " + info());
}

function fixture(t: TestContext, name = "work", extra: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "authmux-waiter-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profile = path.join(home, ".claude-accounts", name);
  fs.mkdirSync(profile, { recursive: true });
  const credentials = path.join(profile, ".credentials.json");
  fs.writeFileSync(credentials, '{"claudeAiOauth":{"refreshToken":"initial"}}');
  fs.writeFileSync(path.join(profile, ".claude.json"), '{"oauthAccount":{"accountUuid":"a"}}');
  fs.writeFileSync(path.join(home, "claude"), agent, { mode: 0o755 });
  const token = () => JSON.parse(fs.readFileSync(credentials, "utf8")).claudeAiOauth.refreshToken;

  function start(light = true, search = home + ":" + process.env.PATH) {
    const child = spawn(process.execPath, [path.resolve(__dirname, "../index.js"), "parallel", "--run", name], {
      env: { ...process.env, ...extra,HOME: home, PATH: search, AUTHMUX_SKIP_CUE_LAUNCH: "1",
        AUTHMUX_PARALLEL_LIGHT: light ? "1" : "0", AUTHMUX_PARALLEL_SYNC_LOCK_WAIT_MS: "50" },
      timeout: 20000,
    });
    let output = "";
    child.stderr.on("data", chunk => output += chunk);
    child.stdout.resume();
    const done = new Promise<number | null>(resolve => child.on("close", resolve));
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
    const read = (file: string) => fs.readFileSync(path.join(home, file), "utf8").trim();
    let pid: number;
    async function ready() {
      await until(() => !!fs.statSync(path.join(home, "ready"), { throwIfNoEntry: false })?.size, () => output);
      pid = Number(read("ready"));
      fs.unlinkSync(path.join(home, "ready"));
      return { dir: read("session"), pid };
    }
    const finish = (action: string) => fs.writeFileSync(path.join(home, "action-" + pid), action);
    return { child, done, ready, finish, output: () => output };
  }
  return { home, start, token };
}

function pss(pid: number) {
  return Number(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").match(/^Pss:\s+(\d+)/m)?.[1]);
}

test("parallel --run replaces Node and syncs during the run and on exit", { skip }, async t => {
  const { start, token } = fixture(t);
  const run = start();
  const { dir, pid } = await run.ready();
  const launcher = run.child.pid!;
  if (linux) {
    // The test runner itself is Node. Check the entire chain up to the CLI boundary.
    assert.match(fs.readFileSync(`/proc/${pid}/status`, "utf8"), new RegExp(`^PPid:\\s+${launcher}$`, "m"));
    assert.match(fs.readlinkSync(`/proc/${launcher}/exe`), /python/i);
    assert.equal(fs.readFileSync(`/proc/${launcher}/comm`, "utf8").trim(), "authmux-run");
    t.diagnostic(`Light waiter PSS ${pss(launcher)} kB`);
  }
  const state = path.join(dir, ".authmux-sync");
  assert.equal(fs.statSync(state).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(state, "utf8"), /refreshToken|"initial"/);
  fs.writeFileSync(path.join(dir, ".credentials.json"), '{"claudeAiOauth":{"refreshToken":"middle"}}');
  fs.writeFileSync(path.join(dir, ".claude.json"), '{"oauthAccount":{"accountUuid":"a"}}');
  await until(() => token() === "middle", run.output);
  run.finish("exit");
  assert.equal(await run.done, 37, run.output());
  assert.equal(token(), "final");
  assert.ok(!fs.existsSync(dir));
});

for (const signal of ["SIGHUP", "SIGTERM"] as const) {
  test(`parallel --run syncs the agent's last write after ${signal}`, { skip }, async t => {
    const { start, token } = fixture(t);
    const run = start();
    const { dir } = await run.ready();
    run.child.kill(signal);
    assert.equal(await run.done, 23, run.output());
    assert.equal(token(), "closed");
    assert.ok(!fs.existsSync(dir));
  });
}

test("a later TERM reaches an agent that handled HUP and went on", { skip }, async t => {
  const { home, start } = fixture(t, "work", { IGNORE_HUP: "1" });
  const run = start();
  // "ready" comes just before the trap; wait for the loop behind it.
  await run.ready();
  await sleep(500);
  run.child.kill("SIGHUP");
  await until(() => fs.existsSync(path.join(home, "hup")), run.output);
  assert.equal(run.child.exitCode, null, run.output());
  run.child.kill("SIGTERM");
  assert.equal(await run.done, 23, run.output());
});

test("a nested profile name syncs too", { skip }, async t => {
  const { start, token } = fixture(t, "team/work");
  const run = start();
  const { dir } = await run.ready();
  run.finish("exit");
  assert.equal(await run.done, 37, run.output());
  assert.equal(token(), "final");
  assert.ok(!fs.existsSync(dir));
});

for (const problem of ["missing", "damaged", "locked"]) {
  test(`parallel --run keeps the session when ${problem}`, { skip }, async t => {
    const { home, start, token } = fixture(t);
    const run = start();
    const { dir } = await run.ready();
    const file = path.join(dir, ".authmux-sync");
    if (problem === "missing") fs.unlinkSync(file);
    if (problem === "damaged") fs.writeFileSync(file, "{}");
    if (problem === "locked") fs.mkdirSync(path.join(home, ".claude-accounts-locks", "d29yaw.sync.lock"), { recursive: true });
    run.finish("exit");
    assert.equal(await run.done, 37);
    assert.equal(token(), "initial");
    assert.ok(fs.existsSync(dir));
    assert.match(run.output(), /for recovery/);
  });
}

test("parallel --run reports death by signal", { skip }, async t => {
  const { start } = fixture(t);
  const codes = [];
  for (const light of [true, false]) {
    const run = start(light);
    await run.ready();
    run.finish("die");
    codes.push(await run.done);
    assert.match(run.output(), /claude was terminated by signal SIGKILL\./);
  }
  assert.deepEqual(codes, [2, 2], "the same exit code as the original launcher");
});

test("parallel --run reports a missing binary", { skip }, async t => {
  const { home, start } = fixture(t);
  fs.unlinkSync(path.join(home, "claude"));
  const python = spawnSync("python3", ["-IS", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  fs.symlinkSync(python.stdout.trim(), path.join(home, "python3"));
  for (const light of [true, false]) {
    const run = start(light, home);
    assert.equal(await run.done, 2, run.output());
    assert.ok(run.output().includes("`claude` was not found in PATH."), run.output());
  }
});

test("parallel --run can retain the original launcher", { skip: process.platform === "win32" }, async t => {
  const { start, token } = fixture(t);
  const run = start(false);
  await run.ready();
  if (linux) t.diagnostic(`Original launcher PSS ${pss(run.child.pid!)} kB`);
  run.finish("exit");
  assert.equal(await run.done, 37);
  assert.equal(token(), "final");
});

test("two waiters isolate sessions and keep the newer login", { skip }, async t => {
  const { start, token } = fixture(t);
  const first = start();
  const a = await first.ready();
  const second = start();
  const b = await second.ready();
  assert.notEqual(a.dir, b.dir);
  fs.writeFileSync(path.join(a.dir, ".credentials.json"),
    '{"claudeAiOauth":{"refreshToken":"newer","expiresAt":5000}}');
  fs.writeFileSync(path.join(a.dir, ".claude.json"), '{"oauthAccount":{"accountUuid":"a"}}');
  await until(() => token() === "newer", first.output);
  first.finish("unchanged");
  assert.equal(await first.done, 0);
  assert.ok(fs.existsSync(b.dir));
  second.finish("other");
  assert.equal(await second.done, 0);
  assert.equal(token(), "newer");
});

test("a locked tick retries without another write and keeps the recovery copy", { skip }, async t => {
  const { home, start, token } = fixture(t);
  const run = start();
  const { dir } = await run.ready();
  const lock = path.join(home, ".claude-accounts-locks", "d29yaw.sync.lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(dir, ".credentials.json"), '{"claudeAiOauth":{"refreshToken":"retry"}}');
  await until(() => run.output().includes("sync lock is held"), run.output);
  fs.rmdirSync(lock);
  await until(() => token() === "retry", run.output);
  run.finish("unchanged");
  assert.equal(await run.done, 0);
  assert.equal(run.output().match(/for recovery/g)?.length, 1);
  assert.ok(fs.existsSync(dir));
});

test("missing python3 falls back to Node", { skip: process.platform === "win32" }, async t => {
  const { home, start, token } = fixture(t);
  for (const name of ["cat", "sleep"]) {
    fs.symlinkSync(path.join("/bin", name), path.join(home, name));
  }
  const run = start(true, home);
  const { dir } = await run.ready();
  assert.ok(!fs.existsSync(path.join(dir, ".authmux-sync")));
  run.finish("exit");
  assert.equal(await run.done, 37, run.output());
  assert.equal(token(), "final");
});
