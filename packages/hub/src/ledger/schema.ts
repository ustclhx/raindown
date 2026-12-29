import { CHAT_DDL } from './chat.ts'

/**
 * 账本表结构（design D2）。
 *
 * - `events`：只追加。用触发器禁止 UPDATE / DELETE，保证已写入的事件不可修改。
 * - 投影表：`tasks`、`replies`、`inbox_items`、`channel_messages`，
 *   以及交付任务的 `task_claims`、`task_submissions`（add-delivery-tasks D4、D5），全部由 `apply(event)` 维护，
 *   可随时清空后按 seq 重放得到（`rebuild()`）。
 * - `chat_texts`：对话的正文，不是投影，重建时不清（见 `chat.ts`）。
 */

export const PROJECTION_TABLES = [
  'tasks',
  'replies',
  'inbox_items',
  'channel_messages',
  'task_claims',
  'task_submissions',
  'claim_reports',
  'monitor_states',
  'suggestions',
  'daily_reports',
  'outcomes',
  'flow_runs',
  'chat_turns',
] as const
export type ProjectionTable = (typeof PROJECTION_TABLES)[number]

/** 每张投影表的主键（快照排序用）。 */
export const PROJECTION_KEYS: Readonly<Record<ProjectionTable, string>> = {
  tasks: 'id',
  replies: 'id',
  inbox_items: 'id',
  channel_messages: 'channel, ref, item_id',
  task_claims: 'claim_id',
  task_submissions: 'submission_id',
  claim_reports: 'claim_id, key',
  monitor_states: 'role, rule, cond, subject_key',
  suggestions: 'id',
  daily_reports: 'date',
  outcomes: 'record',
  flow_runs: 'run_id',
  chat_turns: 'turn_id',
}

/**
 * 领取与结果单两张投影表（add-delivery-tasks D4、D5）。add-observations-and-triage D15 给两处 `CHECK` 加了
 * 审查的结束原因：领取结束原因加 `auto_closed`、`superseded`，结果单状态加 `auto_closed`。add-bot-connect D11 又给领取
 * 结束原因加了 `reclaimed`（同一个角色接手）。
 * `CREATE TABLE IF NOT EXISTS` 不会改旧表的约束，旧数据目录由 `openLedger` 在一个事务里删表、按这里重建、
 * 从账本重放（见 `CONSTRAINT_UPGRADE_TABLES`）。
 */
export const CLAIMS_AND_SUBMISSIONS_DDL = `
CREATE TABLE IF NOT EXISTS task_claims (
  claim_id        TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  claimant        TEXT NOT NULL,
  credential_json TEXT,
  assigned_by     TEXT CHECK (assigned_by IS NULL OR assigned_by = 'user'),
  due_at          TEXT,
  paused_at       TEXT,
  claimed_at      TEXT NOT NULL,
  claimed_seq     INTEGER NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('active', 'ended')),
  ended_at        TEXT,
  ended_seq       INTEGER,
  end_reason      TEXT CHECK (end_reason IS NULL OR end_reason IN
    ('done', 'failed', 'cancelled', 'expired', 'handed_off', 'trial_finished',
     'auto_closed', 'superseded', 'reclaimed')),
  CHECK ((credential_json IS NULL) = (assigned_by IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS task_claims_active ON task_claims (task_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS task_claims_task ON task_claims (task_id, claimed_seq);

-- 交付任务的结果单（add-delivery-tasks D5；由 task.submitted / checked / accepted / returned /
-- cancelled 派生）。同一次领取里一个提交键只对应一份结果单；提交键与摘要只供查重，不对外显示。
CREATE TABLE IF NOT EXISTS task_submissions (
  submission_id       TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL,
  claim_id            TEXT NOT NULL,
  submitted_by        TEXT NOT NULL,
  credential_json     TEXT NOT NULL,
  on_behalf_of        TEXT CHECK (on_behalf_of IS NULL OR on_behalf_of = 'user'),
  submit_key          TEXT NOT NULL,
  digest              TEXT NOT NULL,
  summary             TEXT NOT NULL,
  fields_json         TEXT NOT NULL,
  deliverable_version TEXT NOT NULL,
  submitted_at        TEXT NOT NULL,
  submitted_seq       INTEGER NOT NULL,
  checks_json         TEXT,
  state               TEXT NOT NULL
    CHECK (state IN ('pending', 'accepted', 'returned', 'void', 'trial_closed', 'auto_closed',
      'auto_accepted')),
  decided_by          TEXT,
  decided_at          TEXT,
  decided_seq         INTEGER,
  self_confirmed      INTEGER,
  decision_text       TEXT,
  UNIQUE (task_id, claim_id, submit_key)
);
CREATE INDEX IF NOT EXISTS task_submissions_task ON task_submissions (task_id, submitted_seq);

-- 提问、报卡住、报失败用过的重发号（add-bot-connect D14；由 task.blocked / task.failed 的 report 派生）。
-- 范围是同一次领取；交结果的键仍在 task_submissions，查键时两张表都看。
CREATE TABLE IF NOT EXISTS claim_reports (
  claim_id TEXT NOT NULL,
  key      TEXT NOT NULL,
  status   TEXT NOT NULL CHECK (status IN ('question', 'blocked', 'failed')),
  digest   TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  PRIMARY KEY (claim_id, key)
);
`

