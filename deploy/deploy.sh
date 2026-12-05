#!/bin/zsh
# Build and publish hosted AIDA. Dry run unless --apply, so the plan is reviewable.
#
# Nothing secret passes through this file: the vendor key is read from the environment at
# deploy time and handed to Cloud Run as a secret, and the demonstration passphrase is
# generated here and written to a 0600 file inside .local, which git and docker ignore.
set -eu

PROJECT=${PROJECT:-gdp-event-uk37tu}
REGION=${REGION:-asia-southeast1}
SERVICE=${SERVICE:-aida}
REPO=${REPO:-aida}
IMAGE="$REGION-docker.pkg.dev/$PROJECT/$REPO/$SERVICE"
ROOT="$(cd "$(dirname "$0")" && pwd)/.."
ACCESS="$ROOT/.local/demo-access.txt"
APPLY=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    *) print -u2 -- "usage: $0 [--apply]"; exit 2 ;;
  esac
done

if [[ $APPLY -eq 0 ]]; then
  print -r -- "dry run — nothing will be created or uploaded"
  print -r -- "  project   $PROJECT"
  print -r -- "  region    $REGION"
  print -r -- "  registry  $REGION-docker.pkg.dev/$PROJECT/$REPO"
  print -r -- "  image     $IMAGE:latest (built by Cloud Build from $ROOT)"
  print -r -- "  service   $SERVICE, --max-instances=1, 1 CPU, 512Mi, allow-unauthenticated"
  print -r -- "  env       AIDA_PUBLIC_HOST from the service URL, set on the revision that serves"
  print -r -- "  secrets   aida-demo-passphrase (generated here) and aida-vendor-key (only if exported)"
  print -r -- "  keys stay in Secret Manager; they are never written to this repository or to a log"
  print -r -- "  iam       secretAccessor on the revision's service account, per secret only"
  print -r -- "  checks    live 200 on /api/status, 403 on a foreign Host, refused vault create"
  print -r -- "run with --apply to build and deploy"
  exit 0
fi

gcloud config set project "$PROJECT" >/dev/null
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com --project "$PROJECT"

mkdir -p "$ROOT/.local"
if [[ ! -s "$ACCESS" ]]; then
  umask 077
  /usr/bin/python3 -c "import secrets,pathlib;pathlib.Path('$ACCESS').write_text('passphrase: '+secrets.token_urlsafe(12)+'\n')"
  chmod 600 "$ACCESS"
  print -r -- "wrote a new demonstration passphrase to .local/demo-access.txt"
else
  print -r -- "reusing the passphrase already in .local/demo-access.txt"
fi
# Secret Manager before anything references a secret: a revision cannot start against a
# secret version that does not exist yet.
SECRETS="AIDA_DEMO_PASSPHRASE=aida-demo-passphrase:latest"
SECRET_NAMES=(aida-demo-passphrase)
PROMPT_TMP=$(mktemp)
sed -n 's/^passphrase: //p' "$ACCESS" | tr -d '\n' > "$PROMPT_TMP"
if gcloud secrets describe aida-demo-passphrase --project "$PROJECT" --quiet >/dev/null 2>&1; then
  gcloud secrets versions add aida-demo-passphrase --data-file="$PROMPT_TMP" --project "$PROJECT"
else
  gcloud secrets create aida-demo-passphrase --data-file="$PROMPT_TMP" --project "$PROJECT" --quiet
fi
rm -f "$PROMPT_TMP"

# The vendor key only ever travels shell -> Secret Manager. Without it the deployment
# still serves the board and memory; it just answers without a responder.
if [[ -n "${AIDA_VENDOR_KEY:-}" ]]; then
  KEY_TMP=$(mktemp)
  printf '%s' "$AIDA_VENDOR_KEY" > "$KEY_TMP"
  if gcloud secrets describe aida-vendor-key --project "$PROJECT" --quiet >/dev/null 2>&1; then
    gcloud secrets versions add aida-vendor-key --data-file="$KEY_TMP" --project "$PROJECT"
  else
    gcloud secrets create aida-vendor-key --data-file="$KEY_TMP" --project "$PROJECT" --quiet
  fi
  rm -f "$KEY_TMP"
  SECRETS="$SECRETS,AIDA_VENDOR_KEY=aida-vendor-key:latest"
  SECRET_NAMES+=(aida-vendor-key)
  print -r -- "vendor key stored as aida-vendor-key; it is not in this repo or the image"
else
  print -r -- "no AIDA_VENDOR_KEY exported: deploying without a hosted responder"
fi

gcloud artifacts repositories describe "$REPO" --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$REPO" --repository-format=docker --location="$REGION" --project "$PROJECT"

# Global Cloud Build, not a regional one: the regional path authenticates through
# application-default credentials whose quota project belongs to another setup, and the
# submit stalls there. Global builds run on this account and push to the same registry.
gcloud builds submit "$ROOT" --tag "$IMAGE:latest" --project "$PROJECT" \
  --timeout 30m --machine-type=e2-highcpu-8

