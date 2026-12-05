"""Open the local app. Runtime startup itself performs no model API calls."""
from __future__ import annotations

import json
import os
from pathlib import Path
import runpy
import sys
import threading
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
import webbrowser


def main() -> None:
    root = Path(__file__).resolve().parent
    os.chdir(root)
    os.environ.setdefault("AIDA_SEMANTIC", "1")
    private = root / ".local"
    private.mkdir(mode=0o700, exist_ok=True)
    os.chmod(private, 0o700)
    url = "http://127.0.0.1:8787"
    try:
        with build_opener(ProxyHandler({})).open(url + "/api/status", timeout=1) as response:
            status = json.loads(response.read(5000))
        if "storage" in status and "capabilities" in status:
            webbrowser.open(url)
            print("AIDA is already running at " + url)
            return
        raise RuntimeError("Port 8787 belongs to another application")
    except (URLError, TimeoutError, ConnectionError):
        pass
    threading.Timer(1, lambda: webbrowser.open(url)).start()
    sys.argv = ["backend.server", "--port", "8787"]
    runpy.run_module("backend.server", run_name="__main__")


if __name__ == "__main__":
    main()

