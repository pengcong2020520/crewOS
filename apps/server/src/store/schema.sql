PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA auto_vacuum = INCREMENTAL;

-- 1. 常驻业务群配置表（支持国内 feishu 与海外 lark 双域名及管家 Bot 热调预算）
CREATE TABLE IF NOT EXISTS channels (
  chat_id             TEXT PRIMARY KEY,
  feishu_domain       TEXT NOT NULL DEFAULT 'feishu',
  name                TEXT NOT NULL,
  default_pack_id     TEXT NOT NULL,
  default_budget_usd  REAL NOT NULL DEFAULT 2.00,
  step_budget_usd     REAL NOT NULL DEFAULT 0.40,
  channel_context     TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL
);

-- 2. 不可变战队包仓库（记录环境复现契约、反空壳质检与 Promptfoo 评测门禁状态）
CREATE TABLE IF NOT EXISTS crew_packs (
  pack_id             TEXT NOT NULL,
  version             TEXT NOT NULL,
  pack_hash           TEXT NOT NULL,
  storage_dir         TEXT NOT NULL,
  manifest_json       TEXT NOT NULL,
  env_contract_json   TEXT NOT NULL DEFAULT '{}',     -- 跨环境复现所需能力特征与工具契约
  anti_hollow_passed  INTEGER NOT NULL DEFAULT 0,
  eval_passed         INTEGER NOT NULL DEFAULT 0,
  eval_report_json    TEXT,
  status              TEXT NOT NULL DEFAULT 'draft',  -- draft | canary | active | archived
  published_at        TEXT,
  PRIMARY KEY (pack_id, version, pack_hash)
);

-- 3. 项目主表（以复合唯一键绑定常驻群内的独立飞书话题 Thread）
CREATE TABLE IF NOT EXISTS projects (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  demand_raw          TEXT NOT NULL,
  feishu_domain       TEXT NOT NULL DEFAULT 'feishu',
  feishu_chat_id      TEXT NOT NULL,
  feishu_root_id      TEXT NOT NULL,
  feishu_thread_id    TEXT,
  is_dedicated_chat   INTEGER NOT NULL DEFAULT 0,
  summary_card_id     TEXT,
  owner_union_id      TEXT NOT NULL,
  pack_id             TEXT NOT NULL,
  pack_version        TEXT NOT NULL,
  pack_hash           TEXT NOT NULL,
  current_node_id     TEXT NOT NULL,
  status              TEXT NOT NULL,
  active_card_token   TEXT,
  budget_limit_usd    REAL NOT NULL DEFAULT 2.00,
  step_limit_usd      REAL NOT NULL DEFAULT 0.40,
  spent_usd           REAL NOT NULL DEFAULT 0.00,
  budget_warned_80    INTEGER NOT NULL DEFAULT 0,
  error_message       TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (feishu_chat_id, feishu_root_id)
);

-- Stable, human-readable project numbers. Existing projects are backfilled once
-- on startup; full UUIDs remain the internal key and command compatibility path.
CREATE TABLE IF NOT EXISTS project_refs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects(id)
);

-- 4. 持久化步骤书签与 Span 计量表
CREATE TABLE IF NOT EXISTS step_checkpoints (
  project_id          TEXT NOT NULL REFERENCES projects(id),
  node_id             TEXT NOT NULL,
  status              TEXT NOT NULL,
  input_lineage_sha   TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  runtime_kind        TEXT NOT NULL,
  model_used          TEXT,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL NOT NULL DEFAULT 0.00,
  duration_ms         INTEGER NOT NULL DEFAULT 0,
  failover_count      INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, node_id)
);

-- 5. 外部副作用幂等登记表
CREATE TABLE IF NOT EXISTS idempotent_hooks (
  idempotency_key     TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  hook_name           TEXT NOT NULL,
  result_json         TEXT NOT NULL,
  executed_at         TEXT NOT NULL
);

