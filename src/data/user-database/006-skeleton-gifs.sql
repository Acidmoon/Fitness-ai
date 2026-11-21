CREATE TABLE fitness_users.workout_skeleton_gifs (
  tenant_id uuid NOT NULL,
  workout_id uuid NOT NULL,
  user_id uuid NOT NULL,
  gif_ciphertext text NOT NULL CHECK (gif_ciphertext LIKE 'v1.%' AND octet_length(gif_ciphertext) <= 3500000),
  gif_bytes integer NOT NULL CHECK (gif_bytes BETWEEN 14 AND 1800000),
  width integer NOT NULL CHECK (width BETWEEN 16 AND 1024),
  height integer NOT NULL CHECK (height BETWEEN 16 AND 1024),
  frame_count integer NOT NULL CHECK (frame_count BETWEEN 1 AND 150),
  etag varchar(64) NOT NULL CHECK (length(btrim(etag)) > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, workout_id),
  FOREIGN KEY (tenant_id, workout_id) REFERENCES fitness_users.workout_records(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES fitness_users.accounts(tenant_id, id)
);
CREATE INDEX workout_skeleton_gifs_user ON fitness_users.workout_skeleton_gifs(tenant_id, user_id, updated_at DESC);

DO $policies$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['workout_skeleton_gifs']
  LOOP
    EXECUTE format('ALTER TABLE fitness_users.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE fitness_users.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY tenant_scope ON fitness_users.%I USING (tenant_id = nullif(current_setting(''fitness.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''fitness.tenant_id'', true), '''')::uuid)', relation_name);
  END LOOP;
END;
$policies$;
