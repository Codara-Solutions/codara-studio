// One isolated SSH exec. No remote install, credentials, profile lookup or
// transcript search. The tmux client must have inherited this shell's tag.
// It only reads: the screen, and an already open interactive Codex rollout.
export const AGENT_PROBE = String.raw`
import hashlib, json, os, re, stat, subprocess, sys

q = json.load(sys.stdin)
target = "=" + q["name"]
runtime = q["runtime"]
os.environ["PATH"] += ":/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/snap/bin:" + os.path.expanduser("~/.local/bin")

def require(ok):
    if not ok:
        sys.exit(3)

def tmux(*args):
    return subprocess.check_output(["tmux", "-L", "codara", "-f", "/dev/null", *args],
        timeout=1).decode("utf-8").rstrip("\n")

def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

def inspect():
    fields = tmux("list-panes", "-s", "-t", target, "-F",
        "#{session_name} #{session_created} #{session_attached} #{pane_id} #{pane_pid} #{pane_tty} #{pane_dead} #{pane_in_mode}")
    name, born, count, pane, pid, tty, dead, mode = fields.split()
    require(name == q["name"] and count == "1" and dead == mode == "0" and re.fullmatch(r"%\d+", pane))
    require(not q.get("createdAt") or int(born) * 1000 == q["createdAt"])
    client = int(tmux("list-clients", "-t", target, "-F", "#{client_pid}"))
    tag = ("SPARK_CHAT_CHANNEL=" + q["channel"]).encode()
    require(tag in open("/proc/%d/environ" % client, "rb").read(131072).split(b"\0"))
    proc = "/proc/" + str(int(pid))
    exe = os.path.basename(os.readlink(proc + "/exe"))
    if exe == "node":
        script = open(proc + "/cmdline", "rb").read(4096).split(b"\0")[1]
        require(os.path.basename(script).decode() in (runtime, runtime + ".js", "cli.js"))
        if runtime == "codex":
            children = open(proc + "/task/" + pid + "/children").read().split()
            require(len(children) == 1)
            proc = "/proc/" + str(int(children[0]))
            exe = os.path.basename(os.readlink(proc + "/exe"))
    require(exe == runtime or exe == "node" and runtime != "codex")
    status = open(proc + "/stat").read().rsplit(")", 1)[1].split()
    require(status[0] not in ("Z", "T") and status[2] == status[5] == pid)
    require(os.readlink(proc + "/fd/0") == tty and os.path.samefile(proc + "/cwd", q["cwd"]))
    return fields + " " + str(client) + " " + proc + " " + status[19], proc, pane

def rollout(proc):
    uuid = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
    files = []
    for entry in os.scandir(proc + "/fd"):
        try:
            path = os.readlink(entry.path)
        except FileNotFoundError:
            continue
        match = re.search(r"/sessions/\d{4}/\d\d/\d\d/rollout-[^/]+-(" + uuid + r")(?:_" + uuid + r")?\.jsonl$", path)
        if match:
            files.append((entry.path, match[1]))
    if len(files) != 1:
        return None, None
    path, session = files[0]
    require(stat.S_ISREG(os.stat(path).st_mode))
    f = open(path, "rb")
    header = json.loads(f.readline(1024 * 1024))
    meta = header["payload"]
    require(header["type"] == "session_meta" and session == meta["id"] and os.path.samefile(meta["cwd"], q["cwd"]))
    require(meta.get("thread_source") != "subagent" and (meta["source"] == "cli" or
        meta["source"] == "vscode" and meta.get("originator") == "codex-tui"))
    s = os.fstat(f.fileno())
    return f, [session, str(s.st_dev), str(s.st_ino), s.st_size, str(s.st_mtime_ns)]

def recent(f, size):
    start = max(0, size - 1024 * 1024)
    f.seek(start)
    if start:
        f.readline(size - start)
    messages, usage = [], None
    while f.tell() < size:
        line = f.readline(size - f.tell())
        require(line.endswith(b"\n"))
        row = json.loads(line)
        p = row.get("payload")
        if row.get("type") != "event_msg" or not isinstance(p, dict):
            continue
        kind = p.get("type")
        if kind == "thread_rolled_back":
            messages, usage = [], None
        if kind == "token_count" and isinstance(p.get("info"), dict):
            total = p["info"].get("total_token_usage") or {}
            usage = [total.get("input_tokens"), total.get("output_tokens")]
        text = p.get("message") if kind in ("user_message", "agent_message") else None
        if kind == "task_complete" and p.get("last_agent_message"):
            if not messages or messages[-1][:2] != ["assistant", p["last_agent_message"]]:
                text = p["last_agent_message"]
        if isinstance(text, str):
            messages.append(["user" if kind == "user_message" else "assistant", text[:16000], row.get("timestamp")])
    budget = 128 * 1024
    kept = []
    for message in reversed(messages[-32:]):
        budget -= len(message[1].encode())
        if budget < 0:
            break
        kept.append(message)
    return dict(messages=kept[::-1], usage=usage)

owner, proc, pane = inspect()
f, stamp = rollout(proc) if runtime == "codex" else (None, None)
screen = tmux("capture-pane", "-e", "-p", "-t", pane)
key = digest(json.dumps([owner, stamp, screen]))
if key == q.get("known"):
    print(json.dumps(dict(unchanged=key)))
    sys.exit(0)
result = recent(f, stamp[3]) if f else {}
require(inspect()[0] == owner)
print(json.dumps(dict(result, screen=screen, key=key), ensure_ascii=False))
`;
