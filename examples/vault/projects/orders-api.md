---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
tags: [nodejs, postgres, api]
status: active
summary: Order intake and fulfilment API backed by Postgres and a Redis queue.
---

## Invariants
- Postgres is the source of truth for orders; Redis only carries published events.
- Apply database migrations before rolling out a new API instance.
- Never expose the Postgres port outside the private Docker network.

## Code Pointers
- `deploy/docker-compose.yml` — API, Postgres, Redis, and reverse proxy services.
- `src/db/migrate.ts` — forward-only migration runner.
- `src/orders/service.ts` — order state transitions.

## Decisions
- Publish order events through the outbox table instead of dual-writing to Redis.
- Keep request handlers thin; domain rules live in `src/orders/`.
