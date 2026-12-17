---
id: adr/0001-transactional-outbox
kind: adr
title: "ADR 0001: Transactional Outbox for Order Events"
projects: [orders-api]
tags: [architecture, events, postgres]
status: active
summary: Write order state and outgoing events in one Postgres transaction, then relay from the outbox table.
---

## Context
- `orders-api` updated Postgres and published to Redis in separate steps, so a crash between them could drop or duplicate events.

## Decision
- Insert order rows and an `outbox_events` row in the same Postgres transaction.
- A relay loop polls unpublished outbox rows in order and publishes them to Redis at least once.
- Mark rows as published only after Redis acknowledges the write.

## Rejected Options
- Dual write to Postgres and Redis inside the request handler — no atomicity across stores.
- Change data capture from Postgres WAL — extra infrastructure for a small service.

## Constraints
- Relay lag must stay under 5 seconds during normal load.
- Consumers must remain idempotent because delivery is at least once.
