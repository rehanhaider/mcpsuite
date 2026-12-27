# Glossary

These are the words used in the app, the API and the docs. For the rules behind
them, see the [requirements](requirements.md).

## CRM terms

| Term | Meaning |
| --- | --- |
| **Activity** | An entry on a record's timeline, such as a note, call, email, meeting, task or stage change. Logging an email does not send it. |
| **Archive** | Hide a record from normal lists. An archived record can be restored. |
| **Company** | An organization you deal with. It can be linked to many people. |
| **Contact list** | A named group you choose by hand, such as "Consulting clients". It can hold people, companies, leads and deals, or be limited to one type. |
| **Custom field** | An extra field that an admin adds to a record type, such as a "Renewal date" on companies. |
| **Deal** | A possible sale with an amount, currency and stage. Its status is `open`, `won` or `lost`. |
| **Display ID** | The short, readable reference for a record, such as `DEAL-12`. The API uses the longer `id`. |
| **Engagement** | The API name for a **lead**. The app says "Lead", while operations use names such as `engagement.create`. |
| **Hard delete** | Remove a record permanently. This needs an admin. |
| **Lead** | An early sales conversation with a person, a company or both. You can turn it into a deal. |
| **Minor units** | The smallest unit of a currency. 5,000.00 USD is stored as `500000`. |
| **Offering** | A product, service or package you sell. You can link it to leads and deals. |
| **Owner (record)** | The user responsible for a company, person, lead, deal or offering. This is different from the workspace owner role. |
| **Person** | A contact. A person can be linked to companies and to deals. |
| **Pipeline** | An ordered set of stages. Leads and deals have separate pipelines. |
| **Saved view** | A stored set of filters. Results change as records change, unlike a contact list. |
| **Stage** | One step in a pipeline, such as "Proposal". |
| **Stakeholder** | A person involved in a deal, with an optional role such as "champion". |
| **Stale** | Without activity for longer than the workspace limit. The defaults are 14 days for leads and 30 days for open deals. |
| **Tag** | A short label you can put on companies, people, leads and deals. |
| **Task** | An activity that can have a due date and an assignee, and can be completed. |
| **Version** | A number that goes up when a record changes. Send it as `expectedVersion` to avoid overwriting someone else's change. |
| **Workspace** | The boundary around one team's records, users, agents and settings. |

## Access terms

| Term | Meaning |
| --- | --- |
| **Actor** | Who did something: a human, an agent or the system. |
| **Role** | What a user may do. From least to most access, the roles are `viewer`, `member`, `admin` and `owner`. |
| **Session** | A signed-in browser, identified by the `mcpsuite_session` cookie. |
| **Setup code** | A one-time code that a new user exchanges for a password. A reset code does the same for an existing user. |

## Agent terms

| Term | Meaning |
| --- | --- |
| **Agent** | A named connection that lets an app act for the user who allowed it. The API calls it `mcpClient`. |
| **Approval** | An admin's decision to run or reject a pending action. |
| **Audit event** | A record of an action, who did it and where it came from. |
| **Context bundle** | A record with its related people, activity, tasks and other details, returned in one call. |
| **MCP** | Model Context Protocol, the standard that agents use to call this CRM's tools. |
| **Operation** | A named action such as `company.create`. As an MCP tool it is called `company_create`. |
| **Operation catalog** | The full list of operations, shared by the web app, HTTP operation API and MCP. |
| **Pending action** | A risky agent request that is stored until it is approved, rejected or cancelled. It can be approved for seven days. |
| **Risk category** | The reason an operation may need approval: `destructive`, `bulk`, `config`, `data` or `admin`. |
| **Scope** | A limit on what an agent may reach: `read`, `write`, `approvals` or `admin`. Agents can have only `read` and `write`. |
| **Tool** | An operation as an MCP client sees it. |
| **Trust profile** | The rule for which risky operations an agent may run without approval. Every agent has `review_risky_actions`, which allows none. |

## OAuth terms

| Term | Meaning |
| --- | --- |
| **Access token** | A secret that lets an MCP client call `/mcp` for one hour. |
| **Canonical origin** | The one public address of your CRM, such as `https://crm.example.com`, set with `MCPSUITE_BASE_URL`. A loopback address needs no setting. |
| **Client ID metadata document** | A public JSON file that describes an MCP client. Its HTTPS address is the client's ID, so there is no registration step in the CRM. |
| **Consent** | The step where a signed-in user chooses Allow or Cancel for an MCP client. It is the only way to create an agent. |
| **Loopback address** | An address that reaches only the same computer, such as `http://127.0.0.1`. |
| **PKCE** | A check that the program exchanging an authorization code is the one that asked for it. The CRM requires the `S256` method. |
| **Redirect address** | Where the browser goes after consent. The client must list it in its metadata document. |
| **Refresh token** | A secret used to get a new access token. It lasts 30 days and is replaced on use. |
| **Resource** | The server a token is for. Here it is always `<canonical origin>/mcp`. |
