---
id: gotchas/compose-rollback-image-tag
kind: gotcha
title: "Gotcha: Compose Rollback Pulls :latest Again"
projects: [orders-api]
tags: [docker, compose, deploy]
status: active
summary: Pin the API image tag in .env before every deploy; :latest silently turns a rollback into an upgrade.
cue: A Docker Compose rollback appears to restore the previous image, then the next `docker compose up -d` recreates the service from `:latest`.
evidence: "deploy log: rollback to api:2026-03-rollback, then compose up recreated api from :latest; outage 14m"
watched_paths:
  orders-api:
    - deploy/docker-compose.yml
    - .env.example
---

## Invariants
- Set `API_IMAGE_TAG` in `.env` to an immutable tag before running `docker compose up -d`.
- Never use `:latest` in production compose files.
- Record the release tag in the deploy log so rollback targets are explicit.
