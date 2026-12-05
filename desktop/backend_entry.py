"""Native-owned backend lifecycle. Secrets enter only through a private pipe."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import threading

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.server import AidaServer  # noqa: E402
from backend import agent_service  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True)
    parser.add_argument("--static", required=True)
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()
    os.umask(0o077)
    data = Path(args.data).resolve()
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(data, 0o700)
    line = sys.stdin.buffer.readline(16384)
    bootstrap = json.loads(line)
    token = bootstrap.get("desktop_token", "")
    if not isinstance(token, str) or len(token) < 40:
        raise ValueError("Missing native launch capability")
    passphrase = bootstrap.get("managed_passphrase")
    if passphrase is not None and (not isinstance(passphrase, str) or len(passphrase) < 40):
        raise ValueError("Invalid managed vault credential")
    credential_mode = bootstrap.get("credential_mode", "keychain" if passphrase else "passphrase")
    if credential_mode not in {"local-account", "keychain", "passphrase"}:
        raise ValueError("Invalid native credential mode")
    if passphrase and credential_mode == "passphrase":
        raise ValueError("Managed credential mode required")
    server = None
    for port in (args.port, 0):
        try:
            server = AidaServer(("127.0.0.1", port), data / "vault.sqlite3", args.static, data / "agent.token", desktop_token=token)
            break
        except OSError:
            if port == 0:
                raise
    assert server is not None
    mode = "passphrase"
    if passphrase:
        if server.vault.exists:
            server.vault.unlock(passphrase)
        else:
            server.vault.create(passphrase)
        server.desktop_authenticated = True
        mode = credential_mode
    elif server.vault.unlocked:
        # The account-local credential opened the vault while the server was being
        # built, so this window attaches to an already-open workspace instead of
        # reporting a locked one that would put a passphrase back in front of the operator.
        server.desktop_authenticated = True
        mode = "local-account"
    # Readiness contains no credentials. Electron owns the capability already.
    print(json.dumps({"ready": True, "port": server.server_port, "unlocked": server.vault.unlocked, "mode": mode, "pid": os.getpid()}), flush=True)

    def commands() -> None:
        for raw in sys.stdin.buffer:
            try:
                command = json.loads(raw)
                with server.guard:
                    if command.get("command") == "unlock" and passphrase:
                        if server.demo:
                            server.demo.close()
                            server.demo = None
                        server.vault.unlock(passphrase)
                        server.desktop_authenticated = True
                        server.last_activity = __import__("time").monotonic()
                        print(json.dumps({"event": "unlocked", "request_id": command.get("request_id")}), flush=True)
                    elif command.get("command") == "presence":
                        # The wrapper is the only observer of a lock or a sleep. Reporting one is
                        # deliberately not activity, so it cannot keep a run marked as attended.
                        observed = agent_service.report_screen(command.get("screen"))
                        print(json.dumps({"event": "presence", "screen": observed,
                                          "request_id": command.get("request_id")}), flush=True)
                    elif command.get("command") == "quit":
                        break
                    else:
                        # Electron reads one reply per request. A stale command (the removed
                        # lock, for instance) is answered instead of leaving it waiting.
                        print(json.dumps({"event": "command_unsupported", "request_id": command.get("request_id")}), flush=True)
            except Exception:
                print(json.dumps({"event": "command_failed"}), flush=True)
        # Parent gone or quit: never leave an unlocked orphan service behind.
        server.speech.cancel()
        server.shutdown()

    threading.Thread(target=commands, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    try:
        server.serve_forever(poll_interval=0.15)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
