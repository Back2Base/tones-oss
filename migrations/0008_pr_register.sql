-- Adds the pr register: one-line pull request shares to other engineers.
-- SQLite cannot alter a CHECK constraint, so samples is rebuilt the way 0004
-- did it: chunks first, against the new table, so dropping samples cannot
-- cascade into chunks.
CREATE TABLE samples_new (
  id TEXT PRIMARY KEY,              -- ULID
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  register TEXT NOT NULL CHECK (register IN ('casual','professional','documentation','social','pr','general')),
  source TEXT,
  content_sha256 TEXT,
  r2_key TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','processing','ready','failed')),
  error TEXT,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  word_count INTEGER NOT NULL DEFAULT 0,
  features_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','auto','email'))
);
INSERT INTO samples_new
  (id,user_id,title,register,source,content_sha256,r2_key,mime,bytes,status,error,chunk_count,word_count,features_json,created_at,updated_at,origin)
SELECT id,user_id,title,register,source,content_sha256,r2_key,mime,bytes,status,error,chunk_count,word_count,features_json,created_at,updated_at,origin
FROM samples;

CREATE TABLE chunks_new (
  id TEXT PRIMARY KEY,              -- {sampleId}-{ord}
  sample_id TEXT NOT NULL REFERENCES samples_new(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  register TEXT NOT NULL,
  ord INTEGER NOT NULL,
  text TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  features_json TEXT NOT NULL
);
INSERT INTO chunks_new (id,sample_id,user_id,register,ord,text,tokens,features_json)
SELECT id,sample_id,user_id,register,ord,text,tokens,features_json FROM chunks;

DROP TABLE chunks;
DROP TABLE samples;
-- Renaming rewrites chunks_new's foreign key to point at samples.
ALTER TABLE samples_new RENAME TO samples;
ALTER TABLE chunks_new RENAME TO chunks;
CREATE INDEX samples_user_register ON samples (user_id, register, status);
CREATE INDEX samples_user_created ON samples (user_id, created_at DESC, id DESC);
CREATE INDEX samples_user_sha ON samples (user_id, content_sha256);
CREATE INDEX samples_user_source ON samples (user_id, source);
CREATE INDEX chunks_user_register ON chunks (user_id, register);
