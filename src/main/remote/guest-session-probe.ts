// Runs on the guest with its own Python, once per request, and exits. It reads
// the transcripts the agent CLIs already keep there and keeps no index. Only
// an explicit remove can unlink a transcript. Only sessions of this folder are
// answered. Every read is bounded: files, bytes, time and output.
export const GUEST_SESSION_PROBE = String.raw`
import collections, hashlib, os, re, stat, tempfile, time, unicodedata
from urllib.parse import quote

q = json.loads(sys.stdin.buffer.readline(65536).decode("utf-8"))
AGENTS = ("pi", "omp", "claude", "codex", "grok")
ID = r"([A-Za-z0-9][A-Za-z0-9_-]{0,127})"
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
MAX_SESSIONS = 1500
LINE = 4 * 1024 * 1024
FILE = 32 * 1024 * 1024
HEAD = 512 * 1024
deadline = time.monotonic() + 8
budget = 256 * 1024 * 1024
partial = False

class Stop(Exception):
    pass

def done(value):
    sys.stdout.write("\n@@codara-sessions\n" + json.dumps(value) + "\n")
    sys.stdout.flush()
    os._exit(0)

def refuse():
    os._exit(3)

root = os.path.realpath(q["cwd"])
if not os.path.isabs(q["cwd"]) or not os.path.isdir(root):
    refuse()
home = os.path.expanduser("~")

def base(name, default):
    value = os.environ.get(name)
    return value if value and os.path.isabs(value) else os.path.join(home, default)

def listing(path):
    global partial
    out = []
    try:
        if os.path.islink(path):
            return out
        with os.scandir(path) as entries:
            for entry in entries:
                if len(out) == 10000:
                    partial = True
                    break
                out.append(entry)
    except OSError:
        pass
    return out

def folders(path):
    return [e for e in listing(path) if e.is_dir(follow_symlinks=False)]

def dashed(path):
    return re.sub(r"[/\\:]", "-", path)

def omp_buckets():
    found = ["--" + dashed(root.lstrip("/")) + "--"]
    for top, prefix in ((os.path.realpath(tempfile.gettempdir()), "-tmp"), (os.path.realpath(home), "-")):
        if root == top or root.startswith(top.rstrip("/") + "/"):
            rest = dashed(os.path.relpath(root, top)) if root != top else ""
            found.append(prefix + ("-" if rest and prefix == "-tmp" else "") + rest)
    return found

def named(agent, folder, pattern):
    for entry in listing(folder):
        match = re.search(pattern, entry.name)
        if match:
            yield agent, match.group(1), entry.path

def files(agent):
    if agent == "pi":
        top = os.path.realpath(os.path.join(base("PI_CODING_AGENT_DIR", ".pi/agent"), "sessions"))
        yield from named(agent, os.path.join(top, "--" + dashed(root.lstrip("/")) + "--"), "_" + ID + r"\.jsonl$")
    elif agent == "omp":
        tops = [os.path.join(home, os.environ.get("PI_CONFIG_DIR") or ".omp", "agent", "sessions")]
        if os.environ.get("XDG_DATA_HOME"):
            tops.append(os.path.join(os.environ["XDG_DATA_HOME"], "omp", "sessions"))
        for top in tops:
            for bucket in omp_buckets():
                yield from named(agent, os.path.join(os.path.realpath(top), bucket), "_" + ID + r"\.jsonl$")
    elif agent == "claude":
        top = os.path.realpath(os.path.join(base("CLAUDE_CONFIG_DIR", ".claude"), "projects"))
        yield from named(agent, os.path.join(top, re.sub(r"[^A-Za-z0-9]", "-", root)), "^" + ID + r"\.jsonl$")
    elif agent == "codex":
        top = os.path.realpath(os.path.join(base("CODEX_HOME", ".codex"), "sessions"))
        for year in folders(top):
            for month in folders(year.path):
                for day in folders(month.path):
                    yield from named(agent, day.path, r"^rollout-.+?-(" + UUID + r")(?:_" + UUID + r")?\.jsonl$")
    else:
        top = os.path.realpath(os.path.join(home, ".grok", "sessions"))
        for entry in folders(os.path.join(top, quote(root, safe="!'()*-._~"))):
            if re.search("^" + ID + "$", entry.name):
                yield agent, entry.name, os.path.join(entry.path, "chat_history.jsonl")

def sessions(agent):
    """(mtime, agent, id, files), newest first. Codex continues one session in several files."""
    found = {}
    for kind, sid, path in files(agent):
        try:
            info = os.lstat(path)
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid():
            found.setdefault(sid if kind == "codex" else path, []).append((info.st_mtime, sid, path))
    out = []
    for parts in found.values():
        parts.sort(reverse=True)
        out.append((parts[0][0], agent, parts[0][1], [part[2] for part in parts]))
    return sorted(out, reverse=True)

def candidates():
    global partial
    found = []
    for agent in AGENTS:
        if q["agents"] and agent not in q["agents"]:
            continue
        # Codex keeps every folder's sessions together. A limit of its own
        # keeps them from pushing out the other agents'.
        same = sessions(agent)
        partial = partial or len(same) > MAX_SESSIONS
        found.extend(same[:MAX_SESSIONS])
    return sorted(found, reverse=True)

def key_of(kind, sid, paths):
    # A Codex session keeps its key when it continues in a new file.
    return hashlib.sha256(json.dumps([kind, sid, None if kind == "codex" else paths[0]]).encode()).hexdigest()

def opened(path):
    # A file swapped for a link, a pipe or someone else's is not a transcript.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
        os.close(fd)
        raise OSError("not a transcript")
    return os.fdopen(fd, "rb"), info.st_size

def rows(path, tail):
    """Parsed lines. With a tail, only the head and that much of the end."""
    global budget, partial
    head, end = (HEAD, tail) if tail else (FILE, FILE)
    f, size = opened(path)
    with f:
        skipped = False
        while f.tell() < size:
            if not skipped and f.tell() > head and size - f.tell() > end:
                f.seek(size - end)
                f.readline(LINE)
                skipped = True
                partial = partial or not tail
                yield None
            line = f.readline(LINE)
            budget -= len(line)
            if budget < 0 or time.monotonic() > deadline:
                raise Stop()
            if not line.endswith(b"\n") and len(line) == LINE:
                # One record past the limit is tool output or an image.
                while line and not line.endswith(b"\n"):
                    line = f.readline(LINE)
                    budget -= len(line)
                    if budget < 0:
                        raise Stop()
                continue
            try:
                row = json.loads(line.decode("utf-8"))
            except (ValueError, RecursionError):
                continue
            if isinstance(row, dict):
                yield row

WRAPPED = re.compile(r"<(system-reminder|command-[a-z]+|local-command-[a-z]+|user_info|environment_context|"
    r"user_instructions|recommended_plugins|turn_aborted|permissions instructions|collaboration_mode|skill)"
    r"(?:\s[^>]*)?>.*?(?:</\1>|$)", re.S)
QUERY = re.compile(r"</?user_query>", re.I)
INJECTED = re.compile(r"\s*(?:# AGENTS\.md instructions|# Chrome tabs:|# Files mentioned by the user|<[A-Za-z_][\w -]*>)")

# Main's own rules (diagnostics/redact.ts). They run here because a cut can
# take away the part of a credential that main would recognize it by. In
# JavaScript a word boundary is an ASCII one.
RULES = [(re.compile(source.replace(r"\b", r"(?a:\b)"), re.I if "i" in flags else 0), re.sub(r"\$(\d)", r"\\g<\1>", to))
    for source, flags, to in q["redact"]]

def mask(text, limit):
    text = text[:limit]
    for pattern, to in RULES:
        text = pattern.sub(to, text)
    return text

def clean(text):
    if text.isprintable() and "  " not in text:
        return text.strip()
    text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]", " ", text)
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+", " ", text)).strip()

def one_line(text, limit=120):
    text = " ".join(clean(text).split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "\u2026"

def blocks(content, kinds, injected=False):
    if isinstance(content, str):
        return content
    out = []
    for block in content if isinstance(content, list) else []:
        if isinstance(block, dict) and block.get("type") in kinds and isinstance(block.get("text"), str):
            if not (injected and INJECTED.match(block["text"])):
                out.append(block["text"])
    return "\n\n".join(out)

def is_here(cwd):
    return isinstance(cwd, str) and os.path.isabs(cwd) and os.path.realpath(cwd) == root

def message(kind, row, state):
    """The (role, text) a record holds, after noting what it says of its session."""
    what = row.get("type")
    if kind in ("pi", "omp"):
        if what == "session":
            state["here"] = row.get("id") == state["id"] and is_here(row.get("cwd"))
        if what in ("session", "session_info", "title", "title_change"):
            name = row.get("name") or row.get("title")
            if isinstance(name, str) and name.strip():
                state["name"] = name
        if what != "message" or not isinstance(row.get("message"), dict):
            return None
        return row["message"].get("role"), blocks(row["message"].get("content"), ("text",))
    if kind == "claude":
        name = row.get({"ai-title": "aiTitle", "custom-title": "customTitle"}.get(what, ""))
        if isinstance(name, str) and name.strip() and (what == "custom-title" or not state.get("custom")):
            state["name"] = name
            state["custom"] = what == "custom-title"
        if what not in ("user", "assistant") or row.get("isSidechain") is True:
            return None
        if state["here"] is None:
            state["here"] = row.get("sessionId") == state["id"] and is_here(row.get("cwd"))
        if row.get("isMeta") or row.get("isCompactSummary") or row.get("isVisibleInTranscriptOnly"):
            return None
        body = row.get("message")
        return (what, blocks(body.get("content"), ("text",))) if isinstance(body, dict) else None
    if kind == "codex":
        body = row.get("payload")
        if not isinstance(body, dict):
            return None
        if what == "session_meta" and state["here"] is None:
            source = body.get("source")
            typed = source == "cli" or source == "vscode" and body.get("originator") == "codex-tui"
            state["here"] = (body.get("id") == state["id"] and typed and
                body.get("thread_source") != "subagent" and is_here(body.get("cwd")))
            if isinstance(body.get("thread_name"), str):
                state["name"] = body["thread_name"]
        if what != "response_item" or body.get("type") != "message":
            return None
        return body.get("role"), blocks(body.get("content"), ("input_text", "output_text", "text"), True)
    if row.get("synthetic_reason") is not None:
        return None
    return what, blocks(row.get("content"), ("text",))

def grok_summary(path, state):
    try:
        f, _ = opened(os.path.join(os.path.dirname(path), "summary.json"))
        with f:
            row = json.loads(f.read(1024 * 1024).decode("utf-8"))
        info = row.get("info") if isinstance(row.get("info"), dict) else {}
        state["here"] = info.get("id", state["id"]) == state["id"] and is_here(info.get("cwd") or row.get("cwd"))
        name = row.get("generated_title") or row.get("session_summary")
        if isinstance(name, str):
            state["name"] = name
    except (OSError, ValueError, AttributeError, RecursionError):
        state["here"] = False

def scan(kind, sid, path, tail, each, on_gap=None):
    """What one file says. Its "here" stays None when it names no session."""
    state = dict(id=sid, here=None, name=None, first=None, earlier=False)
    if kind == "grok":
        grok_summary(path, state)
    count = 0
    for row in rows(path, tail):
        if row is None:
            state["earlier"] = True
            if on_gap:
                on_gap()
            continue
        count += 1
        if state["here"] is None and count > 200:
            break
        said = message(kind, row, state)
        if state["here"] is False:
            break
        if not state["here"] or not said or said[0] not in ("user", "assistant") or not said[1]:
            continue
        text = clean(QUERY.sub(" ", WRAPPED.sub(" ", said[1])) if said[0] == "user" else said[1])
        if text:
            if said[0] == "user" and state["first"] is None:
                state["first"] = one_line(mask(text, 4000))
            each(said[0], text)
    return state

def read(kind, sid, paths, tail, each, every=False):
    """The session's title, or None when it is not this workspace's.

    The newest file that names a folder decides. After it, the oldest file
    comes first: it holds the first prompt.
    """
    rest, known, name, first, fallback = list(paths), False, None, None, None
    while rest and (every or not known or not (name or first)):
        newest = not known
        try:
            state = scan(kind, sid, rest.pop(0 if newest else -1), tail, each)
        except OSError:
            continue
        if newest and state["here"] is False:
            return None
        if not state["here"]:
            continue
        known = True
        name = name or state["name"]
        if newest and rest:
            fallback = state["first"]
        else:
            first = first or state["first"]
    if not known:
        return None
    return one_line(mask(name or "", 4000)) or first or fallback

# Python 3.6 guests can still use the Unicode path for every message.
is_ascii = getattr(str, "isascii", lambda text: False)

def fold(text):
    if is_ascii(text):
        return text.lower()
    return "".join(c for c in unicodedata.normalize("NFD", text) if not unicodedata.combining(c)).lower()

def excerpt(text, term):
    text = mask(text, 200000)
    folded, at = "", []
    for index, char in enumerate(text):
        part = fold(char)
        folded += part
        at.extend([index] * len(part))
    hit = folded.find(term)
    start = max(0, at[hit] - 60) if hit >= 0 else 0
    return ("\u2026" if start else "") + one_line(text[start:start + 400], 220)

def page():
    global partial
    terms = fold(q["query"]).split()[:12]
    want = q["offset"] + q["limit"] + 1
    found = []
    try:
        for mtime, kind, sid, paths in candidates():
            version = delete_version(kind, sid, paths[0])
            left, best = set(terms), [0, None]
            def each(role, text):
                if not terms:
                    return
                folded = fold(text)
                hits = [t for t in terms if t in folded]
                left.difference_update(hits)
                if len(hits) > best[0]:
                    best[:] = len(hits), (text, hits[0])
            title = read(kind, sid, paths, 0 if terms else 256 * 1024, each, bool(terms))
            if not title:
                continue
            folded = fold(title)
            if any(t not in folded for t in left):
                continue
            found.append(dict(agent=kind, key=key_of(kind, sid, paths), title=title, at=int(mtime * 1000), version=version,
                snippet=excerpt(*best[1]) if best[1] else None))
            if len(found) == want:
                break
    except Stop:
        partial = True
    done(dict(rows=found[q["offset"]:want - 1], more=len(found) == want, partial=partial))

def chosen():
    same = sessions(q["agent"])
    match = [c for c in same if key_of(*c[1:]) == q["key"]]
    if len(match) != 1:
        refuse()
    return same, match[0]

def preview():
    _, (_, kind, sid, paths) = chosen()
    shown, known, earlier = [], False, False
    for path in paths:
        if earlier or len(shown) == 12:
            earlier = True
            break
        last, total = collections.deque(maxlen=12 - len(shown)), [0]
        def each(role, text):
            total[0] += 1
            last.append((role, text))
        state = scan(kind, sid, path, 2 * 1024 * 1024, each, last.clear)
        if not known and state["here"] is False:
            refuse()
        if not state["here"]:
            continue
        known = True
        earlier = state["earlier"] or total[0] > len(last)
        shown = list(last) + shown
    if not known:
        refuse()
    done(dict(messages=[dict(role=role, text=mask(text, 20000)[:4000]) for role, text in shown], earlier=earlier))

def resolve():
    same, (_, kind, sid, paths) = chosen()
    # The CLIs accept the start of an id, so another match could open instead.
    # A folder too large to list in full may hold one.
    if partial or any(c[2].startswith(sid) and c[3] != paths for c in same):
        refuse()
    if not read(kind, sid, paths, 256 * 1024, lambda role, text: None):
        refuse()
    done(dict(agent=kind, id=sid))

def stamp(path, info):
    workspace = os.stat(root)
    fields = [root, workspace.st_dev, workspace.st_ino, path, info.st_uid, info.st_dev, info.st_ino,
        info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()

def own_group():
    """The user's private group, or None when anyone else may be in it."""
    import grp, pwd
    try:
        me = pwd.getpwuid(os.geteuid())
        group = grp.getgrgid(me.pw_gid)
        # A directory service may not list its other users. The shared name
        # still tells a private group from one like "users".
        if group.gr_name == me.pw_name and set(group.gr_mem) <= {me.pw_name} and all(
                user.pw_uid == me.pw_uid for user in pwd.getpwall() if user.pw_gid == me.pw_gid):
            return me.pw_gid
    except (KeyError, OSError):
        pass
    return None

def is_private(target, info):
    global private_gid
    if info.st_uid != os.geteuid() or info.st_mode & 0o002:
        return False
    if not info.st_mode & 0o020:
        return True
    if private_gid is False:
        private_gid = own_group()
    # With an ACL the group bits stand for everyone it names.
    return info.st_gid == private_gid and "system.posix_acl_access" not in os.listxattr(target)

private_gid = False

def delete_version(kind, sid, path):
    if kind not in ("pi", "omp") or sys.platform != "linux" or not os.path.isdir("/proc/self/fd"):
        return None
    folder, name = os.path.split(path)
    base = os.path.join(home, "." + kind, "agent", "sessions")
    if os.path.dirname(folder) != base or os.path.realpath(folder) != folder or not re.fullmatch(
            r"\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_" + re.escape(sid) + r"\.jsonl", name):
        return None
    try:
        if not is_private(folder, os.lstat(folder)):
            return None
        info = os.lstat(path)
        if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1:
            return stamp(path, info)
    except OSError:
        pass
    return None

def check_closed(kind, path):
    # An idle CLI need not hold the file open. Refuse even a detached agent
    # without a session id in its arguments. An unreadable check fails closed,
    # except for the open files of a process already known by name not to be
    # the agent: the kernel hides them for the sshd serving this very request.
    with os.scandir("/proc") as processes:
        for proc in processes:
            if not proc.name.isdigit() or int(proc.name) == os.getpid():
                continue
            if time.monotonic() > deadline:
                refuse()
            try:
                if proc.stat().st_uid != os.geteuid():
                    continue
                with open(proc.path + "/comm") as f, open(proc.path + "/cmdline", "rb") as args:
                    names = [f.read().strip()] + [os.fsdecode(a) for a in args.read(4096).split(b"\0")[:3]]
                if any(os.path.basename(n) == kind or
                        ("pi-coding-agent/" if kind == "pi" else "oh-my-pi/") in n for n in names):
                    os._exit(4)
                try:
                    with os.scandir(proc.path + "/fd") as handles:
                        for handle in handles:
                            try:
                                if os.readlink(handle.path) == path:
                                    os._exit(4)
                            except FileNotFoundError:
                                pass
                except PermissionError:
                    pass
            except (FileNotFoundError, ProcessLookupError):
                pass

def header(f):
    for _ in range(2):
        data = json.loads(f.readline(65536))
        if isinstance(data, dict) and data.get("type") == "session":
            return data
        if not isinstance(data, dict) or data.get("type") != "title":
            break
    raise ValueError("no session header")

def remove():
    same, (_, kind, sid, paths) = chosen()
    path = paths[0]
    version = q["version"]
    if not version or partial or len(same) > MAX_SESSIONS or delete_version(kind, sid, path) != version:
        refuse()
    folder, name = os.path.split(path)
    # Pin every component. No path, even a file name, comes from the caller.
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    for part in folder.split("/")[1:]:
        parent = directory
        directory = os.open(part, flags, dir_fd=parent)
        os.close(parent)
    if not is_private(directory, os.fstat(directory)):
        refuse()
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as selected:
        before = os.fstat(fd)
        if stamp(path, before) != version or not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            refuse()
        meta = header(selected)
        if meta.get("id") != sid or not is_here(meta.get("cwd")):
            refuse()
        if before.st_mtime > time.time() - 60:
            os._exit(4)
        for _, _, other, files in same:
            if files == paths:
                continue
            if other.startswith(sid) or time.monotonic() > deadline:
                refuse()
            try:
                sibling, _ = opened(files[0])
                with sibling:
                    child = header(sibling)
            except (OSError, ValueError, RecursionError):
                os._exit(6)
            for field in ("parentSession", "parentSessionId", "forkedFrom"):
                parent = child.get(field)
                if parent and (not isinstance(parent, str) or parent == sid or os.path.basename(parent) == name):
                    os._exit(5)
        check_closed(kind, path)
        try:
            os.stat(name + ".lock", dir_fd=directory, follow_symlinks=False)
            os._exit(4)
        except FileNotFoundError:
            pass
        if time.monotonic() > deadline or delete_version(kind, sid, path) != version:
            refuse()
        if not os.path.samestat(before, os.stat(name, dir_fd=directory, follow_symlinks=False)):
            refuse()
        os.unlink(name, dir_fd=directory)
    done(dict(removed=version))

try:
    {"list": page, "preview": preview, "resolve": resolve, "remove": remove}[q["op"]]()
except (Stop, OSError, ValueError, RecursionError):
    refuse()
`;
