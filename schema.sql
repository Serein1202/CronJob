-- cronflare D1 schema
-- 表结构参照 cron-job.org 的 struct_node.sql / struct_master.sql 精简平移

CREATE TABLE IF NOT EXISTS user (
  userid                    INTEGER PRIMARY KEY AUTOINCREMENT,
  email                     TEXT NOT NULL UNIQUE,
  password_hash             TEXT NOT NULL,
  salt                      TEXT NOT NULL,
  timezone                  TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  email_notifications       INTEGER NOT NULL DEFAULT 1,
  created                   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session (
  token                     TEXT PRIMARY KEY,
  userid                    INTEGER NOT NULL,
  device                    TEXT NOT NULL DEFAULT '',
  expires                   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user ON session(userid);

CREATE TABLE IF NOT EXISTS folder (
  folderid                  INTEGER PRIMARY KEY AUTOINCREMENT,
  userid                    INTEGER NOT NULL,
  title                     TEXT NOT NULL,
  UNIQUE(userid, title)
);

CREATE TABLE IF NOT EXISTS job (
  jobid                     INTEGER PRIMARY KEY AUTOINCREMENT,
  userid                    INTEGER NOT NULL,
  folderid                  INTEGER,
  title                     TEXT NOT NULL DEFAULT '',
  enabled                   INTEGER NOT NULL DEFAULT 1,
  url                       TEXT NOT NULL,
  method                    TEXT NOT NULL DEFAULT 'GET',
  headers_json              TEXT NOT NULL DEFAULT '{}',
  body                      TEXT,
  auth_enable               INTEGER NOT NULL DEFAULT 0,
  auth_user                 TEXT NOT NULL DEFAULT '',
  auth_pass                 TEXT NOT NULL DEFAULT '',
  request_timeout           INTEGER NOT NULL DEFAULT 30000,
  follow_redirects          INTEGER NOT NULL DEFAULT 1,
  schedule                  TEXT NOT NULL DEFAULT '0 * * * *',
  timezone                  TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  notify_failure            INTEGER NOT NULL DEFAULT 0,
  notify_success            INTEGER NOT NULL DEFAULT 0,
  notify_failure_count      INTEGER NOT NULL DEFAULT 3,
  notify_webhook            TEXT NOT NULL DEFAULT '',
  notify_email              TEXT NOT NULL DEFAULT '',
  fail_counter              INTEGER NOT NULL DEFAULT 0,
  last_status               INTEGER NOT NULL DEFAULT 0,
  last_fetch                INTEGER NOT NULL DEFAULT 0,
  last_duration             INTEGER NOT NULL DEFAULT 0,
  last_http_status          INTEGER NOT NULL DEFAULT 0,
  last_error                TEXT NOT NULL DEFAULT '',
  created                   INTEGER NOT NULL,
  updated                   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_user ON job(userid);
CREATE INDEX IF NOT EXISTS idx_job_enabled ON job(enabled);

CREATE TABLE IF NOT EXISTS joblog (
  logid                     INTEGER PRIMARY KEY AUTOINCREMENT,
  jobid                     INTEGER NOT NULL,
  date                      INTEGER NOT NULL,
  date_planned              INTEGER NOT NULL DEFAULT 0,
  jitter                    INTEGER NOT NULL DEFAULT 0,
  duration                  INTEGER NOT NULL DEFAULT 0,
  status                    INTEGER NOT NULL DEFAULT 0,
  http_status               INTEGER NOT NULL DEFAULT 0,
  status_text               TEXT NOT NULL DEFAULT '',
  created                   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_joblog_job ON joblog(jobid, date DESC);
