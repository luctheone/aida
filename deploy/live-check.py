#!/usr/bin/env python3
"""Measure the deployed AIDA instead of assuming it behaves like the local one.

The address comes from the deployment itself (AIDA_URL, or SERVICE/REGION/PROJECT through
gcloud) and the passphrase from the 0600 file deploy.sh wrote in .local, so a fork can run
this against its own service without editing a line. Any exit other than zero means a claim
in the README or the interface is not true of the running service.

Two rules keep the results honest. A refusal only counts as AIDA's when the body is AIDA's
own JSON error — a 404 from Google's front end proves nothing about this app — and every
object this script writes is deleted again, because the demonstration workspace is shared.
"""
from __future__ import annotations

import http.cookiejar
import json
import os
import pathlib
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
ACCESS = ROOT / ".local" / "demo-access.txt"
# A leak scan with no terms proves nothing, so the names to look for live beside the
# passphrase, in the file git ignores. Absent terms are reported as a skip, never a pass.
TERMS_FILE = ROOT / ".local" / "privacy-terms.txt"
PROJECT = os.environ.get("PROJECT", "gdp-event-uk37tu")
REGION = os.environ.get("REGION", "asia-southeast1")
SERVICE = os.environ.get("SERVICE", "aida")
results: list[tuple[str, bool | None, str]] = []


def gcloud(*args: str) -> str:
    return subprocess.run(["gcloud", *args, "--quiet"], capture_output=True, text=True,
                          check=True).stdout.strip()


def resolve_url() -> str:
    if url := os.environ.get("AIDA_URL"):
        return url.rstrip("/")
    return gcloud("run", "services", "describe", SERVICE, "--region", REGION,
                  "--project", PROJECT, "--format", "value(status.url)").rstrip("/")


def read_access() -> tuple[str, str]:
    if not ACCESS.is_file():
        return "", ""
    found = {"url": "", "passphrase": ""}
    for line in ACCESS.read_text().splitlines():
        if ": " in line:
            key, value = line.split(": ", 1)
            found[key.strip()] = value.strip()
    return found["url"], found["passphrase"]


URL = resolve_url()
FILE_URL, PASSPHRASE = read_access()
if FILE_URL and FILE_URL.rstrip("/") != URL:
    print(f"note: .local says {FILE_URL}, measuring the live service at {URL}")
if not PASSPHRASE:
    sys.exit(f"no demonstration passphrase in {ACCESS.relative_to(ROOT)} — run deploy/deploy.sh first")

JAR = http.cookiejar.CookieJar()
OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(JAR))
CSRF: dict[str, str] = {}


def label(body: str) -> str:
    """AIDA's refusals are JSON objects with a string error. Anything else is somebody else."""
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return "not-aida"
    return "aida" if isinstance(parsed, dict) and isinstance(parsed.get("error"), str) else "not-aida"


def request(path: str, data: dict | None = None, headers: dict | None = None,
            base: str | None = None, method: str | None = None):
    target = base or URL
    head = {"Origin": target, **(headers or {})}
    verb = method or ("POST" if data is not None else "GET")
    if verb != "GET" and CSRF.get("value"):
        head.setdefault("X-AIDA-CSRF", CSRF["value"])
    if data is not None:
        head.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(target + path,
                                 data=None if data is None else json.dumps(data).encode(),
                                 headers=head, method=verb)
    try:
        resp = OPENER.open(req, timeout=60)
        code, body, raw = resp.status, resp.read().decode(), resp
    except urllib.error.HTTPError as exc:
        code, body, raw = exc.code, exc.read().decode(), exc
    try:
        parsed = json.loads(body)
    except ValueError:
        parsed = {}
    if isinstance(parsed, dict):
        if parsed.get("csrf"):
            CSRF["value"] = parsed["csrf"]
    return code, body, parsed, raw.headers


def check(name: str, ok, detail: str = "") -> None:
    # A truthy value is a pass; several assertions end in a list of results rather than a bool.
    results.append((name, None if ok is None else bool(ok), detail))
    mark = "PASS" if ok else ("SKIP" if ok is None else "FAIL")
    print(f"{mark:4s}  {name:38s} {detail[:150]}")


# The interface needs a session before anything else can be claimed, so /api/status is the
# first call and its cookie and csrf ride on everything after it.
code, body, status, headers = request("/api/status")
check("status reports a hosted workspace", code == 200 and status.get("hosted") is True,
      f"{code} hosted={status.get('hosted')} gates={status.get('host_gates')}")
check("session cookie is Secure",
      any("Secure" in (h or "") for h in headers.get_all("Set-Cookie") or []),
      "; ".join(headers.get_all("Set-Cookie") or []) or "no Set-Cookie")
check("vault stays closed pre-passphrase", code == 200 and not status.get("unlocked"),
      f"{code} unlocked={status.get('unlocked')} exists={status.get('exists')}")

# Cloud Run answers the same container under a host the deployment never named, so a refusal
# there measures the platform's routing as much as AIDA's gate. Either way nothing serves.
alias = f"https://{SERVICE}-{gcloud('projects', 'describe', PROJECT, '--format', 'value(projectNumber)')}.{REGION}.run.app"
code, body, parsed, _ = request("/api/status", base=alias)
check("unlisted host not served", code != 200, f"{code} {label(body)} {body[:80]}")

code, body, parsed, _ = request("/api/status", headers={"Origin": "https://example.com"})
check("cross-site origin refused", code == 403 and label(body) == "aida", f"{code} {body[:80]}")

code, body, parsed, _ = request("/api/status", headers={"Sec-Fetch-Site": "cross-site"})
check("cross-site fetch refused", code == 403 and label(body) == "aida", f"{code} {body[:80]}")

