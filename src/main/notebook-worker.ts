// The protocol uses private duplicates so native extensions and subprocesses
// writing to standard file descriptors cannot corrupt replies or consume future cells.
export const notebookWorker = String.raw`
import ast, contextlib, io, json, os, sys, traceback

requests = os.fdopen(os.dup(0), encoding="utf-8")
replies = os.fdopen(os.dup(1), "w", encoding="utf-8")
with open(os.devnull, "r+") as null:
    for fd in (0, 1, 2):
        os.dup2(null.fileno(), fd)

scope = {"__name__": "__main__"}
count = 0

class Stream(io.TextIOBase):
    def __init__(self, sink, name):
        self.sink, self.name = sink, name
    def write(self, text):
        self.sink.write(self.name, text)
        return len(text)
    @property
    def encoding(self):
        return "utf-8"

class Capture:
    def __init__(self):
        self.outputs = []
        self.remaining = 65536
        self.truncated = False
        self.parts = []
        self.name = None
    def flush(self):
        if self.parts:
            self.outputs.append(dict(output_type="stream", name=self.name, text="".join(self.parts)))
            self.parts = []
    def write(self, name, text):
        if not text:
            return
        if name != self.name:
            self.flush()
            self.name = name
        if len(self.outputs) >= 512:
            self.remaining = 0
        part = text[:self.remaining]
        if part:
            self.parts.append(part)
        self.remaining -= len(part)
        self.truncated |= len(text) > len(part)
    def finish(self):
        self.flush()
        if self.truncated:
            self.outputs.append(dict(output_type="stream", name="stderr", text="\n[Output truncated]\n"))

for line in requests:
    request = json.loads(line)
    count += 1
    capture = Capture()
    result = None
    error = None
    filename = "<cell %d>" % count
    try:
        if count == 1:
            os.chdir(request["cwd"])
        with contextlib.redirect_stdout(Stream(capture, "stdout")), contextlib.redirect_stderr(Stream(capture, "stderr")):
            tree = ast.parse(request["code"], filename)
            last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
            exec(compile(tree, filename, "exec"), scope)
            if last:
                value = eval(compile(ast.Expression(last.value), filename, "eval"), scope)
                if value is not None:
                    scope["_"] = value
                    result = repr(value)
    except BaseException as exc:
        try:
            error = dict(output_type="error", ename=type(exc).__name__[:256], evalue=str(exc)[:8192],
                         traceback=["".join(traceback.format_exception(type(exc), exc, exc.__traceback__, limit=-10))[:16384]])
        except BaseException:
            error = dict(output_type="error", ename="Error", evalue="Cannot format this exception", traceback=[])
    capture.finish()
    if error is not None:
        capture.outputs.append(error)
    elif result is not None:
        shown = result[:capture.remaining]
        if len(shown) < len(result):
            shown += "\n[Output truncated]"
        capture.outputs.append(dict(output_type="execute_result", execution_count=count, metadata={}, data={"text/plain": shown}))
    replies.write(json.dumps(dict(outputs=capture.outputs, executionCount=count, failed=error is not None)) + "\n")
    replies.flush()
`;