-- 6. 单调递增增量事件表（驱动 Web 控制台 seq 游标 SSE）
CREATE TABLE IF NOT EXISTS project_events (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          TEXT,
  dedup_key           TEXT UNIQUE,
  kind                TEXT NOT NULL,
  actor_union_id      TEXT,
  actor_name          TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project_seq ON project_events(project_id, seq);

-- Authenticated message events bind an app-local open_id to the union_id used by projects.
CREATE TABLE IF NOT EXISTS feishu_user_identities (
  app_id TEXT NOT NULL,
  open_id TEXT NOT NULL,
  union_id TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (app_id, open_id)
);

-- A card is reserved before sending. An ambiguous send remains in `sending` and
-- is reconciled manually, preventing a duplicate approval card after a crash.
CREATE TABLE IF NOT EXISTS feishu_gate_cards (
  card_token TEXT PRIMARY KEY,
  message_id TEXT UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  chat_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('sending','open','used','failed')),
  issued_at TEXT NOT NULL,
  decided_at TEXT,
  close_state TEXT NOT NULL DEFAULT 'none' CHECK(close_state IN ('none','pending','applied','failed')),
  close_decision TEXT CHECK(close_decision IN ('approve','reject','stop')),
  close_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_gate_cards_project ON feishu_gate_cards(project_id, issued_at DESC);

CREATE TABLE IF NOT EXISTS feishu_role_images (
  app_id TEXT NOT NULL,
  feishu_domain TEXT NOT NULL,
  asset_sha256 TEXT NOT NULL,
  image_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_id, feishu_domain, asset_sha256)
);

-- 7. 产物修订快照与上游血缘表
CREATE TABLE IF NOT EXISTS artifact_revisions (
  project_id          TEXT NOT NULL REFERENCES projects(id),
  artifact_id         TEXT NOT NULL,
  version             INTEGER NOT NULL,
  rel_path            TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  snapshot_path       TEXT NOT NULL,
  upstream_hashes     TEXT NOT NULL,
  created_by_agent    TEXT NOT NULL,
  trigger_reason      TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, artifact_id, version)
);

-- 8. 唯一飞书云文档乐观锁与画板图表幂等映射表
CREATE TABLE IF NOT EXISTS feishu_doc_bindings (
  project_id          TEXT NOT NULL,
  artifact_id         TEXT NOT NULL,
  feishu_doc_id       TEXT NOT NULL UNIQUE,
  last_synced_ver     INTEGER NOT NULL DEFAULT 0,
  last_doc_rev_id     INTEGER NOT NULL DEFAULT 0,
  section_map_json    TEXT NOT NULL DEFAULT '[]',
  diagram_hashes_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (project_id, artifact_id)
);

