"""The document reader of the index of a project's documents (task X05 PR 2, design/ADR-M114 §2).

Turns one Word, Excel, PowerPoint or PDF file into Markdown text with WeKnora's parsers (v0.9.1,
QUESTIONS #763, #770). Only the platform's worker calls it, on an internal network.

    POST /convert?format=docx&max_chars=…&max_sheets=…&max_rows=…&timeout_ms=…   (body: the file)
      200 {"markdown": "…", "chars": n, "sheets": n, "rows": n}
      422 {"error": "<code>", "kind": "unreadable" | "too_large"}
      400 {"error": "bad_request"} · 413 {"error": "file_too_large", "kind": "too_large"}
    GET /health → 200 {"status": "ok", "reader": "<version>"}

Documents are untrusted input. Each file is read in a child process (fork of this process, which
has already loaded the parsers) with a CPU-time limit, an address-space limit and a wall-clock
limit; an Office file's ZIP directory is checked before any parser opens it. One request at a time
(a plain HTTPServer): other requests wait in the listen queue. The server logs codes, sizes and
times only, never a text, a file name or a value of the document.
"""

import json
import os
import resource
import select
import signal
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

import convert

READER_VERSION = os.environ.get("DOCREADER_VERSION", "weknora-0.9.1-71c32af/1")


def _env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "")
    try:
        value = int(raw) if raw.strip() else default
    except ValueError:
        value = default
    return min(max(value, low), high)


MIB = 1024 * 1024
LIMITS = {
    "max_file_bytes": _env_int("DOCREADER_MAX_FILE_BYTES", 50 * MIB, 1, 100 * MIB),
    "max_chars": _env_int("DOCREADER_MAX_CHARS", 10_000_000, 1, 50_000_000),
    "max_sheets": _env_int("DOCREADER_MAX_SHEETS", 200, 1, 10_000),
    "max_rows": _env_int("DOCREADER_MAX_ROWS", 1_000_000, 1, 10_000_000),
    "timeout_ms": _env_int("DOCREADER_MAX_TIMEOUT_MS", 300_000, 1, 600_000),
}
ZIP_LIMITS = {
    "max_entries": _env_int("DOCREADER_ZIP_MAX_ENTRIES", 10_000, 1, 100_000),
    "max_unzipped_bytes": _env_int("DOCREADER_ZIP_MAX_UNZIPPED_BYTES", 512 * MIB, 1, 4096 * MIB),
    "max_ratio": _env_int("DOCREADER_ZIP_MAX_RATIO", 200, 1, 10_000),
}
CHILD_MEMORY_BYTES = _env_int("DOCREADER_CHILD_MEMORY_MB", 1024, 64, 16_384) * MIB
PORT = _env_int("DOCREADER_PORT", 8080, 1, 65_535)


# The log is the container's stderr, but only for our own lines: `quiet_native_output` moves file
# descriptor 2 to /dev/null, so native libraries (onnxruntime, pdfium) and tracebacks, which may
# hold a file name or text, never reach it (R165).
_log = sys.stderr


def log(**fields: object) -> None:
    """One JSON line on the log: codes, sizes and times only."""
    _log.write(json.dumps({"service": "docreader", **fields}, separators=(",", ":")) + "\n")
    _log.flush()


def quiet_native_output() -> None:
    """Keeps the log for `log` and sends everything else written to stdout or stderr to /dev/null."""
    global _log
    _log = os.fdopen(os.dup(2), "w", buffering=1)
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    os.close(devnull)


def _query_limit(query: dict, name: str) -> int:
    values = query.get(name)
    if not values:
        return LIMITS[name]
    value = int(values[0])  # ValueError → bad_request
    if value < 1:
        raise ValueError(name)
    return min(value, LIMITS[name])


def _address_space_now() -> int:
    with open("/proc/self/statm", encoding="ascii") as statm:
        pages = int(statm.read().split()[0])
    return pages * os.sysconf("SC_PAGE_SIZE")


