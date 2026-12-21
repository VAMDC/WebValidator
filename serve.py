# /// script
# requires-python = ">=3.10"
# ///
"""Serve the validator on http://localhost:8765 (http, so plain-http nodes stay reachable)."""

import http.server
import sys
from functools import partial
from pathlib import Path


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "text/javascript",
        ".js": "text/javascript",
        ".wasm": "application/wasm",
        ".xsd": "application/xml",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
handler = partial(Handler, directory=str(Path(__file__).resolve().parent))
with http.server.ThreadingHTTPServer(("127.0.0.1", port), handler) as httpd:
    print(f"TAP validator on http://localhost:{port}/", flush=True)
    httpd.serve_forever()