export const SUGGESTIONS_DDL = `
-- 建议（add-observations-and-triage D13）：由 suggestion.* 派生。
-- 后五列（add-knowledge-evolution D8）：能不能自动生效（没有判过的旧记录为空）、本人裁决时算不算样本与判断、
-- 退回与恢复结果的 JSON（事件载荷去掉编号，加时间 at）。都不是新的状态。
CREATE TABLE IF NOT EXISTS suggestions (
  id            TEXT PRIMARY KEY,
  workspace     TEXT NOT NULL,
  by_role       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'superseded')),
  payload_json  TEXT NOT NULL,
  digest        TEXT NOT NULL,
  created_seq   INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  decided_seq   INTEGER,
  decided_at    TEXT,
  decided_by    TEXT,
  fingerprint   TEXT,
  effect_json   TEXT,
  superseded_by TEXT,
  reason        TEXT,
  lane          TEXT CHECK (lane IS NULL OR lane IN ('auto', 'owner')),
  counted       INTEGER,
  verdict       TEXT CHECK (verdict IS NULL OR verdict IN ('right', 'wrong', 'not_needed')),
  reverted      TEXT,
  restored      TEXT
);
CREATE INDEX IF NOT EXISTS suggestions_pending ON suggestions (workspace, by_role, state, created_seq);
`

/** 和 `suggestions` 的新列一起加的索引：旧库里在升级重放的同一个事务里建，失败时一起回滚；不需要升级的库打开时建。 */
export const KB_MISSED_INDEX_DDL = `
-- 搜不到（add-knowledge-evolution D2）：同一读者同一查询一天只记一次，由索引保证。
CREATE UNIQUE INDEX IF NOT EXISTS events_kb_missed ON events
  (json_extract(payload_json, '$.reader'), json_extract(payload_json, '$.query'),
   json_extract(payload_json, '$.day'))
  WHERE type = 'kb.missed';
`

/** 按运行找任务（add-task-sharing-rules D1）：列是后补的，旧库补完列、重建完表再建。 */
export const FLOW_RUN_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS tasks_flow_run ON tasks (flow_run) WHERE flow_run IS NOT NULL;
`

/** 工作流五种事件的条件：和索引写成一样，查询才用得上它。 */
export const FLOW_EVENTS_WHERE = "type >= 'flow.' AND type < 'flow/'"

export const FLOW_RUNS_DDL = `
-- 工作流的运行（add-flows 3.2）：由 flow.* 事件派生；legacy 是升级前开始的，引擎不认。走到哪了、停没停从任务的事件现算，不存在这里；
-- pauses 是记过、还没清掉的停因，结束时清空。
CREATE TABLE IF NOT EXISTS flow_runs (
  run_id      TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL,
  flow_id     TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('running', 'done', 'stopped')),
  started_seq INTEGER NOT NULL,
  seats       INTEGER NOT NULL,
  legacy      INTEGER NOT NULL,
  pauses      TEXT NOT NULL,
  ended_seq   INTEGER
);
CREATE INDEX IF NOT EXISTS flow_runs_workspace ON flow_runs (workspace, started_seq);
CREATE INDEX IF NOT EXISTS events_flow_run ON events (json_extract(payload_json, '$.run_id'), seq)
  WHERE ${FLOW_EVENTS_WHERE};
