---
id: contracts/order-events
kind: contract
title: Order Events Contract
projects: [orders-api, billing-worker]
tags: [events, queue, contract]
status: active
summary: Shared order event payload, idempotency key, and signature rules between orders-api and billing-worker.
watched_paths:
  orders-api:
    - src/events/**
    - src/orders/service.ts
  billing-worker:
    - src/consumers/**
---

## Boundary
- Producer: `orders-api` publishes `order.created`, `order.paid`, and `order.cancelled`.
- Consumer: `billing-worker` owns invoice creation and must tolerate duplicate deliveries.

## Wire Format
- Envelope fields: `event_id`, `event_type`, `occurred_at`, `order_id`, `payload`.
- `event_id` is a UUID generated once per state transition and reused on every retry.
- Consumers deduplicate on `event_id` for at least 72 hours.

## Security
- Every message includes an `X-Signature-Hmac` header over the raw body using `ORDER_EVENTS_SECRET`.
- Rotate the shared secret by accepting the previous key for one deploy window.

## Env
- `ORDER_EVENTS_URL` — Redis queue endpoint shared by both repos.
- `ORDER_EVENTS_SECRET` — HMAC signing secret; never commit a real value.