-- Durable intent for Docx delivery. Created with the local publication commit;
-- acknowledged only after the remote adapter has verified the target revision.
CREATE TABLE IF NOT EXISTS doc_delivery_outbox (
  publication_id      TEXT NOT NULL,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  node_id             TEXT NOT NULL,
  artifact_id         TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  markdown            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered')),
  attempts            INTEGER NOT NULL DEFAULT 0,
  last_error_code     TEXT,
  created_at          TEXT NOT NULL,
  delivered_at        TEXT,
  PRIMARY KEY (publication_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_doc_delivery_pending ON doc_delivery_outbox(project_id,status,created_at);

-- Serializes a project's model execution, local publication, and Docx outbox
-- replay across briefly overlapping service processes. A crashed owner expires.
CREATE TABLE IF NOT EXISTS project_execution_leases (
  project_id          TEXT PRIMARY KEY REFERENCES projects(id),
  owner_token         TEXT NOT NULL,
  expires_at_ms       INTEGER NOT NULL
);

-- 9. 多模态 SHA256 解析缓存与外部事实溯源账本
CREATE TABLE IF NOT EXISTS media_parse_cache (
  cache_key           TEXT PRIMARY KEY,
  file_sha256         TEXT NOT NULL,
  parser_id           TEXT NOT NULL,
  parser_version      TEXT NOT NULL,
  contract_version    TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  parsed_json         TEXT NOT NULL,
  parsed_markdown     TEXT NOT NULL,
  last_hit_at         TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_parse_cache_file ON media_parse_cache(file_sha256);

CREATE TABLE IF NOT EXISTS source_ledger (
  source_id           TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  kind                TEXT NOT NULL,
  locator             TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  snapshot_path       TEXT NOT NULL,
  fetched_at          TEXT NOT NULL,
  message_id          TEXT,
  resource_key        TEXT,
  resource_type       TEXT,
  resource_index      INTEGER,
  original_name       TEXT,
  declared_mime       TEXT,
  detected_mime       TEXT,
  cache_key           TEXT,
  status              TEXT NOT NULL DEFAULT 'ready',
  locator_json        TEXT NOT NULL DEFAULT '[]',
  error_code          TEXT,
  updated_at          TEXT
);

-- 10. 飞书关口打回与线上故障沉淀考题候选池
CREATE TABLE IF NOT EXISTS eval_candidates (
  id                  TEXT PRIMARY KEY,
  pack_id             TEXT NOT NULL,
  project_id          TEXT NOT NULL,
  failed_node_id      TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  demand_snapshot     TEXT NOT NULL,
  bad_output_excerpt  TEXT NOT NULL,
  human_reject_reason TEXT NOT NULL,
  exported_to_yaml    INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL
);

-- 11. 线上异常自动 Notify 指纹聚合与诊断自愈台账表
CREATE TABLE IF NOT EXISTS incident_alerts (
  fingerprint         TEXT PRIMARY KEY,               -- sha256(severity + module + packId + nodeId + errCode)
  severity            TEXT NOT NULL,                  -- P0 | P1 | P2
  pack_id             TEXT,
  sample_project_id   TEXT,
  failed_node_id      TEXT,
  occurrence_count    INTEGER NOT NULL DEFAULT 1,
  window_start_at     TEXT NOT NULL,                  -- 10 分钟防刷屏滑动窗口起点
  notify_card_id      TEXT,                           -- 运维群/管家 Bot 原位更新的告警卡 ID
  bundle_path         TEXT NOT NULL,                  -- 自动抓取的黑匣子诊断快照路径
  proposed_patch_json TEXT,                           -- 诊断 Agent 拟定的角色本体热修补丁 Diff
  heal_status         TEXT NOT NULL DEFAULT 'open',   -- open | auto_healed | patch_ready | hotfix_applied
  updated_at          TEXT NOT NULL
);

-- 12. 角色本体双栖交互微调审计与回滚快照表（记录线上管家 Bot 与本地 Agent 每次改包）
CREATE TABLE IF NOT EXISTS ontology_tuning_commits (
  commit_id           TEXT PRIMARY KEY,
  pack_id             TEXT NOT NULL,
  source_channel      TEXT NOT NULL,                  -- 'admin_bot_online' | 'local_coding_agent' | 'incident_hotfix'
  operator_id         TEXT NOT NULL,
  touched_files_json  TEXT NOT NULL,                  -- 严格校验均位于 crews/<packId>/ 内，0 内核文件
  prev_pack_hash      TEXT NOT NULL,
  next_pack_hash      TEXT NOT NULL,
  smoke_eval_passed   INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL
);

-- 管家独立会话：业务项目不共享此状态机，也不复用业务 Bot 应用凭据。
CREATE TABLE IF NOT EXISTS crewforge_sessions (
  id                 TEXT PRIMARY KEY,
  display_no         INTEGER NOT NULL UNIQUE,
  actor_union_id     TEXT NOT NULL,
  chat_id            TEXT NOT NULL,
  origin_root_id     TEXT,
  pack_id            TEXT NOT NULL,
  goal               TEXT NOT NULL,
  stage              TEXT NOT NULL,
  proposal_json      TEXT,
  pack_hash          TEXT,
  eval_json          TEXT,
  release_json       TEXT,
  approval_token_sha TEXT,
  approval_card_id   TEXT,
  approval_channel   TEXT,
  approval_expires_at TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crewforge_owner ON crewforge_sessions(actor_union_id,chat_id,updated_at);

-- Web 工坊的付费评测只运行一次；进程重启后未完成请求保持中断，不自动重发。
CREATE TABLE IF NOT EXISTS forge_eval_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES crewforge_sessions(id),
  actor_union_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  pricing_base_url TEXT NOT NULL,
  case_count INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  max_cost_usd REAL NOT NULL,
  estimated_max_cost_usd REAL NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','canceling','succeeded','failed','canceled','interrupted')),
  report_name TEXT,
  error_code TEXT,
  usage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_forge_eval_active ON forge_eval_jobs(session_id)
  WHERE status IN ('queued','running','canceling');

CREATE TABLE IF NOT EXISTS forge_web_requests (
  request_id TEXT PRIMARY KEY,
  actor_union_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  session_id TEXT,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','complete')),
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_action_receipts (
  idempotency_key    TEXT PRIMARY KEY,
  actor_union_id     TEXT NOT NULL,
  chat_id            TEXT NOT NULL,
  action_kind        TEXT NOT NULL,
  result_json        TEXT NOT NULL,
  created_at         TEXT NOT NULL
);

-- A durable write-ahead intent closes the filesystem/SQLite crash window.
-- A session may have only one unresolved pack mutation at a time.
CREATE TABLE IF NOT EXISTS forge_mutation_intents (
  idempotency_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES crewforge_sessions(id),
  actor_union_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('init','asset')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incident_hotfix_approvals (
  fingerprint        TEXT NOT NULL,
  window_start_at    TEXT NOT NULL,
  actor_union_id     TEXT NOT NULL,
  chat_id            TEXT NOT NULL,
  card_id            TEXT NOT NULL,
  token_sha256       TEXT NOT NULL,
  state              TEXT NOT NULL,
  approved_at        TEXT,
  PRIMARY KEY(fingerprint,window_start_at)
);

-- 13. 隔离预览租约：随机 URL 标识和固定容器名，过期即拒绝网关请求
CREATE TABLE IF NOT EXISTS preview_leases (
  lease_id            TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  artifact_sha256     TEXT NOT NULL,
  container_name      TEXT NOT NULL UNIQUE,
  state               TEXT NOT NULL CHECK(state IN ('booting','healthy','failed','released')),
  issued_at           TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  released_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_preview_lease_project ON preview_leases(project_id, state, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_preview_one_active_per_project ON preview_leases(project_id)
  WHERE state IN ('booting','healthy');

-- External generation survives a service restart independently of publication.
CREATE TABLE IF NOT EXISTS runtime_attempts (
  attempt_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  node_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  runtime_kind TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  request_key TEXT NOT NULL,
  intent_epoch INTEGER NOT NULL,
  owner_instance_id TEXT NOT NULL,
  owner_pid INTEGER,
  state TEXT NOT NULL CHECK(state IN ('not_started','running','settled','unknown')),
  dispatched_at TEXT,
  result_json TEXT,
  result_sha256 TEXT,
  usage_proof_json TEXT,
  error_code TEXT,
  cost_usd REAL NOT NULL DEFAULT 0 CHECK(cost_usd>=0),
  charged_usd REAL NOT NULL DEFAULT 0 CHECK(charged_usd>=0),
  cost_known INTEGER NOT NULL DEFAULT 0 CHECK(cost_known IN (0,1)),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens>=0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens>=0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_tokens>=0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id,node_id,runtime_kind,request_key)
);
CREATE INDEX IF NOT EXISTS idx_runtime_attempt_unsettled ON runtime_attempts(project_id,node_id,state);

-- An operator-reviewed supplier bill closes one ACP fee gap without changing
-- the original unknown attempt or manufacturing a broker usage proof.
CREATE TABLE IF NOT EXISTS runtime_attempt_reconciliations (
  attempt_id TEXT PRIMARY KEY REFERENCES runtime_attempts(attempt_id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  provider_request_id TEXT NOT NULL UNIQUE,
  anchor_request_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  attempt_sha256 TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL,
  receipt_path TEXT NOT NULL,
  anchor_json_sha256 TEXT NOT NULL,
  anchor_json_path TEXT NOT NULL,
  final_json_sha256 TEXT NOT NULL,
  final_json_path TEXT NOT NULL,
  observation_sha256 TEXT NOT NULL,
  observation_path TEXT NOT NULL,
  prior_cost_usd REAL NOT NULL CHECK(prior_cost_usd>=0),
  prior_charged_usd REAL NOT NULL CHECK(prior_charged_usd>=0),
  supplemental_cost_usd REAL NOT NULL CHECK(supplemental_cost_usd>=0),
  input_tokens INTEGER NOT NULL CHECK(input_tokens>=0),
  output_tokens INTEGER NOT NULL CHECK(output_tokens>=0),
  cache_read_tokens INTEGER NOT NULL CHECK(cache_read_tokens>=0),
  provider_input_tokens INTEGER NOT NULL CHECK(provider_input_tokens>=0),
  cache_write_tokens INTEGER NOT NULL CHECK(cache_write_tokens>=0),
  attested_session_count INTEGER NOT NULL CHECK(attested_session_count>=2),
  attested_by TEXT NOT NULL,
  operator_uid INTEGER NOT NULL,
  plan_sha256 TEXT NOT NULL,
  reconciled_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_sessions (
  project_id TEXT NOT NULL REFERENCES projects(id), role_id TEXT NOT NULL, runtime_kind TEXT NOT NULL,
  session_key TEXT NOT NULL, session_id TEXT, agent_id TEXT, request_key TEXT, active_run_id TEXT,
  state TEXT NOT NULL DEFAULT 'idle', baseline_cost_usd REAL NOT NULL DEFAULT 0,
  baseline_input_tokens INTEGER NOT NULL DEFAULT 0, baseline_output_tokens INTEGER NOT NULL DEFAULT 0,
  baseline_cache_read_tokens INTEGER NOT NULL DEFAULT 0, last_cost_usd REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, PRIMARY KEY(project_id,role_id,runtime_kind)
);
