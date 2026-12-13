// One isolated SSH exec. No remote install, credentials, profile lookup or
// transcript search. The tmux client must have inherited this shell's tag.
// Only an already open interactive Codex rollout can authorize a write.
export const CHAT_PROBE = String.raw`
import hashlib, json, os, re, stat, subprocess, sys

q = json.load(sys.stdin)
target = "=" + q["name"]
runtime = q["runtime"]
os.environ["PATH"] += ":/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/snap/bin:" + os.path.expanduser("~/.local/bin")

def require(ok):
    if not ok:
        sys.exit(3)

def tmux(*args, data=b""):
    return subprocess.check_output(["tmux", "-L", "codara", "-f", "/dev/null", *args],
        input=data, timeout=1).decode("utf-8").rstrip("\n")

def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

def inspect():
    fields = tmux("list-panes", "-s", "-t", target, "-F",
        "#{session_name} #{session_created} #{session_attached} #{pane_id} #{pane_pid} #{pane_tty} #{pane_dead} #{pane_in_mode} #{pane_width} #{pane_height}")
    name, born, count, pane, pid, tty, dead, mode, cols, rows = fields.split()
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
    return fields + " " + str(client) + " " + proc + " " + status[19], proc, pane, int(cols), int(rows)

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
    messages, usage, idle, received = [], None, False, False
    while f.tell() < size:
        offset = f.tell()
        line = f.readline(size - offset)
        require(line.endswith(b"\n"))
        row = json.loads(line)
        p = row.get("payload")
        if row.get("type") != "event_msg" or not isinstance(p, dict):
            continue
        kind = p.get("type")
        if kind == "thread_rolled_back":
            messages, usage, idle = [], None, False
        if kind in ("task_started", "user_message"):
            idle = False
        if kind in ("task_complete", "turn_aborted"):
            idle = True
        if kind == "token_count" and isinstance(p.get("info"), dict):
            total = p["info"].get("total_token_usage") or {}
            usage = [total.get("input_tokens"), total.get("output_tokens")]
        text = p.get("message") if kind in ("user_message", "agent_message") else None
        if kind == "task_complete" and p.get("last_agent_message"):
            if not messages or messages[-1][:2] != ["assistant", p["last_agent_message"]]:
                text = p["last_agent_message"]
        if isinstance(text, str):
            if kind == "user_message" and q.get("receipt") and offset >= q["receipt"]["offset"]:
                received |= digest(text.strip()) == q["receipt"]["hash"]
            messages.append(["user" if kind == "user_message" else "assistant", text[:16000], row.get("timestamp")])
    budget = 128 * 1024
    kept = []
    for message in reversed(messages[-32:]):
        budget -= len(message[1].encode())
        if budget < 0:
            break
        kept.append(message)
    return dict(messages=kept[::-1], usage=usage, idle=idle, received=received)

owner, proc, pane, cols, rows = inspect()
require(0 < cols <= 600 and 0 < rows <= 250)
f, stamp = rollout(proc) if runtime == "codex" else (None, None)
identity = digest(json.dumps([owner, stamp and stamp[:3]]))
screen = tmux("capture-pane", "-e", "-p", "-t", pane)
key = digest(json.dumps([owner, stamp, screen]))
if key == q.get("known"):
    print(json.dumps(dict(unchanged=key)))
    sys.exit(0)
result = recent(f, stamp[3]) if f else {}
require(inspect()[0] == owner)
if "send" in q:
    require(f and result["idle"] and key == q["key"] and rollout(proc)[1] == stamp)
    # A single bracketed paste to this pane ID. Only hex bytes are parsed
    # by tmux, and neither the prompt nor an encoded copy appears in argv.
    text = q["send"]
    require(text.strip() and not re.search(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]", text))
    payload = b"\x1b[200~" + text.encode() + b"\x1b[201~\r"
    cmd = "send-keys -t " + pane + " -H " + " ".join("%02x" % c for c in payload)
    born, pid = owner.split()[1], owner.split()[4]
    guard = "#{==:#{pane_pid}x#{session_created}x#{session_attached}x#{pane_in_mode}," + pid + "x" + born + "x1x0}"
    line = "if-shell -F -t " + pane + " '" + guard + "' { " + cmd + " ; display-message -p submitted }\n"
    require(tmux("capture-pane", "-e", "-p", "-t", pane) == screen)
    if tmux("source-file", "-", data=line.encode()) != "submitted":
        sys.exit(4)
    print("submitted")
else:
    result.update(screen=screen, identity=identity, key=key, width=cols, height=rows, offset=stamp and stamp[3],
        conversation=stamp and digest(json.dumps(stamp[:3])))
    print(json.dumps(result, ensure_ascii=False))
`;
