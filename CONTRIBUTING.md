# Contributing to MCP Suite CRM

Thanks for your interest. We welcome small fixes and feedback. Please discuss
larger changes with the maintainers before opening a pull request.

## What's welcome right now

- **Issues and discussions** — bug reports, agent-workflow feedback, docs gaps.
- **Small fixes** — typos, docs corrections, obvious one-file bugfixes.

## What's maintainer-led right now

- Core architecture (operation catalog, policy/approval model, schema).
- New entities, new operations, new transports.
- Anything that changes the shape of `packages/core`.

Open an issue first for anything beyond a small fix.

## Ground rules for code

1. **Every behavior is an operation.** New features enter through the
   operation catalog (`packages/core/src/operations/`) — never as UI-only or
   MCP-only logic. The web app and MCP server are adapters over the same
   catalog.
2. **DB access only via `packages/db` repositories** implementing the ports in
   `packages/core/src/ports.ts`. No SQL outside `packages/db`.
3. **Schema changes edit the hand-written schema files**
   (`packages/db/src/schema-sql.ts`, `packages/db/src/pg/schema.sql`) and
   mirror them in `packages/db/src/schema.ts`. The first schema change after
   1.0.0 must include an in-place upgrade path for existing databases using
   the schema version stamp. Never edit a live database by hand.
4. **Checks must pass**: `make typecheck && make test` (and `make build` if
   you touched the web app).
5. **No new runtime dependencies** without discussion — the dependency budget
   is deliberately small.

## Developer sign-off (DCO)

By contributing you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/).
Sign your commits with `git commit -s` (adds a `Signed-off-by:` trailer).

## License

Contributions are accepted under **AGPL-3.0-only** (see `LICENSE`).