def _child(write_fd: int, fmt: str, data: bytes, limits: dict) -> None:
    """Runs in the forked child: limits, then the conversion; the result as JSON on the pipe."""
    try:
        cpu = max(1, -(-limits["timeout_ms"] // 1000)) + 1
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
        space = _address_space_now() + CHILD_MEMORY_BYTES
        resource.setrlimit(resource.RLIMIT_AS, (space, space))
        result = convert.convert(fmt, data, limits, ZIP_LIMITS)
    except MemoryError:
        result = {"error": "memory_limit", "kind": "too_large"}
    except BaseException:  # noqa: BLE001 - the child reports a code, never the exception text
        result = {"error": "parse_failed", "kind": "unreadable"}
    payload = json.dumps(result, ensure_ascii=False).encode("utf-8")
    view = memoryview(payload)
    while view:
        written = os.write(write_fd, view)
        view = view[written:]
    os.close(write_fd)
    os._exit(0)


def run_isolated(fmt: str, data: bytes, limits: dict) -> dict:
    """Forks, waits at most `timeout_ms`, kills the child past it."""
    read_fd, write_fd = os.pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - child
        os.close(read_fd)
        _child(write_fd, fmt, data, limits)
    os.close(write_fd)
    deadline = time.monotonic() + limits["timeout_ms"] / 1000
    chunks: list[bytes] = []
    timed_out = False
    try:
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                timed_out = True
                break
            ready, _, _ = select.select([read_fd], [], [], left)
            if not ready:
                continue
            chunk = os.read(read_fd, 1 << 20)
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        os.close(read_fd)
        if timed_out:
            os.kill(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)
    if timed_out:
        return {"error": "timeout", "kind": "too_large"}
    if os.WIFSIGNALED(status) and os.WTERMSIG(status) in (signal.SIGXCPU, signal.SIGKILL):
        return {"error": "cpu_limit", "kind": "too_large"}
    try:
        return json.loads(b"".join(chunks).decode("utf-8"))
    except ValueError:
        return {"error": "parse_failed", "kind": "unreadable"}


class Handler(BaseHTTPRequestHandler):
    server_version = "docreader"
    sys_version = ""

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - BaseHTTPRequestHandler API
        """The default access log holds the query string: replaced by `log` below."""

    def _send(self, status: int, body: dict) -> None:
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if urlparse(self.path).path == "/health":
            self._send(200, {"status": "ok", "reader": READER_VERSION})
        else:
            self._send(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        started = time.monotonic()
        url = urlparse(self.path)
        if url.path != "/convert":
            self._send(404, {"error": "not_found"})
            return
        query = parse_qs(url.query)
        fmt = (query.get("format") or [""])[0]
        try:
            if fmt not in convert.FORMATS:
                raise ValueError("format")
            limits = {name: _query_limit(query, name) for name in LIMITS if name != "max_file_bytes"}
            length = int(self.headers.get("Content-Length", ""))
            if length < 1:
                raise ValueError("length")
        except ValueError:
            self.close_connection = True
            self._send(400, {"error": "bad_request"})
            log(event="convert", result="bad_request")
            return
        if length > LIMITS["max_file_bytes"]:
            self.close_connection = True
            self._send(413, {"error": "file_too_large", "kind": "too_large"})
            log(event="convert", format=fmt, bytes=length, result="file_too_large")
            return
        data = self.rfile.read(length)
        result = run_isolated(fmt, data, limits)
        ms = round((time.monotonic() - started) * 1000)
        if "error" in result:
            self._send(422, {"error": result["error"], "kind": result.get("kind", "unreadable")})
            log(event="convert", format=fmt, bytes=length, ms=ms, result=result["error"])
            return
        result["reader"] = READER_VERSION
        self._send(200, result)
        log(
            event="convert",
            format=fmt,
            bytes=length,
            ms=ms,
            result="ok",
            chars=result["chars"],
            sheets=result["sheets"],
            rows=result["rows"],
        )


def _threads() -> int:
    return len(os.listdir("/proc/self/task"))


def main() -> None:
    quiet_native_output()
    convert.load_parsers()
    # A fork copies one thread only: a second thread (a native pool, telemetry) could hold a lock the
    # child then waits on for ever. Refuse to start rather than fork a multi-threaded process.
    if _threads() != 1:
        log(event="start_refused", result="threads", threads=_threads())
        sys.exit(70)
    server = HTTPServer(("0.0.0.0", PORT), Handler)  # noqa: S104 - internal network only (Compose)
    log(event="start", reader=READER_VERSION, port=PORT)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    server.serve_forever()


if __name__ == "__main__":
    main()
