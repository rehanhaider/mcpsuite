-- schema.dsql.sql — the complete hand-written schema for a hosted deployment on
-- Amazon Aurora DSQL. It has the same schemas, tables, columns, constraints,
-- indexes and lookup functions as schema.sql (PostgreSQL); keep the two in step.
--
-- What differs, because of DSQL:
--   * No row-level security and no app.workspace_id setting. The database does
--     NOT hide other workspaces' rows: every query must carry its own
--     workspace_id predicate. The composite foreign keys still stop a row from
--     referencing another workspace's parent.
--   * One DDL statement per transaction, so this file has no BEGIN/COMMIT and
--     cannot be applied as one script. src/pg/dsql-init.ts sends it one statement
--     at a time, waits for the indexes, and inserts the version stamp last.
--   * Secondary indexes are built in the background (CREATE INDEX ASYNC).
--   * Database roles have no passwords. Mapping an IAM role to crm_app or
--     crm_operator (AWS IAM GRANT ...) is a deployment step, not part of this file.
--
-- Rules for editing (dsql-init.ts depends on them):
--   * every statement must be safe to run again after a partial failure;
--   * a statement ends with ";" at the end of a line, and no other line of code
--     may end with one, including inside a function body;
--   * comments take whole lines, never the end of a code line;
--   * name every index, and qualify its table with the schema.

CREATE SCHEMA IF NOT EXISTS crm;
CREATE SCHEMA IF NOT EXISTS hosting;

-- deleting: set, in its own transaction, before a workspace is removed. A
-- transaction may change at most 3,000 rows, cascaded rows included, so a large
-- workspace is emptied in batches. While it is set the lookups at the end of this
-- file lock the workspace and refuse its members and MCP grants.
CREATE TABLE IF NOT EXISTS crm.workspaces (
  id               uuid PRIMARY KEY,
  name             text NOT NULL,
  default_currency text NOT NULL DEFAULT 'USD',
  timezone         text NOT NULL DEFAULT 'UTC',
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  deleting         boolean NOT NULL DEFAULT false
);

-- Email and auth_subject (the OpenAuth `sub`) are unique across the deployment.
-- status: 'pending' (invited, may not sign in), 'active', or 'disabled' (may not
-- sign in; disabled_at says since when, and the CHECK keeps the two in step).
CREATE TABLE IF NOT EXISTS crm.users (
  id                   uuid PRIMARY KEY,
  workspace_id         uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  email                text NOT NULL,
  name                 text NOT NULL,
  password_hash        text,
  disabled_at          timestamptz,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL,
  status               text NOT NULL DEFAULT 'active',
  auth_subject         text,
  password_must_change boolean NOT NULL DEFAULT false,
  UNIQUE (workspace_id, id),
  CONSTRAINT users_status_ck CHECK (status IN ('pending', 'active', 'disabled')),
  CONSTRAINT users_status_disabled_ck CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);
CREATE UNIQUE INDEX ASYNC IF NOT EXISTS users_email_ux ON crm.users (email);
CREATE INDEX ASYNC IF NOT EXISTS users_ws_ix ON crm.users (workspace_id);
CREATE UNIQUE INDEX ASYNC IF NOT EXISTS users_auth_subject_ux ON crm.users (auth_subject) WHERE auth_subject IS NOT NULL;

