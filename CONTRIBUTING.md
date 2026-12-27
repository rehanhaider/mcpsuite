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

Read the [Developer Certificate of Origin 1.1](DCO) before contributing.
If you can certify that you have the right to submit your contribution under
the project's license, sign off each commit with `git commit -s`. Git adds a
`Signed-off-by:` trailer using your configured name and email. This information
becomes part of the public commit history.

The pull request check looks for a trailer matching the author name and email
on each commit. To add a missing sign-off to your own most recent commit before
pushing, run `git commit --amend --no-edit -s`. Only sign for yourself.

## License

You retain copyright and contribute to this repository under
[AGPL-3.0-only](LICENSE). Submit standalone recipes, approval-policy presets
and schema packs to [MCP Suite Recipes](https://github.com/rehanhaider/mcpsuite-recipes)
under Apache-2.0. See the [licensing FAQ](docs/licensing.md).