for path in ("/api/vault/create", "/api/vault/unlock", "/api/vault/open"):
    code, body, parsed, _ = request(path, {"passphrase": "0123456789ab"})
    check(f"{path} refused", code == 400 and label(body) == "aida", f"{code} {body[:80]}")

for path, payload in (("/api/settings/endpoints", {"endpoints": []}),
                      ("/api/settings/models", {"provider": "local"}),
                      ("/api/tools/permissions", {"folder": "/tmp"})):
    code, body, parsed, _ = request(path, payload)
    check(f"POST {path} refused", code == 400 and label(body) == "aida", f"{code} {body[:80]}")

for path in ("/api/voice/status", "/api/agent/native", "/api/export", "/api/backup"):
    code, body, parsed, _ = request(path, {} if path.endswith(("native", "export", "backup")) else None,
                                    headers={"Authorization": "Bearer spoofed-token"},
                                    method="GET" if path.endswith("status") else "POST")
    check(f"{path.split('/')[-1]} refused", code in (400, 403) and label(body) == "aida", f"{code} {body[:80]}")

# /api/status is the only route that mints a session, so an anonymous attempt to enter the
# workspace has no csrf to be authorized against. This uses a bare urlopen: no cookies.
req = urllib.request.Request(URL + "/api/demo",
                            data=json.dumps({"demo_passphrase": PASSPHRASE}).encode(),
                            headers={"Content-Type": "application/json", "Origin": URL}, method="POST")
try:
    anonymous, anonymous_body = urllib.request.urlopen(req, timeout=60).status, ""
except urllib.error.HTTPError as exc:
    anonymous, anonymous_body = exc.code, exc.read().decode()
check("demo refused without a session", anonymous == 403 and label(anonymous_body) == "aida",
      f"{anonymous} {anonymous_body[:80]}")

code, body, parsed, _ = request("/api/demo", {"demo_passphrase": "definitely-not-it"})
check("wrong passphrase refused", code in (400, 401, 403) and label(body) == "aida", f"{code} {body[:80]}")

code, body, parsed, _ = request("/api/demo", {"demo_passphrase": PASSPHRASE})
check("passphrase opens workspace", code == 200 and isinstance(parsed.get("nodes"), list),
      f"{code} nodes={len(parsed.get('nodes') or [])}")

code, body, state, _ = request("/api/status")
check("workspace reads unlocked", code == 200 and state.get("unlocked") and state.get("demo"),
      f"{code} unlocked={state.get('unlocked')} demo={state.get('demo')} nodes={state.get('nodes')}")

# A container spawns no vendor CLI and runs no Ollama, so rows naming them would advertise a
# responder the deployment cannot reach. This reads the open workspace: an unauthenticated
# roster is refused before there is a session to inspect.
code, body, parsed, _ = request("/api/settings/responders")
rows = [row.get("id") for row in (parsed.get("responders") or []) if isinstance(row, dict)]
check("roster ships no unreachable row", code == 200 and not {"codex", "gemini", "local"} & set(rows),
      f"{code} rows={rows or 'none'}")

reads = ("/api/repository", "/api/search?q=pilot", "/api/briefing", "/api/state",
         "/api/agent/status", "/")
for path in reads:
    code, body, parsed, _ = request(path)
    check(f"GET {path.split('?')[0]}", code == 200, f"{code} {body[:80]}")

NODE = "live-check"
code, body, parsed, _ = request("/api/nodes", {"id": NODE, "type": "note", "title": "Live check",
                                               "body": "written over the deployed route", "x": 1200,
                                               "y": 1200, "color": "amber",
                                               "workspace_generation": state.get("workspace_generation")})
check("board write works", code == 200, f"{code} {body[:120]}")
code, body, parsed, _ = request(f"/api/nodes/{NODE}", method="DELETE")
check("probe node deleted", code == 200, f"{code} {body[:80]}")
code, body, parsed, _ = request("/api/repository")
check("probe node gone from workspace", NODE not in body, f"{len(body)} bytes scanned")

# The composer answers only when the deployment wired a responder, and says so when it did not.
code, body, parsed, _ = request("/api/inference/chat", {"messages": [{"role": "user", "content": "hello"}]})
check("chat refuses truthfully", (code in (400, 409) and label(body) == "aida") or code == 200,
      f"{code} {body[:120]}")

probe = []
for path in ("/api/repository", "/api/briefing", "/api/state", "/api/search?q=a"):
    code, body, parsed, _ = request(path)
    probe.append(body)
terms = [line.strip() for line in TERMS_FILE.read_text().splitlines() if line.strip()] if TERMS_FILE.is_file() else []
if terms:
    for term in terms:
        hits = sum(1 for p in probe if term in p)
        check(f"no private string: {term!r}", hits == 0, f"{hits} of {len(probe)} reads contain it")
else:
    check("private-string scan", None, f"{TERMS_FILE.relative_to(ROOT)} lists no terms, so nothing was scanned")
# A clean scan means nothing if these reads are empty, so the same retrieval path is proved to
# carry workspace text by searching for the name the seeding script builds the fixture around.
code, body, parsed, _ = request("/api/search?q=Northstar")
check("keyword recall finds the fixture", code == 200 and parsed.get("results"),
      f"{code} results={len(parsed.get('results') or [])}")
check("probe reads carry workspace text", sum(1 for p in probe if "Northstar" in p) >= 2,
      f"{sum(1 for p in probe if 'Northstar' in p)} of {len(probe)} reads")

passed = sum(1 for _, ok, _ in results if ok is True)
skipped = sum(1 for _, ok, _ in results if ok is None)
failed = len(results) - passed - skipped
print(f"\n{passed} passed, {failed} failed, {skipped} skipped against {URL}")
sys.exit(1 if failed else 0)
