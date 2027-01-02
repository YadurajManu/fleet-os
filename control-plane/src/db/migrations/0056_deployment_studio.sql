-- Deployment Studio: persisted import drafts, first-class environments, and
-- pull-request preview bookkeeping. Existing services stay production.

CREATE TABLE IF NOT EXISTS studio_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id uuid NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  source text NOT NULL,
  project text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS studio_drafts_fleet_idx ON studio_drafts (fleet_id, updated_at);

CREATE TABLE IF NOT EXISTS studio_environments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id uuid NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  project text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  branch text,
  parent_environment_id uuid REFERENCES studio_environments(id) ON DELETE SET NULL,
  preview_pull_request integer,
  preview_expires_at timestamptz,
  isolated boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_environments_fleet_project_name_key
  ON studio_environments (fleet_id, project, name);
CREATE INDEX IF NOT EXISTS studio_environments_preview_idx
  ON studio_environments (fleet_id, preview_pull_request);

CREATE TABLE IF NOT EXISTS studio_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id uuid NOT NULL REFERENCES fleets(id) ON DELETE CASCADE,
  name text NOT NULL,
  source text NOT NULL,
  repo_full_name text,
  branch text,
  manifest text,
  generated_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  detection jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_projects_fleet_name_key ON studio_projects (fleet_id, name);

ALTER TABLE github_repositories
  ADD COLUMN IF NOT EXISTS preview_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS preview_limit integer NOT NULL DEFAULT 3;
