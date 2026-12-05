# AIDA

A local-first personal intelligence workspace: an encrypted memory vault, a spatial
working board, and an agent harness that answers from the records it holds.

The whole application is one Python process with a single third-party dependency and a
React interface. It runs on a Mac as a native app, and the same code runs hosted as a
demonstration workspace. Neither mode phones home: an answer only leaves when a
responder is configured, and the vault never leaves the machine it is stored on.

A hosted instance of this code runs at
`https://aida-3jvpjn2qna-as.a.run.app`, serving the built-in synthetic workspace. That is
the one host its revision answers: Cloud Run's second name for the same service comes back
as `Only a configured dashboard host is allowed`, which is the point of the gate. The
passphrase is not in this repository — `deploy/deploy.sh` writes the one its own deployment
uses into `.local/demo-access.txt`, which is git-ignored.

## What is here

```
backend/          the application: vault, board, memory, agent harness, responders
  server.py       stdlib HTTP server, the security boundary, and every local route
  memory.py       AES-256-GCM encrypted vault on SQLite, with revision history
  board_scene.py  the spatial board: objects, positions, saved arrangements
  agent_run.py    the harness loop: turns, tool rounds, approvals, event log
  agent_service.py  durable runs detached from any one HTTP request
  *_provider.py   responders behind one seam: a CLI plan, a metered key, a local model
  endpoint_provider.py  OpenAI-compatible HTTP with streaming and tool calls
  tools.py        permission records and the sandboxed command runner
  local_*.py      on-device chat, embedding, dictation and speech (all optional)
frontend/         the interface: board, orb, agent view, memory repository, settings
desktop/          the macOS wrapper: window, pairing, presence, native handoff
deploy/           the hosted entry: turn environment variables into AIDA's own records
```

## Run it locally

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python start.py            # http://127.0.0.1:8787
```

`start.py` creates `.local/vault.sqlite3` on first run and asks you to choose a
passphrase. Everything the vault holds is encrypted with it; there is no recovery path
and no copy leaves the machine.

On-device inference is a separate opt-in. With the **Local models** switch off, AIDA
answers from whatever responder you configured and never loads a weight. Installing a
model is your decision, made in Settings, and AIDA never downloads vendor tooling by
itself.

## Run it hosted

Hosted mode is the same code with a narrower door. Three environment variables decide
the difference, and none of them may come from a request:

| variable | meaning |
| --- | --- |
| `AIDA_PUBLIC_HOST` | the exact host the platform serves; widens the Host/Origin gate to it |
| `AIDA_DEMO_PASSPHRASE` | the only way into the workspace |
| `AIDA_BASE_URL` + `AIDA_MODEL` + `AIDA_KEY_ENV` | the responder the deployment selects |

`deploy/seed-host.py` writes those into the same private records Settings would use, and
refuses to start without a public host and a passphrase. What a hosted instance then
will not do:

- bind a public interface unless `AIDA_PUBLIC_HOST` is set
- answer a request whose `Host` or `Origin` is not the configured one
- create, unlock or open a real vault — the only workspace is the synthetic one
- accept a responder, key or permission change from a browser session
- expose a pairing token or a desktop capability header to anything
- serve a session cookie without `Secure` when the platform reports https

The demonstration workspace is the built-in synthetic dataset: an invented organisation,
an invented contact, and no import of anyone's history. Every person on it is fictional,
and the board you edit is shared by whoever else holds the passphrase on that instance.

```bash
docker build -t aida .
docker run -p 8080:8080 \
  -e PORT=8080 \
  -e AIDA_PUBLIC_HOST=aida.example.run.app \
  -e AIDA_DEMO_PASSPHRASE=change-me \
  -e AIDA_BASE_URL=https://<region>-aiplatform.googleapis.com/v1/projects/<project>/locations/<region>/endpoints/openapi \
  -e AIDA_MODEL=google/gemini-2.5-flash \
  -e AIDA_VENDOR_KEY=... \
  aida
