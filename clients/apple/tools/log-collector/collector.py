#!/usr/bin/env python3
"""Loopback NDJSON collector for Thyra on iOS."""

import argparse
from collections import deque
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import threading
from urllib.parse import parse_qs, urlsplit


MAX_BODY = 64 * 1024
MAX_LINE = 4096
MAX_RECORDS = 256
MAX_TAIL = 1000
DAY_FILE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl")


def parse_batch(body):
    """Validate the entire batch before appending any part of it."""
    if not body or len(body) > MAX_BODY:
        raise ValueError("empty or oversized batch")
    lines = body.removesuffix(b"\n").split(b"\n")
    if len(lines) > MAX_RECORDS:
        raise ValueError("too many records")

    def reject_constant(value):
        raise ValueError("invalid JSON number")

    for line in lines:
        if not line or len(line) > MAX_LINE:
            raise ValueError("empty or oversized line")
        record = json.loads(line.decode("utf-8"), parse_constant=reject_constant)
        if not isinstance(record, dict):
            raise ValueError("each line must be a JSON object")
    return b"\n".join(lines) + b"\n"


class Store:
    def __init__(self, directory):
        self.directory = directory
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = threading.Lock()

    def append(self, batch):
        today = datetime.now(timezone.utc).date().isoformat()
        with self.lock, (self.directory / (today + ".jsonl")).open("ab") as output:
            output.write(batch)

    def tail(self, count):
        # A suffix of this many bytes contains at least count complete records
        # unless we have already reached the start of this file.
        parts = deque()
        with self.lock:
            for path in sorted(self.directory.glob("*.jsonl"), reverse=True):
                if not DAY_FILE.fullmatch(path.name):
                    continue
                with path.open("rb") as source:
                    end = source.seek(0, 2)
                    start = max(0, end - (count + 1) * (MAX_LINE + 1))
                    source.seek(start)
                    if start:
                        source.readline(MAX_LINE + 1)
                    lines = source.read(end - source.tell()).split(b"\n")
                if lines[-1] == b"":
                    lines.pop()
                selected = lines[-count:]
                if selected:
                    parts.appendleft(b"\n".join(selected) + b"\n")
                count -= len(selected)
                if not count:
                    break
        return b"".join(parts)


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def respond(self, status, data=b"", content_type="text/plain"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_POST(self):
        if self.path != "/log":
            return self.respond(HTTPStatus.NOT_FOUND)
        lengths = self.headers.get_all("Content-Length") or []
        if "Transfer-Encoding" in self.headers or len(lengths) != 1:
            return self.respond(HTTPStatus.LENGTH_REQUIRED)
        if not re.fullmatch(r"[0-9]{1,9}", lengths[0]):
            return self.respond(HTTPStatus.BAD_REQUEST)
        length = int(lengths[0])
        if length > MAX_BODY:
            return self.respond(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("truncated body")
            batch = parse_batch(body)
        except (ValueError, RecursionError, TimeoutError):
            return self.respond(HTTPStatus.BAD_REQUEST)
        try:
            self.server.store.append(batch)
        except OSError:
            return self.respond(HTTPStatus.INTERNAL_SERVER_ERROR)
        self.respond(HTTPStatus.NO_CONTENT)

    def do_GET(self):
        request = urlsplit(self.path)
        if request.path != "/tail":
            return self.respond(HTTPStatus.NOT_FOUND)
        query = parse_qs(request.query, keep_blank_values=True)
        values = query.get("n", ["200"])
        if (set(query) - {"n"} or len(values) != 1
                or not re.fullmatch(r"[0-9]{1,4}", values[0])
                or not 1 <= int(values[0]) <= MAX_TAIL):
            return self.respond(HTTPStatus.BAD_REQUEST)
        try:
            tail = self.server.store.tail(int(values[0]))
        except OSError:
            return self.respond(HTTPStatus.INTERNAL_SERVER_ERROR)
        self.respond(HTTPStatus.OK, tail, "application/x-ndjson; charset=utf-8")


class Collector(ThreadingHTTPServer):
    def __init__(self, port, directory):
        self.store = Store(directory)
        super().__init__(("127.0.0.1", port), Handler)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=9458)
    parser.add_argument("--directory", type=Path, default=Path.home() / ".local/state/thyra-ios-logs")
    args = parser.parse_args()
    with Collector(args.port, args.directory) as server:
        server.serve_forever()
