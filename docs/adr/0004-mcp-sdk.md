# 0004: Evaluate version 2 of the MCP TypeScript SDK

**Status:** Evaluation. This is a recommendation, not a decision.

## Recommendation

Stay on `@modelcontextprotocol/sdk` 1.29.0, pinned by the lockfile. If a migration
is needed, evaluate `@modelcontextprotocol/server` 2.6.0 or later. Its built-in
tasks extension can carry the approval flow, but it is marked experimental and
would break some clients that work today. The reason to move is protocol 2026-07-28,
which the 1.29.0 HTTP transport rejects.

## Context

When a risky call needs approval, [`handler.ts`](../../apps/mcp/src/handler.ts)
answers in one of two ways:

- A client that opts in to `io.modelcontextprotocol/tasks` on that call gets a
  task. It polls `tasks/get` for a link to the Approvals page, then the result.
- Any other client gets a normal result with `pendingApproval: true`.

The CRM does this over 2025-11-25 with its own code. The extension itself is
specified for 2026-07-28, and SDK 1.29.0 does not support it.

## Evidence

SDK 2.6.0 was tested **in isolation**: in memory, on Node 22, with sample tools and
simulated approvals. The CRM's database, login and approval code did not run on it,
and no real MCP client was used. The tool list test did use the real catalog's
schemas. CRM behaviour below comes from its own code and tests on SDK 1.29.0.

### Tool list

With the catalog's Zod 3 schemas, `tools/list` fails with `-32603` on both protocol
versions. One such tool is enough to break the list, although it can still be called.
A small adapter that supplies the JSON Schema fixes this. Every exposed operation
was then listed with the same input schema as on 1.29.0. The only difference was the
`$schema` address on tools that take no input.

### Built-in tasks

| Request | 2025-11-25 | 2026-07-28 |
| --- | --- | --- |
| Risky call with opt-in | Task | Task |
| `tasks/get` with opt-in | Works | Works |
| `tasks/get` without opt-in | `-32601` with no client capabilities, otherwise `-32021` | `-32021` |

Today's handler needs the opt-in only on the first call, and the
[task tests](../../apps/mcp/test/tasks.test.ts) poll without it. With the extension,
a 2025-11-25 client that does the same would get a task it cannot read.

The extension's own error text says it is not served on 2025-11-25. Do not rely on
the cases that work. Give those clients `pendingApproval`, or keep custom task
methods for them.

A tool must check the opt-in before it creates a task. Otherwise a client that did
not opt in gets an error instead of `pendingApproval`.

### Approval rules

| Rule | CRM today | On SDK 2.6.0 |
| --- | --- | --- |
| Human review | `tasks/update` never approves | The supplied in-memory store treats the client's `accept` as the answer. A custom store can ignore it |
| Ownership | Another agent's task looks unknown | Works if the server sets `principal` to the agent's ID |
| Expiry | Expired requests are cancelled and do not run | The store must do this |
| Repeats | Repeated cancel is safe. An action is approved once | The store and catalog must do this |
| Lock | Task methods, tool calls and resource reads are refused | Error `-32003` is unchanged |

The [task tests](../../apps/mcp/test/tasks.test.ts) and
[lock tests](../../apps/mcp/test/locked.test.ts) cover review, ownership, expiry,
cancel and lock. The [approve operation](../../packages/core/src/catalog.ts) refuses
an action that is no longer pending. Keep these rules in the catalog and the
`pending_actions` table. Neither SDK merges repeated calls to a risky tool.

Do not use a tool's `input_required` result for approval. The retry runs the tool
again with the client's own answer, not a reviewer's decision.

### Transports, resources and errors

- `createMcpHandler` serves both versions without sessions. It answers 2025-11-25
  with an event stream, where the CRM returns JSON today.
- Resources work, but error `-32002` becomes `-32602`. The CRM does not send
  `-32002` itself.

## Changes a migration would need

The CRM serves MCP over HTTP only, so stdio is not part of this work.

1. Add the schema adapter, or move the catalog to Zod 4 separately.
2. Write a task store over `pending_actions`. Refuse access when no agent ID is set.
3. Choose what 2025-11-25 clients that use tasks will receive.
4. Decide what to send a 2026-07-28 client that has not declared `elicitation.url`.
   The specification does not allow a URL request to that client.
5. Allow `server/discover` for a locked workspace.

## Migration criteria

Start when a client the CRM must support needs 2026-07-28, and the tasks extension is
stable or the team accepts the risk. Finish when, on the chosen version:

- the MCP tests pass on both protocol versions, with every changed result agreed
- no tool is lost and no input schema changes by accident
- new tests cover opt-in, ownership, a locked workspace, expiry, a cancel racing an
  approval, and a revoked agent
- each client the CRM must support has connected by hand, as described in the
  [connection guide](../mcp.md)

## Reproduce the main results

In an empty directory outside this repository, run
`npm install @modelcontextprotocol/server@2.6.0 zod3@npm:zod@3.25.76`, save this as
`probe.mjs`, then run `node probe.mjs`.

```js
import assert from "node:assert/strict";
import { McpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server";
import { InMemoryTaskStore, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod3";
const OLD = "2025-11-25", NEW = "2026-07-28", KEY = "io.modelcontextprotocol/";
const store = new InMemoryTaskStore();
async function send(version, method, params = {}, { optIn = true, schema = fromJsonSchema({ type: "object" }) } = {}) {
  const handler = createMcpHandler(() => {
    const tasks = new TasksExtension(store, { principal: () => "agent-a" });
    const server = new McpServer({ name: "probe", version: "1" }, { extensions: [tasks] });
    server.registerTool("risky", { inputSchema: schema }, (_args, ctx) => tasks.create(ctx));
    return server;
  });
  const _meta = { ...(version === NEW && { [`${KEY}protocolVersion`]: NEW, [`${KEY}clientCapabilities`]: {} }),
    ...(optIn && { [`${KEY}clientCapabilities`]: { extensions: { [`${KEY}tasks`]: {} } } }) };
  const response = await handler.fetch(new Request("http://probe.test/mcp", { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream",
    "mcp-protocol-version": version, "mcp-method": method, "mcp-name": params.name ?? params.taskId ?? "",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }) }));
  return JSON.parse((await response.text()).replace(/^[^{]*/, "")); // Drops event-stream framing.
}
for (const version of [OLD, NEW]) {
  assert.equal((await send(version, "tools/list", {}, { schema: z.object({ id: z.string() }) })).error.code, -32603);
  const { taskId } = (await send(version, "tools/call", { name: "risky", arguments: {} })).result;
  assert.equal((await send(version, "tasks/get", { taskId })).result.taskId, taskId);
  assert.equal((await send(version, "tasks/get", { taskId }, { optIn: false })).error.code, version === OLD ? -32601 : -32021);
}
console.log("All checks passed");
```

## Source

- [Tasks extension](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md)
  and [input request](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) specifications
- [SDK 2 migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2)
- Requirements [R18 to R20](../requirements.md#r18-hold-risky-agent-actions-for-review)