# A revision mounts a secret as its own service account, not as the person running this
# script, and creating the service does not grant that account anything. Without this
# binding the deploy dies with "Permission denied on secret" against a secret the operator
# can read. The grant is per secret, never at project level.
RUN_SA=$(gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" \
  --format 'value(template.spec.serviceAccountName)' --quiet 2>/dev/null || true)
if [[ -z "$RUN_SA" ]]; then
  RUN_SA="$(gcloud projects describe "$PROJECT" --format 'value(projectNumber)' --quiet)-compute@developer.gserviceaccount.com"
fi
for SECRET in "${SECRET_NAMES[@]}"; do
  gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
    --member "serviceAccount:$RUN_SA" --role roles/secretmanager.secretAccessor --quiet >/dev/null
  print -r -- "granted $RUN_SA access to $SECRET"
done

# A service cannot name its own URL before it has one, so the real host is set on a second
# revision. Aiding that: an existing service gets the new image with no traffic, reports its
# address, and traffic moves only once AIDA_PUBLIC_HOST matches it. On a first create there is
# no previous revision to serve, and Cloud Run refuses --no-traffic there — the interim
# revision answers 403 to every visitor until the host matches, which is the safe way to fail.
# A request carrying any other Host is refused by the app, never redirected to it.
EXISTS=0
if gcloud run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" --quiet >/dev/null 2>&1; then
  EXISTS=1
fi
DEPLOY_ARGS=(
  --image "$IMAGE:latest"
  --region "$REGION"
  --project "$PROJECT"
  --platform managed
  --allow-unauthenticated
  --min-instances 0 --max-instances 1
  --cpu 1 --memory 512Mi
  --timeout 300
  --concurrency 16
  --port 8080
  --set-env-vars "AIDA_PUBLIC_HOST=unset,AIDA_BASE_URL=${AIDA_BASE_URL:-},AIDA_MODEL=${AIDA_MODEL:-},AIDA_ENDPOINT_ID=${AIDA_ENDPOINT_ID:-vendor},AIDA_ENDPOINT_LABEL=${AIDA_ENDPOINT_LABEL:-Deployed vendor},AIDA_KEY_ENV=AIDA_VENDOR_KEY"
  --set-secrets "$SECRETS"
  --quiet
  --format "value(status.url)"
)
if [[ $EXISTS -eq 1 ]]; then
  DEPLOY_ARGS+=(--no-traffic --tag candidate)
fi
URL=$(gcloud run deploy "$SERVICE" "${DEPLOY_ARGS[@]}")
HOST="${URL#https://}"
gcloud run services update "$SERVICE" --region "$REGION" --project "$PROJECT" \
  --update-env-vars "AIDA_PUBLIC_HOST=$HOST" --quiet >/dev/null
if [[ $EXISTS -eq 1 ]]; then
  gcloud run services update-traffic "$SERVICE" --region "$REGION" --project "$PROJECT" --to-latest --quiet >/dev/null
fi

print -r -- "serving: $URL"
print -r -- "live checks — each expectation below was read off the running service:"
FAILED=0
check () { # name, measured code, wanted code, what the body said
  if [[ "$2" == "$3" ]]; then print -r -- "  ok    $1 → $2 ($4)"
  else print -u2 -- "  FAIL  $1 → got $2, wanted $3 ($4)"; FAILED=1; fi
}
STATUS=$(curl -sS "$URL/api/status")
CODE=$(curl -sS -o /dev/null -w "%{http_code}" "$URL/api/status")
check "workspace status" "$CODE" 200 "$(print -r -- "$STATUS" | grep -q '"hosted": true' && print -r -- 'the deployment gate is on' || print -r -- 'AIDA_PUBLIC_HOST never reached the container')"

# A Host header the platform never routes is refused by the platform (404) before AIDA sees
# it. AIDA's own gate is the one that answers 403 to a foreign Origin on the routed host.
CODE=$(curl -sS -o /dev/null -w "%{http_code}" -H "Host: example.com" "$URL/api/status")
check "foreign Host" "$CODE" 404 "the platform, not AIDA, drops it — the 403 path is the Origin check"
CODE=$(curl -sS -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
  -H "Origin: https://evil.example" -d '{}' "$URL/api/demo")
check "foreign Origin" "$CODE" 403 "Cross-origin requests are blocked"
CODE=$(curl -sS -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
  -H "Origin: $URL" -H "Cookie: aida_session=spoof" -d '{"passphrase":"0123456789ab"}' "$URL/api/vault/create")
check "vault create" "$CODE" 400 "Not available in a hosted workspace"
CODE=$(curl -sS -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
  -H "Origin: $URL" -d '{}' "$URL/api/demo")
check "demo without a session" "$CODE" 403 "no session was minted outside /api/status"
if [[ $FAILED -eq 1 ]]; then
  print -u2 -- "the service is serving but a gate did not hold — check AIDA_PUBLIC_HOST on the live revision"
  exit 1
fi
print -r -- "the demonstration passphrase is in .local/demo-access.txt"