`

/**
 * 约束或列改过的投影表：打开账本时，表定义里找不到 `marker`（新定义里才有的写法）、或者还有 `gone`
 * （新定义里去掉的列），就按新定义重建并重放（迁移计划）。
 */
export const CONSTRAINT_UPGRADE_TABLES: ReadonlyArray<
  { table: ProjectionTable; marker: string } | { table: ProjectionTable; gone: string }
> = [
  { table: 'task_claims', marker: "'reclaimed'" },
  { table: 'task_submissions', marker: "'auto_accepted'" },
  { table: 'suggestions', marker: 'lane ' },
  { table: 'tasks', gone: 'activity_json' },
  { table: 'replies', gone: "'approve'" },
  { table: 'flow_runs', marker: 'legacy ' },
]

/** 不再使用的投影表与索引（remove-managed-dispatch）：旧库里还有时，在升级重放的同一个事务里删掉。 */
export const RETIRED_TABLES = [
  'task_prs',
  'nodes',
  'leases',
  'pr_subscriptions',
  'pr_cursors',
  'task_inputs',
] as const
export const RETIRED_INDEXES = [
  'events_attempt_ended',
  'events_worker_report',
  'events_worker_report_consumed',
  'events_worker_report_conflict',
  'events_pr_cursor',
  'events_pr_dispatched',
] as const

export const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           TEXT NOT NULL,
  type         TEXT NOT NULL,
  workspace    TEXT,
  task_id      TEXT,
  actor        TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_task ON events (task_id, seq);
CREATE INDEX IF NOT EXISTS events_task_type ON events (task_id, type, seq);
CREATE INDEX IF NOT EXISTS events_workspace ON events (workspace, seq);
CREATE INDEX IF NOT EXISTS events_observation_task ON events(json_extract(payload_json, '$.task'), seq)
  WHERE type IN ('observation.crossed', 'observation.recovered');
CREATE INDEX IF NOT EXISTS events_type_ts ON events (type, ts);
CREATE INDEX IF NOT EXISTS events_task_reply ON events
  (task_id, json_extract(payload_json, '$.reply_id'), seq)
  WHERE type = 'task.replied';
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TABLE IF NOT EXISTS tasks (
  id               TEXT PRIMARY KEY,
  workspace        TEXT NOT NULL,
  status           TEXT NOT NULL,
  kind             TEXT NOT NULL,
  contract_json    TEXT NOT NULL,
  deliverable_json TEXT,
  idempotency_key  TEXT UNIQUE,
  parent           TEXT,
  created_seq      INTEGER NOT NULL,
  last_seq         INTEGER NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT,
  blocked_json     TEXT,
  created_by       TEXT NOT NULL,
  assignee         TEXT,
  trial_run        TEXT,
  trial_part       TEXT,
  mandate_json     TEXT,
  pickup_overdue_seq INTEGER,
  await_pickup_seq INTEGER,
  readonly         INTEGER NOT NULL DEFAULT 0,
  automation_group TEXT,
  external         TEXT,
  evidence         TEXT,
  basis_kind       TEXT,
  flow_run         TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, created_seq);
CREATE INDEX IF NOT EXISTS tasks_workspace ON tasks (workspace, created_seq);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks (parent, created_seq);

CREATE TABLE IF NOT EXISTS replies (
  id           TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind = 'text'),
  text         TEXT NOT NULL,
  by           TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  created_seq  INTEGER NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending', 'delivered')),
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS replies_task ON replies (task_id, state, created_seq);

-- 收件箱条目（add-m1-inbox D1）。id 由来源确定性生成（blk.<seq>、pick.<seq>），
-- 同一来源只有一个条目；short_id 来源于 created_seq（base36），不单独存储。
-- deferred_until（3.3 静默顺延）、pushed_at 与 channel_refs_json（4.1 渠道消息引用）先预留，
-- 由后续的 inbox.item_updated / inbox.pushed 维护，同样只由事件派生。
CREATE TABLE IF NOT EXISTS inbox_items (
  id                TEXT PRIMARY KEY,
  level             TEXT NOT NULL CHECK (level IN ('interrupt', 'decide', 'digest')),
  source            TEXT NOT NULL,
  source_ref        TEXT NOT NULL,
  source_seq        INTEGER,
  reason            TEXT,
  workspace         TEXT,
  task_id           TEXT,
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  actions_json      TEXT NOT NULL,
  options_json      TEXT,
  state             TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  created_seq       INTEGER NOT NULL UNIQUE,
  created_at        TEXT NOT NULL,
  created_by        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  last_seq          INTEGER NOT NULL,
  deferred_until    TEXT,
  pushed_at         TEXT,
  channel_refs_json TEXT NOT NULL DEFAULT '[]',
  close_reason      TEXT,
  close_note        TEXT,
  closed_at         TEXT,
  closed_by         TEXT,
  closed_seq        INTEGER,
  cause_seq         INTEGER,
  cause_actor       TEXT,
  closed_via        TEXT,
  provenance_json   TEXT
);
CREATE INDEX IF NOT EXISTS inbox_open ON inbox_items (state, level, created_seq);
CREATE INDEX IF NOT EXISTS inbox_task ON inbox_items (task_id, state);
CREATE INDEX IF NOT EXISTS inbox_source ON inbox_items (source, state);

-- 渠道消息与条目的对应（add-m1-inbox D4 的 channel_messages；由 inbox.pushed 派生）：
-- 渠道把用户对某条消息的回复映射回条目，条目关闭后据此找到要改为"已处理"的消息。
-- 发送失败（op=failed、没有 ref）的条目记一行 ref = ''，failed_* 有值，视为已处理、不再推送；
-- "已处理"同步失败时在原消息行上记 failed_*，synced_at 取放弃的时间。
CREATE TABLE IF NOT EXISTS channel_messages (
  channel       TEXT NOT NULL,
  ref           TEXT NOT NULL,
  item_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  sent_at       TEXT NOT NULL,
  sent_seq      INTEGER NOT NULL,
  synced_at     TEXT,
  failed_at     TEXT,
  failed_reason TEXT,
  PRIMARY KEY (channel, ref, item_id)
);
CREATE INDEX IF NOT EXISTS channel_messages_item ON channel_messages (item_id);
CREATE INDEX IF NOT EXISTS channel_messages_sync ON channel_messages (channel, synced_at);

-- 交付任务的领取（add-delivery-tasks D4；add-role-claims D9–D12）：由 task.claimed、task.reclaimed 与
-- task.handed_off（转给角色、本人接管）派生；签收、失败、取消、到期、换手、被接手、试单结束时结束。
-- 同一任务同时只有一条有效领取，由唯一部分索引保证。凭据只在使用者转给角色时为空。
${CLAIMS_AND_SUBMISSIONS_DDL}
-- 看板完成列（D11）：按结束时间倒序取最近结束的任务。
CREATE INDEX IF NOT EXISTS tasks_finished ON tasks (workspace, finished_at);

-- 审查任务按原任务查（add-observations-and-triage D15：原任务的新结果单要同批取代它没结束的旧审查）。
CREATE INDEX IF NOT EXISTS events_review_of ON events
  (json_extract(payload_json, '$.review_of.task'), seq)
  WHERE type = 'task.created';

-- 规范复核按原任务查（add-playbook-pages P7）：每次看一张等验收的任务都要问它的复核完了没有。
CREATE INDEX IF NOT EXISTS events_norm_review_of ON events
  (json_extract(payload_json, '$.basis.task'), seq)
  WHERE type = 'task.created';

-- 监测状态（add-observations-and-triage D10）：状态键（主人，规则，条件摘要，对象摘要）→ 正常或越线。
-- 只由 observation.crossed / recovered 派生；n 是最近一次越线用的条数（恢复要用同一个 n）。
CREATE TABLE IF NOT EXISTS monitor_states (
  role          TEXT NOT NULL,
  rule          TEXT NOT NULL,
  cond          TEXT NOT NULL,
  subject_key   TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('normal', 'crossed')),
  n             INTEGER NOT NULL,
  flip_seq      INTEGER NOT NULL,
  crossed_seq   INTEGER,
  task_id       TEXT,
  bound_json    TEXT NOT NULL,
  observed_at   TEXT NOT NULL,
  PRIMARY KEY (role, rule, cond, subject_key)
);

${SUGGESTIONS_DDL}
-- 日报（add-observations-and-triage D16）：由 report.daily 派生，同一日期只有一份。
CREATE TABLE IF NOT EXISTS daily_reports (
  date         TEXT PRIMARY KEY,
  planned_at   TEXT NOT NULL,
  attention    INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);

-- 决策成效（add-decision-outcomes D7）。计数不另建表：判定时按编号从 events 取，下面两个部分唯一索引
-- 保证同一份度量同一天只有一条计数、只有一条判定，同一批里重复的也挡得住（写入收口不靠先查再写）。
CREATE UNIQUE INDEX IF NOT EXISTS events_outcome_tallied ON events
  (json_extract(payload_json, '$.record'), json_extract(payload_json, '$.date'))
  WHERE type = 'outcome.tallied';
CREATE UNIQUE INDEX IF NOT EXISTS events_outcome_judged ON events
  (json_extract(payload_json, '$.record'))
  WHERE type = 'outcome.judged';

-- 成效投影：由 outcome.fixed / outcome.judged 派生，可由事件重建。同一决策同时只有一份在测（部分唯一索引）。
CREATE TABLE IF NOT EXISTS outcomes (
  record       TEXT PRIMARY KEY,
  workspace    TEXT NOT NULL,
  decision     TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending', 'judged')),
  judge_on     TEXT NOT NULL,
  digest       TEXT NOT NULL,
  fixed_seq    INTEGER NOT NULL,
  judged_seq   INTEGER,
  fixed_json   TEXT NOT NULL,
  verdict      TEXT,
  cut          TEXT,
  judged_json  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS outcomes_pending ON outcomes (workspace, decision)
  WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS outcomes_state ON outcomes (workspace, state, judge_on);
CREATE INDEX IF NOT EXISTS outcomes_decision ON outcomes (workspace, decision);
${FLOW_RUNS_DDL}
${CHAT_DDL}`