-- One membership per user; role lives here; exactly one owner per workspace.
CREATE TABLE IF NOT EXISTS crm.memberships (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  role         text NOT NULL,
  created_at   timestamptz NOT NULL,
  UNIQUE (user_id),
  UNIQUE (workspace_id, user_id),
  FOREIGN KEY (workspace_id, user_id) REFERENCES crm.users (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ASYNC IF NOT EXISTS memberships_one_owner_ux ON crm.memberships (workspace_id) WHERE role = 'owner';

-- Sessions, codes and issuer storage have no workspace_id: a credential exists
-- before its workspace is known. user_id is NULL for a verified identity that has
-- no CRM user yet; email is then the adoption key.
CREATE TABLE IF NOT EXISTS crm.sessions (
  id           uuid PRIMARY KEY,
  token_hash   text NOT NULL,
  user_id      uuid REFERENCES crm.users (id) ON DELETE CASCADE,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL,
  auth_subject text,
  auth_refresh text,
  email        text,
  UNIQUE (token_hash)
);
CREATE INDEX ASYNC IF NOT EXISTS sessions_user_ix ON crm.sessions (user_id);

-- An MCP client and its creating user belong to the same workspace; deleting
-- the creator leaves the client inert (created_by_user_id goes NULL).
CREATE TABLE IF NOT EXISTS crm.mcp_clients (
  id                 uuid PRIMARY KEY,
  workspace_id       uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  name               text NOT NULL,
  token_hash         text NOT NULL,
  token_prefix       text NOT NULL,
  scopes             jsonb NOT NULL DEFAULT '[]'::jsonb,
  trust              text NOT NULL DEFAULT 'review_risky_actions',
  created_by_user_id uuid,
  created_at         timestamptz NOT NULL,
  last_used_at       timestamptz,
  revoked_at         timestamptz,
  UNIQUE (token_hash),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, created_by_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (created_by_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS mcp_clients_ws_ix ON crm.mcp_clients (workspace_id);

-- OpenAuth issuer storage. Keys are issuer-defined strings, at most 1 KiB (the
-- DSQL key limit); expires_at is the storage TTL.
CREATE TABLE IF NOT EXISTS crm.openauth_kv (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  expires_at timestamptz
);
CREATE INDEX ASYNC IF NOT EXISTS openauth_kv_expires_ix ON crm.openauth_kv (expires_at) WHERE expires_at IS NOT NULL;

-- One row per issued single-use setup or reset code. Only the hash is stored.
CREATE TABLE IF NOT EXISTS crm.auth_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES crm.users (id) ON DELETE CASCADE,
  email      text NOT NULL,
  purpose    text NOT NULL CHECK (purpose IN ('setup', 'reset')),
  code_hash  text NOT NULL UNIQUE,
  attempts   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX ASYNC IF NOT EXISTS auth_codes_user_ix ON crm.auth_codes (user_id, purpose);
CREATE INDEX ASYNC IF NOT EXISTS auth_codes_email_ix ON crm.auth_codes (email, created_at);

-- Which schema is on disk. dsql-init.ts inserts the row after everything else is
-- in place, so a missing row means setup has not finished.
CREATE TABLE IF NOT EXISTS crm.schema_version (
  version integer PRIMARY KEY
);

-- --- Workspace-owned CRM tables ---------------------------------------------

CREATE TABLE IF NOT EXISTS crm.workspace_counters (
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  entity       text NOT NULL,
  next_value   integer NOT NULL DEFAULT 1,
  PRIMARY KEY (workspace_id, entity)
);

CREATE TABLE IF NOT EXISTS crm.companies (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  display_id    integer NOT NULL,
  name          text NOT NULL,
  domain        text,
  website       text,
  linkedin      text,
  industry      text,
  hq            text,
  country       text,
  description   text,
  owner_user_id uuid,
  archived_at   timestamptz,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, display_id),
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS companies_name_ix ON crm.companies (workspace_id, name);

CREATE TABLE IF NOT EXISTS crm.people (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  display_id    integer NOT NULL,
  name          text NOT NULL,
  title         text,
  email         text,
  phone         text,
  linkedin      text,
  location      text,
  country       text,
  owner_user_id uuid,
  archived_at   timestamptz,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, display_id),
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS people_name_ix ON crm.people (workspace_id, name);

CREATE TABLE IF NOT EXISTS crm.company_people (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  company_id   uuid NOT NULL,
  person_id    uuid NOT NULL,
  role_title   text,
  is_primary   boolean NOT NULL DEFAULT false,
  status       text NOT NULL DEFAULT 'current',
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, company_id, person_id),
  FOREIGN KEY (workspace_id, company_id) REFERENCES crm.companies (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, person_id)  REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS company_people_person_ix ON crm.company_people (workspace_id, person_id);

CREATE TABLE IF NOT EXISTS crm.pipelines (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  type         text NOT NULL,
  name         text NOT NULL,
  is_default   boolean NOT NULL DEFAULT false,
  position     integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, id)
);
CREATE INDEX ASYNC IF NOT EXISTS pipelines_ws_ix ON crm.pipelines (workspace_id, type);

-- The extra UNIQUE (workspace_id, pipeline_id, id) lets engagements/deals
-- prove "stage belongs to that pipeline in that workspace" with one FK.
CREATE TABLE IF NOT EXISTS crm.stages (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  pipeline_id  uuid NOT NULL,
  name         text NOT NULL,
  color        text NOT NULL DEFAULT 'neutral',
  position     integer NOT NULL DEFAULT 0,
  probability  integer,
  outcome      text,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, pipeline_id, id),
  FOREIGN KEY (workspace_id, pipeline_id) REFERENCES crm.pipelines (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS stages_pipeline_ix ON crm.stages (workspace_id, pipeline_id);

CREATE TABLE IF NOT EXISTS crm.engagements (
  id               uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  display_id       integer NOT NULL,
  title            text NOT NULL,
  company_id       uuid,
  person_id        uuid,
  pipeline_id      uuid NOT NULL,
  stage_id         uuid NOT NULL,
  channel          text,
  source           text,
  owner_user_id    uuid,
  next_action      text,
  next_action_due  text,
  deal_id          uuid,
  archived_at      timestamptz,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  last_activity_at timestamptz,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, display_id),
  FOREIGN KEY (workspace_id, company_id) REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  FOREIGN KEY (workspace_id, person_id)  REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (person_id),
  FOREIGN KEY (workspace_id, pipeline_id) REFERENCES crm.pipelines (workspace_id, id),
  FOREIGN KEY (workspace_id, pipeline_id, stage_id) REFERENCES crm.stages (workspace_id, pipeline_id, id),
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
  -- (workspace_id, deal_id) FK added after crm.deals below (circular pair).
);
CREATE INDEX ASYNC IF NOT EXISTS engagements_ws_ix ON crm.engagements (workspace_id);
CREATE INDEX ASYNC IF NOT EXISTS engagements_stage_ix ON crm.engagements (workspace_id, stage_id);
CREATE INDEX ASYNC IF NOT EXISTS engagements_company_ix ON crm.engagements (workspace_id, company_id);
CREATE INDEX ASYNC IF NOT EXISTS engagements_person_ix ON crm.engagements (workspace_id, person_id);

CREATE TABLE IF NOT EXISTS crm.deals (
  id                  uuid PRIMARY KEY,
  workspace_id        uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  display_id          integer NOT NULL,
  title               text NOT NULL,
  company_id          uuid,
  primary_person_id   uuid,
  pipeline_id         uuid NOT NULL,
  stage_id            uuid NOT NULL,
  status              text NOT NULL DEFAULT 'open',
  amount_minor        bigint,
  currency            text NOT NULL,
  probability         integer,
  expected_close_date text,
  lost_reason         text,
  engagement_id       uuid,
  owner_user_id       uuid,
  next_action         text,
  next_action_due     text,
  closed_at           timestamptz,
  archived_at         timestamptz,
  version             integer NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  last_activity_at    timestamptz,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, display_id),
  FOREIGN KEY (workspace_id, company_id) REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  FOREIGN KEY (workspace_id, primary_person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (primary_person_id),
  FOREIGN KEY (workspace_id, pipeline_id) REFERENCES crm.pipelines (workspace_id, id),
  FOREIGN KEY (workspace_id, pipeline_id, stage_id) REFERENCES crm.stages (workspace_id, pipeline_id, id),
  FOREIGN KEY (workspace_id, engagement_id)
    REFERENCES crm.engagements (workspace_id, id) ON DELETE SET NULL (engagement_id),
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS deals_ws_ix ON crm.deals (workspace_id);
CREATE INDEX ASYNC IF NOT EXISTS deals_stage_ix ON crm.deals (workspace_id, stage_id);
CREATE INDEX ASYNC IF NOT EXISTS deals_company_ix ON crm.deals (workspace_id, company_id);

-- DSQL adds a constraint to an existing table only as NOT VALID, then validates
-- it in the background. ADD CONSTRAINT has no IF NOT EXISTS: dsql-init.ts skips
-- the "already exists" error on a repeat.
ALTER TABLE crm.engagements
  ADD CONSTRAINT engagements_deal_fk
  FOREIGN KEY (workspace_id, deal_id) REFERENCES crm.deals (workspace_id, id) ON DELETE SET NULL (deal_id)
  NOT VALID;
ALTER TABLE ASYNC crm.engagements VALIDATE CONSTRAINT engagements_deal_fk;

CREATE TABLE IF NOT EXISTS crm.deal_stakeholders (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  deal_id      uuid NOT NULL,
  person_id    uuid NOT NULL,
  role         text,
  is_primary   boolean NOT NULL DEFAULT false,
  note         text,
  UNIQUE (workspace_id, deal_id, person_id),
  FOREIGN KEY (workspace_id, deal_id)   REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, person_id) REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS crm.offerings (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  name          text NOT NULL,
  type          text NOT NULL DEFAULT 'service',
  description   text,
  active        boolean NOT NULL DEFAULT true,
  owner_user_id uuid,
  archived_at   timestamptz,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS offerings_ws_ix ON crm.offerings (workspace_id);

CREATE TABLE IF NOT EXISTS crm.engagement_offering_links (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  offering_id   uuid NOT NULL,
  entity_id     uuid NOT NULL,
  fit           text,
  note          text,
  is_primary    boolean NOT NULL DEFAULT false,
  UNIQUE (workspace_id, offering_id, entity_id),
  FOREIGN KEY (workspace_id, offering_id) REFERENCES crm.offerings (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id)   REFERENCES crm.engagements (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS engagement_offering_links_entity_ix ON crm.engagement_offering_links (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.deal_offering_links (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  offering_id   uuid NOT NULL,
  entity_id     uuid NOT NULL,
  fit           text,
  note          text,
  is_primary    boolean NOT NULL DEFAULT false,
  UNIQUE (workspace_id, offering_id, entity_id),
  FOREIGN KEY (workspace_id, offering_id) REFERENCES crm.offerings (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id)   REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS deal_offering_links_entity_ix ON crm.deal_offering_links (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.activities (
  id               uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  display_id       integer,
  title            text,
  body             text,
  company_id       uuid,
  person_id        uuid,
  engagement_id    uuid,
  deal_id          uuid,
  due_at           text,
  assignee_user_id uuid,
  completed_at     timestamptz,
  actor_type       text NOT NULL DEFAULT 'human',
  actor_user_id    uuid,
  actor_client_id  uuid,
  meta             jsonb,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, company_id)    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  FOREIGN KEY (workspace_id, person_id)     REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (person_id),
  FOREIGN KEY (workspace_id, engagement_id) REFERENCES crm.engagements (workspace_id, id) ON DELETE SET NULL (engagement_id),
  FOREIGN KEY (workspace_id, deal_id)       REFERENCES crm.deals (workspace_id, id) ON DELETE SET NULL (deal_id),
  FOREIGN KEY (workspace_id, assignee_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (assignee_user_id),
  FOREIGN KEY (workspace_id, actor_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (actor_user_id),
  FOREIGN KEY (workspace_id, actor_client_id)
    REFERENCES crm.mcp_clients (workspace_id, id) ON DELETE SET NULL (actor_client_id)
);
CREATE INDEX ASYNC IF NOT EXISTS activities_ws_ix ON crm.activities (workspace_id, created_at);
CREATE INDEX ASYNC IF NOT EXISTS activities_kind_ix ON crm.activities (workspace_id, kind);
CREATE INDEX ASYNC IF NOT EXISTS activities_company_ix ON crm.activities (workspace_id, company_id);
CREATE INDEX ASYNC IF NOT EXISTS activities_person_ix ON crm.activities (workspace_id, person_id);
CREATE INDEX ASYNC IF NOT EXISTS activities_engagement_ix ON crm.activities (workspace_id, engagement_id);
CREATE INDEX ASYNC IF NOT EXISTS activities_deal_ix ON crm.activities (workspace_id, deal_id);
CREATE INDEX ASYNC IF NOT EXISTS activities_due_ix ON crm.activities (workspace_id, due_at);

CREATE TABLE IF NOT EXISTS crm.tags (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  name         text NOT NULL,
  color        text NOT NULL DEFAULT 'neutral',
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS crm.company_tags (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  tag_id       uuid NOT NULL,
  entity_id    uuid NOT NULL,
  UNIQUE (workspace_id, tag_id, entity_id),
  FOREIGN KEY (workspace_id, tag_id)    REFERENCES crm.tags (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.companies (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS company_tags_entity_ix ON crm.company_tags (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.person_tags (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  tag_id       uuid NOT NULL,
  entity_id    uuid NOT NULL,
  UNIQUE (workspace_id, tag_id, entity_id),
  FOREIGN KEY (workspace_id, tag_id)    REFERENCES crm.tags (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS person_tags_entity_ix ON crm.person_tags (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.engagement_tags (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  tag_id       uuid NOT NULL,
  entity_id    uuid NOT NULL,
  UNIQUE (workspace_id, tag_id, entity_id),
  FOREIGN KEY (workspace_id, tag_id)    REFERENCES crm.tags (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.engagements (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS engagement_tags_entity_ix ON crm.engagement_tags (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.deal_tags (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  tag_id       uuid NOT NULL,
  entity_id    uuid NOT NULL,
  UNIQUE (workspace_id, tag_id, entity_id),
  FOREIGN KEY (workspace_id, tag_id)    REFERENCES crm.tags (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS deal_tags_entity_ix ON crm.deal_tags (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.lists (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text,
  color        text NOT NULL DEFAULT 'neutral',
  entity_type  text,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS crm.company_list_members (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  list_id      uuid NOT NULL,
  entity_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, list_id, entity_id),
  FOREIGN KEY (workspace_id, list_id)   REFERENCES crm.lists (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.companies (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS company_list_members_entity_ix ON crm.company_list_members (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.person_list_members (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  list_id      uuid NOT NULL,
  entity_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, list_id, entity_id),
  FOREIGN KEY (workspace_id, list_id)   REFERENCES crm.lists (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS person_list_members_entity_ix ON crm.person_list_members (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.engagement_list_members (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  list_id      uuid NOT NULL,
  entity_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, list_id, entity_id),
  FOREIGN KEY (workspace_id, list_id)   REFERENCES crm.lists (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.engagements (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS engagement_list_members_entity_ix ON crm.engagement_list_members (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.deal_list_members (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  list_id      uuid NOT NULL,
  entity_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, list_id, entity_id),
  FOREIGN KEY (workspace_id, list_id)   REFERENCES crm.lists (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS deal_list_members_entity_ix ON crm.deal_list_members (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.custom_field_definitions (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  entity_type  text NOT NULL,
  key          text NOT NULL,
  label        text NOT NULL,
  type         text NOT NULL,
  options      jsonb,
  required     boolean NOT NULL DEFAULT false,
  position     integer NOT NULL DEFAULT 0,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, entity_type, key)
);

CREATE TABLE IF NOT EXISTS crm.company_custom_field_values (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  field_id     uuid NOT NULL,
  entity_id    uuid NOT NULL,
  value        jsonb,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, field_id, entity_id),
  FOREIGN KEY (workspace_id, field_id)  REFERENCES crm.custom_field_definitions (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.companies (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS company_cfv_entity_ix ON crm.company_custom_field_values (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.person_custom_field_values (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  field_id     uuid NOT NULL,
  entity_id    uuid NOT NULL,
  value        jsonb,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, field_id, entity_id),
  FOREIGN KEY (workspace_id, field_id)  REFERENCES crm.custom_field_definitions (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS person_cfv_entity_ix ON crm.person_custom_field_values (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.engagement_custom_field_values (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  field_id     uuid NOT NULL,
  entity_id    uuid NOT NULL,
  value        jsonb,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, field_id, entity_id),
  FOREIGN KEY (workspace_id, field_id)  REFERENCES crm.custom_field_definitions (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.engagements (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS engagement_cfv_entity_ix ON crm.engagement_custom_field_values (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.deal_custom_field_values (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  field_id     uuid NOT NULL,
  entity_id    uuid NOT NULL,
  value        jsonb,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, field_id, entity_id),
  FOREIGN KEY (workspace_id, field_id)  REFERENCES crm.custom_field_definitions (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS deal_cfv_entity_ix ON crm.deal_custom_field_values (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.offering_custom_field_values (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  field_id     uuid NOT NULL,
  entity_id    uuid NOT NULL,
  value        jsonb,
  updated_at   timestamptz NOT NULL,
  UNIQUE (workspace_id, field_id, entity_id),
  FOREIGN KEY (workspace_id, field_id)  REFERENCES crm.custom_field_definitions (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, entity_id) REFERENCES crm.offerings (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ASYNC IF NOT EXISTS offering_cfv_entity_ix ON crm.offering_custom_field_values (workspace_id, entity_id);

CREATE TABLE IF NOT EXISTS crm.saved_views (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  name          text NOT NULL,
  entity_type   text NOT NULL,
  filters       jsonb NOT NULL DEFAULT '{}'::jsonb,
  visibility    text NOT NULL DEFAULT 'private',
  owner_user_id uuid,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, owner_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (owner_user_id)
);
CREATE INDEX ASYNC IF NOT EXISTS saved_views_ws_ix ON crm.saved_views (workspace_id);

CREATE TABLE IF NOT EXISTS crm.pending_actions (
  id                     uuid PRIMARY KEY,
  workspace_id           uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  operation              text NOT NULL,
  input                  jsonb NOT NULL,
  preview                jsonb,
  risk_category          text NOT NULL,
  status                 text NOT NULL DEFAULT 'pending',
  requested_by_type      text NOT NULL,
  requested_by_user_id   uuid,
  requested_by_client_id uuid,
  requested_at           timestamptz NOT NULL,
  reviewed_by_user_id    uuid,
  reviewed_at            timestamptz,
  review_note            text,
  result                 jsonb,
  expires_at             timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, requested_by_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (requested_by_user_id),
  FOREIGN KEY (workspace_id, reviewed_by_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (reviewed_by_user_id),
  FOREIGN KEY (workspace_id, requested_by_client_id)
    REFERENCES crm.mcp_clients (workspace_id, id) ON DELETE SET NULL (requested_by_client_id)
);
CREATE INDEX ASYNC IF NOT EXISTS pending_ws_status_ix ON crm.pending_actions (workspace_id, status);

-- entity_type/entity_id are plain text: audit rows are history, not references.
CREATE TABLE IF NOT EXISTS crm.audit_events (
  id              uuid PRIMARY KEY,
  workspace_id    uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  operation       text NOT NULL,
  entity_type     text,
  entity_id       text,
  summary         text NOT NULL,
  meta            jsonb,
  actor_type      text NOT NULL,
  actor_user_id   uuid,
  actor_client_id uuid,
  surface         text NOT NULL,
  created_at      timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, actor_user_id)
    REFERENCES crm.users (workspace_id, id) ON DELETE SET NULL (actor_user_id),
  FOREIGN KEY (workspace_id, actor_client_id)
    REFERENCES crm.mcp_clients (workspace_id, id) ON DELETE SET NULL (actor_client_id)
);
CREATE INDEX ASYNC IF NOT EXISTS audit_ws_ix ON crm.audit_events (workspace_id, created_at);
CREATE INDEX ASYNC IF NOT EXISTS audit_entity_ix ON crm.audit_events (workspace_id, entity_type, entity_id);

-- --- Hosting control's own records ------------------------------------------
-- crm_app has no access to this schema; it reads one workspace's access state
-- through crm.workspace_access_state. service_audit has no foreign key because
-- it outlives the workspace.

CREATE TABLE IF NOT EXISTS hosting.idempotency_receipts (
  idempotency_key text PRIMARY KEY,
  action          text NOT NULL,
  request_hash    text NOT NULL,
  target_hash     text,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completed')),
  http_status     integer,
  response_body   text,
  request_id      text NOT NULL,
  created_at      timestamptz NOT NULL,
  completed_at    timestamptz
);

CREATE TABLE IF NOT EXISTS hosting.workspace_access (
  workspace_id      uuid PRIMARY KEY REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  access_mode       text NOT NULL DEFAULT 'active' CHECK (access_mode IN ('active', 'locked')),
  access_expires_at timestamptz,
  version           integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL
);

-- workspace_id is text: a request may name an id that never existed.
CREATE TABLE IF NOT EXISTS hosting.service_audit (
  id               uuid PRIMARY KEY,
  request_id       text NOT NULL,
  idempotency_key  text,
  action           text NOT NULL,
  method           text NOT NULL,
  path             text NOT NULL,
  workspace_id     text,
  target_hash      text,
  reason           text,
  service_identity text NOT NULL,
  result_code      text NOT NULL,
  http_status      integer NOT NULL,
  retryable        boolean NOT NULL DEFAULT false,
  product_version  text,
  started_at       timestamptz NOT NULL,
  completed_at     timestamptz NOT NULL
);
CREATE INDEX ASYNC IF NOT EXISTS service_audit_ws_ix ON hosting.service_audit (workspace_id);
CREATE INDEX ASYNC IF NOT EXISTS service_audit_hash_ix ON hosting.service_audit (target_hash);

CREATE TABLE IF NOT EXISTS hosting.auth_delivery_outbox (
  id           uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES crm.workspaces (id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  purpose      text NOT NULL CHECK (purpose IN ('setup', 'reset')),
  state        text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'abandoned')),
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL
);
CREATE INDEX ASYNC IF NOT EXISTS auth_outbox_state_ix ON hosting.auth_delivery_outbox (state, created_at);
CREATE INDEX ASYNC IF NOT EXISTS auth_outbox_ws_ix ON hosting.auth_delivery_outbox (workspace_id);

-- --- Roles --------------------------------------------------------------------
--   crm_app                web, operation API and MCP runtime
--   crm_operator           private hosting-control service
--   crm_identity_resolver  cannot log in; owns the three SECURITY DEFINER lookups
--
-- The role that runs setup owns the tables, so no runtime role can alter them.
-- CREATE ROLE has no IF NOT EXISTS: dsql-init.ts skips "already exists".

CREATE ROLE crm_app WITH LOGIN;
CREATE ROLE crm_operator WITH LOGIN;
CREATE ROLE crm_identity_resolver;

GRANT USAGE ON SCHEMA crm TO crm_app, crm_operator, crm_identity_resolver;
GRANT USAGE ON SCHEMA hosting TO crm_operator, crm_identity_resolver;

-- A new table is unreachable for the runtime roles until it is listed here.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  crm.workspaces,
  crm.users,
  crm.memberships,
  crm.mcp_clients,
  crm.workspace_counters,
  crm.companies,
  crm.people,
  crm.company_people,
  crm.pipelines,
  crm.stages,
  crm.engagements,
  crm.deals,
  crm.deal_stakeholders,
  crm.offerings,
  crm.engagement_offering_links,
  crm.deal_offering_links,
  crm.activities,
  crm.tags,
  crm.company_tags,
  crm.person_tags,
  crm.engagement_tags,
  crm.deal_tags,
  crm.lists,
  crm.company_list_members,
  crm.person_list_members,
  crm.engagement_list_members,
  crm.deal_list_members,
  crm.custom_field_definitions,
  crm.company_custom_field_values,
  crm.person_custom_field_values,
  crm.engagement_custom_field_values,
  crm.deal_custom_field_values,
  crm.offering_custom_field_values,
  crm.saved_views,
  crm.pending_actions,
  crm.audit_events
TO crm_app, crm_operator;

-- crm_app signs users in and keeps the issuer storage.
GRANT SELECT, INSERT, UPDATE, DELETE ON crm.sessions, crm.openauth_kv, crm.auth_codes TO crm_app;

-- crm_operator issues codes and removes codes, sessions and issuer keys. The column
-- grants keep it from reading any credential (openauth_kv.value,
-- sessions.token_hash/auth_refresh, auth_codes.code_hash), and it cannot write
-- issuer records.
GRANT SELECT (id, user_id, email), DELETE ON crm.sessions TO crm_operator;
GRANT SELECT (id, user_id, email, purpose, created_at, used_at), INSERT, UPDATE (used_at), DELETE ON crm.auth_codes TO crm_operator;
GRANT SELECT (key, expires_at), DELETE ON crm.openauth_kv TO crm_operator;
GRANT SELECT ON crm.schema_version TO crm_operator;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  hosting.idempotency_receipts,
  hosting.workspace_access,
  hosting.auth_delivery_outbox
TO crm_operator;
-- Audit rows are never deleted; UPDATE is for the redaction after a deletion.
GRANT SELECT, INSERT, UPDATE ON hosting.service_audit TO crm_operator;

GRANT SELECT ON crm.openauth_kv TO crm_identity_resolver;
GRANT SELECT ON hosting.workspace_access TO crm_identity_resolver;
GRANT SELECT (id, deleting) ON crm.workspaces TO crm_identity_resolver;

-- --- Lookups --------------------------------------------------------------------
-- The same names, arguments and results as in schema.sql, so both adapters share
-- their queries. Each answers one keyed question with a single SELECT.

-- These read tables their callers can already read, so they run as the caller.
--
-- While a workspace is being deleted, its members are still found but reported as
-- 'disabled', even after their membership row is gone. A missing row would mean
-- "no such account", and hosted sign-in would then register the email afresh. So
-- the deletion must remove crm.users rows last, with the workspace row.

CREATE OR REPLACE FUNCTION crm.identity_by_email(p_email text)
RETURNS TABLE (
  user_id uuid,
  workspace_id uuid,
  role text,
  status text,
  email text,
  auth_subject text,
  password_must_change boolean,
  disabled_at timestamptz
)
LANGUAGE sql STABLE
AS $$
  SELECT u.id, u.workspace_id, m.role,
    CASE WHEN w.deleting THEN 'disabled' ELSE u.status END,
    u.email, u.auth_subject, u.password_must_change,
    CASE WHEN w.deleting THEN coalesce(u.disabled_at, w.updated_at) ELSE u.disabled_at END
  FROM crm.users u
  JOIN crm.workspaces w ON w.id = u.workspace_id
  LEFT JOIN crm.memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id
  WHERE u.email = lower(p_email)
    AND (w.deleting OR m.id IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION crm.identity_by_subject(p_subject text)
RETURNS TABLE (
  user_id uuid,
  workspace_id uuid,
  role text,
  status text,
  email text,
  auth_subject text,
  password_must_change boolean,
  disabled_at timestamptz
)
LANGUAGE sql STABLE
AS $$
  SELECT u.id, u.workspace_id, m.role,
    CASE WHEN w.deleting THEN 'disabled' ELSE u.status END,
    u.email, u.auth_subject, u.password_must_change,
    CASE WHEN w.deleting THEN coalesce(u.disabled_at, w.updated_at) ELSE u.disabled_at END
  FROM crm.users u
  JOIN crm.workspaces w ON w.id = u.workspace_id
  LEFT JOIN crm.memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id
  WHERE u.auth_subject IS NOT NULL AND u.auth_subject = p_subject
    AND (w.deleting OR m.id IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION crm.identity_by_user_id(p_user_id uuid)
RETURNS TABLE (
  user_id uuid,
  workspace_id uuid,
  role text,
  status text,
  email text,
  auth_subject text,
  password_must_change boolean,
  disabled_at timestamptz
)
LANGUAGE sql STABLE
AS $$
  SELECT u.id, u.workspace_id, m.role,
    CASE WHEN w.deleting THEN 'disabled' ELSE u.status END,
    u.email, u.auth_subject, u.password_must_change,
    CASE WHEN w.deleting THEN coalesce(u.disabled_at, w.updated_at) ELSE u.disabled_at END
  FROM crm.users u
  JOIN crm.workspaces w ON w.id = u.workspace_id
  LEFT JOIN crm.memberships m ON m.user_id = u.id AND m.workspace_id = u.workspace_id
  WHERE u.id = p_user_id
    AND (w.deleting OR m.id IS NOT NULL)
$$;

-- An MCP grant works only while the user who created it is active and the
-- workspace is not being deleted.
CREATE OR REPLACE FUNCTION crm.resolve_mcp_key(p_token_hash text)
RETURNS TABLE (
  client_id uuid,
  workspace_id uuid,
  user_id uuid,
  role text,
  scopes jsonb,
  trust text,
  enabled boolean
)
LANGUAGE sql STABLE
AS $$
  SELECT
    c.id,
    c.workspace_id,
    u.id,
    m.role,
    c.scopes,
    c.trust,
    (NOT w.deleting AND c.revoked_at IS NULL AND u.id IS NOT NULL AND u.status = 'active')
  FROM crm.mcp_clients c
  JOIN crm.workspaces w ON w.id = c.workspace_id
  LEFT JOIN crm.users u
    ON u.id = c.created_by_user_id AND u.workspace_id = c.workspace_id
  LEFT JOIN crm.memberships m
    ON m.user_id = u.id AND m.workspace_id = c.workspace_id
  WHERE c.token_hash = p_token_hash
$$;

-- Every pending delivery, oldest first: ids and purpose only.
CREATE OR REPLACE FUNCTION hosting.pending_auth_deliveries()
RETURNS TABLE (id uuid, workspace_id uuid, user_id uuid, purpose text, attempts integer)
LANGUAGE sql STABLE
AS $$
  SELECT o.id, o.workspace_id, o.user_id, o.purpose, o.attempts
  FROM hosting.auth_delivery_outbox o
  WHERE o.state = 'pending'
  ORDER BY o.created_at
$$;

-- These read what their caller may not, so they run as crm_identity_resolver.

-- The verified email an OpenAuth subject was minted for, from the issuer's
-- records: "email" + chr(31) + <email> + chr(31) + "subject". The range on key
-- finds the "email" records through the primary key (the collation is C).
CREATE OR REPLACE FUNCTION crm.email_for_auth_subject(p_subject text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = crm
AS $$
  SELECT split_part(key, chr(31), 2)
  FROM crm.openauth_kv
  WHERE key >= 'email' || chr(31) AND key < 'email' || chr(32)
    AND array_length(string_to_array(key, chr(31)), 1) = 3
    AND split_part(key, chr(31), 3) = 'subject'
    AND value = to_jsonb(p_subject)
    AND (expires_at IS NULL OR expires_at > now())
  ORDER BY key
  LIMIT 1
$$;

-- Whether a password credential exists for an email: yes or no, never the hash.
CREATE OR REPLACE FUNCTION crm.has_password_credential(p_email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = crm
AS $$
  SELECT EXISTS (
    SELECT 1 FROM crm.openauth_kv
    WHERE key = 'email' || chr(31) || lower(btrim(p_email)) || chr(31) || 'password'
      AND (expires_at IS NULL OR expires_at > now())
  )
$$;

-- One workspace's stored lock and expiry; no row means active. A workspace being
-- deleted is always locked, even after its workspace_access row is gone. It
-- answers for whichever id it is given, so the caller must pass its own workspace.
CREATE OR REPLACE FUNCTION crm.workspace_access_state(p_workspace_id uuid)
RETURNS TABLE (access_mode text, access_expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = crm
AS $$
  SELECT
    CASE WHEN w.deleting THEN 'locked' ELSE a.access_mode END,
    CASE WHEN w.deleting THEN NULL ELSE a.access_expires_at END
  FROM crm.workspaces w
  LEFT JOIN hosting.workspace_access a ON a.workspace_id = w.id
  WHERE w.id = p_workspace_id
    AND (w.deleting OR a.workspace_id IS NOT NULL)
$$;

-- Changing the owner needs membership in the new owner role, and that role needs
-- CREATE on the schema while it happens.
GRANT crm_identity_resolver TO CURRENT_USER;
GRANT CREATE ON SCHEMA crm TO crm_identity_resolver;
ALTER FUNCTION crm.email_for_auth_subject(text) OWNER TO crm_identity_resolver;
ALTER FUNCTION crm.has_password_credential(text) OWNER TO crm_identity_resolver;
ALTER FUNCTION crm.workspace_access_state(uuid) OWNER TO crm_identity_resolver;
REVOKE CREATE ON SCHEMA crm FROM crm_identity_resolver;

REVOKE ALL ON FUNCTION crm.identity_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.identity_by_subject(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.identity_by_user_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.resolve_mcp_key(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.email_for_auth_subject(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.has_password_credential(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION crm.workspace_access_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION hosting.pending_auth_deliveries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm.identity_by_email(text) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.identity_by_subject(text) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.identity_by_user_id(uuid) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.resolve_mcp_key(text) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.email_for_auth_subject(text) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.has_password_credential(text) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.workspace_access_state(uuid) TO crm_app;
GRANT EXECUTE ON FUNCTION crm.email_for_auth_subject(text) TO crm_operator;
GRANT EXECUTE ON FUNCTION crm.has_password_credential(text) TO crm_operator;
GRANT EXECUTE ON FUNCTION hosting.pending_auth_deliveries() TO crm_operator;
