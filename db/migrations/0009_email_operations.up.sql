-- Envio application-only continua desabilitado por padrão; autorização por conta
-- e aprovação humana persistente são necessárias para cada operação.
ALTER TABLE ada.integration_account DROP CONSTRAINT IF EXISTS integration_account_sending_enabled_check;
ALTER TABLE ada.integration_account ADD CONSTRAINT integration_account_sending_enabled_check CHECK (
  NOT sending_enabled OR (kind='email_graph' AND COALESCE(config->>'graph_auth','')='app_only' AND COALESCE(config->>'graph_sync','')='true' AND secret_enc IS NOT NULL AND deleted_at IS NULL)
);
CREATE TABLE ada.email_action (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ada.integration_account(id),
  owner_user_id integer NOT NULL,
  unit_id integer NOT NULL,
  conversation_id uuid NOT NULL,
  request_id uuid NOT NULL,
  payload_enc text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','submitting','accepted','failed','uncertain','cancelled')),
  expires_at timestamptz NOT NULL,
  http_status integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id,unit_id,request_id)
);
CREATE TABLE ada.email_watch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ada.integration_account(id),
  owner_user_id integer NOT NULL,
  unit_id integer NOT NULL,
  conversation_id uuid NOT NULL,
  request_id uuid NOT NULL,
  rule_enc text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','active','paused')),
  start_at timestamptz,
  checked_until timestamptz,
  window_end timestamptz,
  cursor_enc text,
  last_attempt_at timestamptz,
  last_error text,
  revision integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_user_id,unit_id,request_id)
);
CREATE INDEX email_watch_due_idx ON ada.email_watch(state,last_attempt_at);