```

Run one instance. Sessions and the synthetic workspace live in process memory, so
scaling out gives each visitor a separate board and no shared transcript.

## How a request is trusted

Three paths, and they do not overlap:

1. **Browser session** — a cookie plus a CSRF token issued by `/api/status`, same-origin
   only. This is the ordinary path in both modes.
2. **Desktop capability** — a header the native wrapper holds, usable only against
   loopback. A browser can never present it.
3. **Agent pairing** — a per-instance bearer token for the local agent bridge, refused
   outright for any request that carries a browser origin header.

`/api/status` is the only route that mints a session, and no route reads a vault before
`Origin`, `Host` and `Sec-Fetch-Site` have been checked.

## Responders

A responder answers; it does not route. There is no automatic fallback in either
direction — if the saved one cannot answer, the turn says so.

- **Your plan** — a vendor CLI already signed in on this machine, wrapped rather than
  replaced, isolated in its own home directory so it cannot bill an account you use
  outside AIDA.
- **Metered key** — any OpenAI-compatible HTTPS endpoint. A key is read per request from
  a 0600 file or an environment variable, and never logged, cached, or echoed.
- **This Mac** — a local model server, off by default, with explicit load and unload.

Answering, model loading and vector recall are three separate gates. A hosted answer
does not require a resident model, and switching local models off does not stop recall
you chose to keep.

## Limits worth knowing

- Hosted mode is a demonstration workspace, not a multi-tenant account system. Sessions
  are per process; there is no user table and no sharing between instances.
- No on-device weights in a container: recall falls back to keyword and graph search.
- File, command, browser and screen tools are refused hosted. A container has no
  sandbox, no microphone, and no window to read.
- Voice dictation and spoken replies are macOS paths and are not offered hosted.
- The interface is not committed as a bundle: `docker build` compiles `frontend/` in a
  Node stage, and a local run needs `npm --prefix frontend ci && npm --prefix frontend
  run build` before the backend has anything to serve.

## Deploy it

`deploy/deploy.sh` prints its plan and changes nothing until you pass `--apply`. It
enables the three APIs, writes a demonstration passphrase into `.local/demo-access.txt`
(0600, git-ignored), stores it in Secret Manager, builds the image with Cloud Build,
deploys one instance, then sets the service's own host name on the revision that serves
and runs `deploy/live-check.py` against the URL it is now serving.

```bash
deploy/deploy.sh                      # the plan, nothing written
deploy/deploy.sh --apply              # build and deploy on your billing account
AIDA_VENDOR_KEY=... deploy/deploy.sh --apply   # also answer turns
```

`AIDA_VENDOR_KEY`, if present, travels from your shell to Secret Manager and nowhere
else — not into git, not into the image, not into a log. Without a responder the
deployment still serves the board, the memory and the search; it just cannot answer a
question in prose.

## Tests

Every count below was read off a run, on 5 December 2026, against this tree:

```bash
.venv/bin/python -m unittest discover -s tests -t tests -p 'test_*.py'  # 749 tests, 1 skipped
node --test 'frontend/src/**/*.test.mjs'                                # 552 tests
python3 deploy/live-check.py                                            # 33 live assertions
```

`tests/test_host_mode.py` is the hosted contract: a configured `Host` is served, a forged
`Host`, a foreign `Origin` and `Sec-Fetch-Site: cross-site` are refused, the vault and
settings and permission writes answer 400, and the responder roster comes back empty rather
than naming a plan account or this Mac's model server. Reading that roster is asserted to
create no credential directory.

`frontend/src/deployedWiring.test.mjs` scans every component that declares a `deployed` prop
and fails on a call site that omits it — that omission is what made a hosted build recite
desktop copy about a machine it cannot see.

`frontend/src/agentToolCoverage.test.mjs` reads the backend's own tool registry, its title map
and the view's icon map, and fails on a tool the interface would render as a bare spinner — the
drift that let three browser tools ship with no icon while two retired names still had one.

`deploy/live-check.py` needs no editing to point at your service: it takes `AIDA_URL` or asks
`gcloud`, reads the passphrase from `.local/demo-access.txt`, deletes the board node it writes,
and exits nonzero if any gate slipped. Its private-string scan reports a **skip**, not a pass,
until you list the names to look for in `.local/privacy-terms.txt`; the same run proves the
matcher is not vacuous by finding the fixture's invented organisation.

`frontend/qa/host-truth.mjs` drives the served page in a Chrome started with
`--remote-debugging-port=9555`, opens every surface with real pointer events, and fails on any
sentence that claims the visitor's own machine: 25 checks against the deployed service on
5 December 2026. It clears cookies first, because a remembered session skips the gate and a run
that quietly loses two checks is not a pass. Captures land in `frontend/qa/`, untracked.

## Licence

Apache License 2.0. `backend/vendor/` holds MIT-licensed upstream code with its own
notice and provenance record; those terms travel with it.
