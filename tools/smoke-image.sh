#!/usr/bin/env bash
# Starts a built server image the way .github/workflows/deploy-dev.yml does:
# update the database, run the container, ask it for /api/health.
# Everything it creates is throwaway, and no real key or service is used.
#   bash tools/smoke-image.sh <image>
set -euo pipefail
IMAGE="$1"
ID="api-smoke-$$"
cleanup() {
  docker rm -f "$ID-api" "$ID-pg" "$ID-redis" >/dev/null 2>&1 || true
  docker network rm "$ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$ID" >/dev/null
docker run -d --name "$ID-pg" --network "$ID" \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=smoke postgres:16-alpine >/dev/null
docker run -d --name "$ID-redis" --network "$ID" redis:7-alpine >/dev/null
for _ in $(seq 60); do
  docker exec "$ID-pg" pg_isready -h 127.0.0.1 -U postgres -d smoke >/dev/null 2>&1 && break
  sleep 1
done

# NODE_ENV and these names match the deploy; the values are made up.
ENVS=(
  -e NODE_ENV=production
  -e PORT=3002
  -e "DATABASE_URL=postgresql://postgres:postgres@$ID-pg:5432/smoke"
  -e "REDIS_HOST=$ID-redis"
  -e REDIS_PORT=6379
  -e FRONTEND_URL=https://smoke.invalid
  -e BETTER_AUTH_URL=https://smoke.invalid
  -e BETTER_AUTH_SECRET=smoke-only-secret-at-least-32-characters
  -e SECRET_KEY=smoke-only-secret-at-least-32-characters
  -e STRIPE_SECRET_KEY=sk_test_smoke_only
  -e STRIPE_WEBHOOK_SECRET=whsec_smoke_only
  -e AWS_REGION=ap-southeast-1
  -e AWS_S3_BUCKET=smoke-only
)
docker run --rm --network "$ID" "${ENVS[@]}" --entrypoint npx "$IMAGE" prisma migrate deploy | tail -n 3
docker run -d --name "$ID-api" --network "$ID" "${ENVS[@]}" "$IMAGE" >/dev/null

for _ in $(seq 60); do
  if BODY=$(docker exec "$ID-api" wget -qO- http://127.0.0.1:3002/api/health 2>/dev/null); then
    echo "The API started: $BODY"
    exit 0
  fi
  sleep 1
done
echo "The API didn't answer /api/health. Its log:"
docker logs "$ID-api" 2>&1 | tail -n 60
exit 1
