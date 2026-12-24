CREATE TABLE IF NOT EXISTS accounts(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL,
 password_hash text NOT NULL, role text NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin'))
);
CREATE TABLE IF NOT EXISTS sessions(
 digest text PRIMARY KEY, account_id uuid NOT NULL REFERENCES accounts, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, scope text NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_versions(
 profile_id uuid REFERENCES profiles, number int CHECK(number>0),
 state text NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','published','archived')),
 PRIMARY KEY(profile_id,number)
);
CREATE TABLE IF NOT EXISTS rules(
 profile_id uuid, number int, code text, spec jsonb NOT NULL,
 PRIMARY KEY(profile_id,number,code), FOREIGN KEY(profile_id,number) REFERENCES profile_versions
);
CREATE TABLE IF NOT EXISTS documents(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES accounts,
 file_name text NOT NULL, format text NOT NULL DEFAULT 'DOCX', storage_key uuid UNIQUE NOT NULL,
 uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_owner ON documents(owner_id);
CREATE TABLE IF NOT EXISTS checks(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid NOT NULL REFERENCES documents,
 profile_id uuid NOT NULL, number int NOT NULL, profile_name text NOT NULL, previous_id uuid REFERENCES checks,
 started_at timestamptz NOT NULL DEFAULT now(), state text NOT NULL DEFAULT 'running' CHECK(state IN ('running','completed','failed')),
 result_version int NOT NULL DEFAULT 1,
 FOREIGN KEY(profile_id,number) REFERENCES profile_versions, UNIQUE(id,profile_id,number)
);
CREATE INDEX IF NOT EXISTS checks_document ON checks(document_id);
CREATE TABLE IF NOT EXISTS rule_results(
 check_id uuid, profile_id uuid NOT NULL, number int NOT NULL, code text,
 status text NOT NULL CHECK(status IN ('ok','error','warning','manual')),
 actual text, location text, explanation text NOT NULL,
 PRIMARY KEY(check_id,code), FOREIGN KEY(check_id,profile_id,number) REFERENCES checks(id,profile_id,number),
 FOREIGN KEY(profile_id,number,code) REFERENCES rules
);
ALTER TABLE rule_results ADD COLUMN IF NOT EXISTS occurrences jsonb NOT NULL DEFAULT '[]';
