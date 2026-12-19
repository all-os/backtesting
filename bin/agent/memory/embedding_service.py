#!/usr/bin/env python3
"""Loopback-only OpenAI-compatible BGE-M3 embedding service for agent memory."""

from __future__ import annotations

import json
import math
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from typing import Any

from sentence_transformers import SentenceTransformer

MODEL_ID = "BAAI/bge-m3"
MODEL_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"
DIMENSIONS = 1024
MAX_BODY_BYTES = 1_048_576
MAX_BATCH_SIZE = 64
MAX_INPUT_BYTES = 16_384

model: SentenceTransformer
model_lock = Lock()


class EmbeddingHandler(BaseHTTPRequestHandler):
    server_version = "BacktestingMemoryEmbeddings/1"

    def log_message(self, _format: str, *_args: Any) -> None:
        # Never log query or memory text.
        return

    def respond(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path != "/health":
            self.respond(404, {"error": "not_found"})
            return
        self.respond(
            200,
            {
                "status": "ok",
                "model": MODEL_ID,
                "revision": MODEL_REVISION,
                "dimensions": DIMENSIONS,
            },
        )

    def do_POST(self) -> None:
        if self.path != "/v1/embeddings":
            self.respond(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.respond(400, {"error": "invalid_content_length"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self.respond(413, {"error": "request_too_large"})
            return

        try:
            request = json.loads(self.rfile.read(length))
            if (
                request.get("model") != MODEL_ID
                or request.get("revision") != MODEL_REVISION
            ):
                self.respond(400, {"error": "model_mismatch"})
                return
            inputs = request.get("input")
            if isinstance(inputs, str):
                inputs = [inputs]
            if (
                not isinstance(inputs, list)
                or not inputs
                or len(inputs) > MAX_BATCH_SIZE
                or any(
                    not isinstance(text, str)
                    or not text.strip()
                    or len(text.encode("utf-8")) > MAX_INPUT_BYTES
                    for text in inputs
                )
            ):
                self.respond(400, {"error": "invalid_input"})
                return
        except (UnicodeError, json.JSONDecodeError, AttributeError, TypeError):
            self.respond(400, {"error": "invalid_json"})
            return

        try:
            with model_lock:
                vectors = model.encode(
                    inputs,
                    batch_size=min(16, len(inputs)),
                    normalize_embeddings=True,
                    convert_to_numpy=True,
                    show_progress_bar=False,
                )
            data = []
            for index, vector in enumerate(vectors):
                values = [float(value) for value in vector]
                if len(values) != DIMENSIONS or not all(math.isfinite(value) for value in values):
                    raise ValueError("invalid vector returned by model")
                data.append({"object": "embedding", "index": index, "embedding": values})
            self.respond(
                200,
                {
                    "object": "list",
                    "model": MODEL_ID,
                    "revision": MODEL_REVISION,
                    "data": data,
                },
            )
        except Exception:
            # Keep internal errors and request text out of the HTTP response and logs.
            self.respond(500, {"error": "embedding_failed"})


def main() -> None:
    global model
    model = SentenceTransformer(
        MODEL_ID,
        revision=MODEL_REVISION,
        device="cpu",
    )
    server = ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("EMBEDDING_PORT", "3210"))), EmbeddingHandler)
    print(
        f"Local memory embedding service ready on {server.server_address[0]}:{server.server_address[1]} "
        f"({MODEL_ID}@{MODEL_REVISION})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
