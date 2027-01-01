import { spawnSync } from "node:child_process";

// Embed the script so tsc ships it with the CLI. Keep the agent in our foreground
// process group. A caught SIGINT resets on exec, an ignored one would survive.
const waiter = `
import os, _signal as signal, sys, time
node, helper, directory, interval, command = sys.argv[1:6]
interval = float(interval)
if sys.platform == "linux":
    try:
        with open("/proc/self/comm", "w") as comm:
            comm.write("authmux-run")
    except OSError:
        pass

closing = []
def shutdown(sig, frame):
    closing.append(sig)

signal.signal(signal.SIGINT, lambda *_: None)
# Inherited by the sync, so that "stty tostop" cannot stop it while it warns.
signal.signal(signal.SIGTTOU, signal.SIG_IGN)
signal.signal(signal.SIGHUP, shutdown)
signal.signal(signal.SIGTERM, shutdown)

def stamp(name):
    try:
        s = os.stat(os.path.join(directory, name))
        return s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns
    except FileNotFoundError:
        return None
    except OSError:
        return object()

def snapshot():
    return stamp(".credentials.json"), stamp(".claude.json")

def sync(mode):
    try:
        # A group of its own: Ctrl-C is for the agent and must not stop a sync that holds the lock.
        pid = os.posix_spawn(node, [node, helper, mode, directory], os.environ, setpgroup=0)
        return os.waitpid(pid, 0)[1] == 0
    except OSError:
        return False

def run():
    previous = snapshot()
    try:
        pid = os.posix_spawnp(command, sys.argv[5:], dict(os.environ, CLAUDE_CONFIG_DIR=directory),
                              setsigdef=(signal.SIGPIPE, signal.SIGTTOU))
    except FileNotFoundError:
        print("Error: \x60" + command + "\x60 was not found in PATH.", file=sys.stderr)
        return 2
    except OSError as error:
        print("Error:", command, error.strerror, file=sys.stderr)
        return 1

    check = time.monotonic() + interval
    failed, pause, retry = None, interval, 0
    while True:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            if os.WIFSIGNALED(status):
                number = os.WTERMSIG(status)
                sig = next((name for name in dir(signal) if name.startswith("SIG") and
                            not name.startswith("SIG_") and getattr(signal, name) == number), str(number))
                print("Error:", command, "was terminated by signal " + sig + ".", file=sys.stderr)
                return 2
            return os.WEXITSTATUS(status)
        now = time.monotonic()
        if closing:
            try:
                os.kill(pid, closing.pop(0))
                os.kill(pid, signal.SIGCONT)
            except ProcessLookupError:
                pass
            # A child may handle or ignore shutdown. Flush now without deleting
            # its working directory, then sync again after it actually exits.
            sync("flush")
        if now >= check:
            check = now + interval
            current = snapshot()
            if current != failed:
                failed, pause, retry = None, interval, 0
            if current != previous and now >= retry:
                if sync("tick"):
                    previous = current
                else:
                    # A lock clears soon, a conflict may stay for the whole session.
                    failed, pause = current, min(pause * 2, 60)
                    retry = time.monotonic() + pause
        time.sleep(0.2)

try:
    sys.exit(run())
finally:
    if not sync("final"):
        print("Warning: Claude auth sync failed. Kept this session copy at", directory, "for recovery.", file=sys.stderr)
`;

export function lightLauncher(): ((args: string[]) => void) | undefined {
  if (!["linux", "darwin"].includes(process.platform) || process.env.AUTHMUX_PARALLEL_LIGHT === "0" ||
      typeof process.execve !== "function") return;
  const probe = spawnSync("python3", ["-IS", "-c",
    "import os, _signal, sys, time; os.posix_spawnp; print(sys.executable)"],
    { encoding: "utf8", timeout: 2000 });
  if (probe.status !== 0 || !probe.stdout.trim()) return;
  const python = probe.stdout.trim();
  return (args) => process.execve!(python, [python, "-IS", "-c", waiter, ...args], process.env as Record<string, string>);
}
