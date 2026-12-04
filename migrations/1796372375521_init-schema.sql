-- Up Migration

-- 알림 기록: 전달 ID(X-GitHub-Delivery)로 웹훅 중복을 막는 첫 번째 겹 (spec 1절 5-2)
CREATE TABLE webhook_deliveries (
  delivery_id text PRIMARY KEY,
  event       text NOT NULL,
  action      text NULL,
  repo        text NULL,
  pr_number   integer NULL,
  head_sha    text NULL,
  sender      text NULL,
  pr_author   text NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webhook_deliveries_outcome_check
    CHECK (outcome IN ('accepted', 'ignored_event', 'blocked_filter'))
);

-- 분석 작업: 상태의 기준 데이터 (spec 2절)
CREATE TABLE pipeline_runs (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo              text NOT NULL,
  pr_number         integer NOT NULL,
  head_sha          text NOT NULL,
  status            text NOT NULL,
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  reanalysis_count  integer NOT NULL DEFAULT 0,
  approved_by       text NULL,
  approved_at       timestamptz NULL,
  CONSTRAINT pipeline_runs_status_check CHECK (status IN (
    'queued', 'classifying', 'analyzing', 'testing', 'awaiting_approval',
    'approved', 'rejected', 'failed', 'superseded'
  )),
  CONSTRAINT pipeline_runs_reanalysis_count_check CHECK (reanalysis_count >= 0)
);

-- 같은 코드는 1회만 분석하는 두 번째 겹. 밀려난 줄은 제외해서 되돌아온 SHA는 다시 만들 수 있다 (spec 1절 5-4)
CREATE UNIQUE INDEX pipeline_runs_repo_pr_sha_active_key
  ON pipeline_runs (repo, pr_number, head_sha)
  WHERE status <> 'superseded';

-- 같은 PR의 끝나지 않은 작업 찾기 (밀려남 처리)
CREATE INDEX pipeline_runs_repo_pr_idx ON pipeline_runs (repo, pr_number);

-- 재조정 작업: 상태별로 오래된 작업 찾기
CREATE INDEX pipeline_runs_status_changed_idx ON pipeline_runs (status, status_changed_at);

-- 시도 기록: LLM·테스트·외부 호출 1회당 1줄 (비용·지연 측정의 원천)
CREATE TABLE run_attempts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id        bigint NOT NULL REFERENCES pipeline_runs (id),
  kind          text NOT NULL,
  model         text NULL,
  started_at    timestamptz NOT NULL,
  finished_at   timestamptz NULL,
  duration_ms   integer NULL,
  input_tokens  integer NULL,
  output_tokens integer NULL,
  cost_usd      numeric(10, 6) NULL,
  result        text NOT NULL,
  error_kind    text NULL,
  detail        jsonb NULL,
  CONSTRAINT run_attempts_kind_check CHECK (kind IN (
    'rule_classify', 'light_classify', 'deep_analyze', 'test_run',
    'test_rerun', 'root_cause', 'slack', 'commit_status'
  ))
);

CREATE INDEX run_attempts_run_id_idx ON run_attempts (run_id);

-- Down Migration

-- 외래키를 가진 쪽부터 지운다
DROP TABLE run_attempts;
DROP TABLE pipeline_runs;
DROP TABLE webhook_deliveries;