/**
 * 旧版本账本缺少的列（`CREATE TABLE IF NOT EXISTS` 不会补列）。打开账本时逐一补上；
 * 这些列都由事件派生，补列后旧事件中本来就没有对应信息，取 NULL 与重建结果一致。整张重建的表
 * （`CONSTRAINT_UPGRADE_TABLES`）不用在这里补。
 */
export const LEDGER_COLUMN_MIGRATIONS: ReadonlyArray<{
  table: ProjectionTable
  column: string
  ddl: string
}> = [
  // 收件箱提问的选项。
  {
    table: 'inbox_items',
    column: 'options_json',
    ddl: 'ALTER TABLE inbox_items ADD COLUMN options_json TEXT',
  },
  // add-observations-and-triage D12：条目的来源标记。
  {
    table: 'inbox_items',
    column: 'provenance_json',
    ddl: 'ALTER TABLE inbox_items ADD COLUMN provenance_json TEXT',
  },
  // add-task-sharing-rules D1：任务的来源种类、工作流运行。旧任务都没有来源，补出来的空值就是重放的结果。
  {
    table: 'tasks',
    column: 'basis_kind',
    ddl: 'ALTER TABLE tasks ADD COLUMN basis_kind TEXT',
  },
  {
    table: 'tasks',
    column: 'flow_run',
    ddl: 'ALTER TABLE tasks ADD COLUMN flow_run TEXT',
  },
]
