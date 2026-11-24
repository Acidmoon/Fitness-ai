CREATE TABLE fitness_users.student_profiles (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  schema_version varchar(16) NOT NULL CHECK (schema_version = '1.0'),
  version integer NOT NULL CHECK (version >= 1),
  sealed_profile text NOT NULL CHECK (sealed_profile LIKE 'v1.%' AND octet_length(sealed_profile) <= 32768),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES fitness_users.accounts(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE fitness_users.recommendation_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  schema_version varchar(16) NOT NULL CHECK (schema_version = '1.0'),
  policy_version varchar(40) NOT NULL,
  plan_date date NOT NULL,
  exercise_count integer NOT NULL CHECK (exercise_count BETWEEN 0 AND 16),
  sealed_plan text NOT NULL CHECK (sealed_plan LIKE 'v1.%' AND octet_length(sealed_plan) <= 65536),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES fitness_users.accounts(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX recommendation_events_user ON fitness_users.recommendation_events(tenant_id, user_id, created_at DESC);

CREATE TABLE fitness_users.workout_feedbacks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  schema_version varchar(16) NOT NULL CHECK (schema_version = '1.0'),
  exercise varchar(128) NOT NULL,
  action varchar(16) NOT NULL CHECK (action IN ('completed', 'skipped')),
  feeling varchar(16) NOT NULL CHECK (feeling IN ('easy', 'just-right', 'hard')),
  has_discomfort boolean NOT NULL DEFAULT false,
  workout_id uuid,
  recommendation_id uuid,
  sealed_feedback text NOT NULL CHECK (sealed_feedback LIKE 'v1.%' AND octet_length(sealed_feedback) <= 16384),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES fitness_users.accounts(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX workout_feedbacks_user ON fitness_users.workout_feedbacks(tenant_id, user_id, created_at DESC);
CREATE INDEX workout_feedbacks_user_exercise ON fitness_users.workout_feedbacks(tenant_id, user_id, exercise, created_at DESC);

DO $policies$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['student_profiles', 'recommendation_events', 'workout_feedbacks']
  LOOP
    EXECUTE format('ALTER TABLE fitness_users.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE fitness_users.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY tenant_scope ON fitness_users.%I USING (tenant_id = nullif(current_setting(''fitness.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''fitness.tenant_id'', true), '''')::uuid)', relation_name);
  END LOOP;
END;
$policies$;
