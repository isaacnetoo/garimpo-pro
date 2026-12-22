CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS affiliate_accounts (
  id BIGSERIAL PRIMARY KEY,
  owner_label VARCHAR(120) NOT NULL,
  platform VARCHAR(30) NOT NULL,
  account_label VARCHAR(160),
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  credential_ref VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(owner_label, platform)
);

CREATE TABLE IF NOT EXISTS offers (
  id BIGSERIAL PRIMARY KEY,
  platform VARCHAR(30) NOT NULL,
  external_id VARCHAR(150) NOT NULL,
  title TEXT NOT NULL,
  category VARCHAR(50) NOT NULL,
  product_url TEXT NOT NULL,
  affiliate_url TEXT,
  image_url TEXT,
  current_price NUMERIC(12,2) NOT NULL CHECK (current_price >= 0),
  previous_price NUMERIC(12,2),
  rating NUMERIC(3,2),
  review_count INTEGER,
  score INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  rejection_reason TEXT,
  evaluation JSONB,
  source_type VARCHAR(30) NOT NULL DEFAULT 'platform',
  source_ref TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(platform, external_id)
);
CREATE INDEX IF NOT EXISTS idx_offers_status_score ON offers(status, score DESC);
CREATE INDEX IF NOT EXISTS idx_offers_category_seen ON offers(category, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS price_history (
  id BIGSERIAL PRIMARY KEY,
  offer_id BIGINT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  price NUMERIC(12,2) NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_price_history_offer_time ON price_history(offer_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS scan_logs (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  status VARCHAR(30) NOT NULL,
  products_found INTEGER NOT NULL DEFAULT 0,
  products_qualified INTEGER NOT NULL DEFAULT 0,
  products_rejected INTEGER NOT NULL DEFAULT 0,
  details JSONB
);

CREATE TABLE IF NOT EXISTS sources (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  source_type VARCHAR(30) NOT NULL CHECK (source_type IN ('telegram','rss','website','whatsapp','channel')),
  source_url TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  authorization_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  last_checked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS publication_groups (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  platform VARCHAR(30) NOT NULL DEFAULT 'whatsapp',
  external_group_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  verification_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(platform, external_group_id)
);

CREATE TABLE IF NOT EXISTS publications (
  id BIGSERIAL PRIMARY KEY,
  offer_id BIGINT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  group_id BIGINT NOT NULL REFERENCES publication_groups(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'queued',
  provider_message_id TEXT,
  error TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(offer_id, group_id)
);

CREATE TABLE IF NOT EXISTS affiliate_events (
  id BIGSERIAL PRIMARY KEY,
  affiliate_account_id BIGINT REFERENCES affiliate_accounts(id) ON DELETE SET NULL,
  platform VARCHAR(30) NOT NULL,
  external_order_id TEXT,
  offer_id BIGINT REFERENCES offers(id) ON DELETE SET NULL,
  gross_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  orders_count INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(30) NOT NULL DEFAULT 'pending',
  occurred_at TIMESTAMPTZ,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw_data JSONB,
  UNIQUE(platform, external_order_id, affiliate_account_id)
);

INSERT INTO app_settings(key,value) VALUES
('category_weights','{"perfumaria":50,"tenis":25,"camisetas":15,"geral":10}'::jsonb),
('qualification','{"minRating":4.5,"minReviews":20,"minScore":75}'::jsonb),
('publishing','{"autoPublish":true,"sameOffersToAllGroups":true}'::jsonb),
('profit_split','{"owner1":50,"owner2":50}'::jsonb)
ON CONFLICT(key) DO NOTHING;

-- Upgrade-safe additions for databases created by the earlier prototype.
ALTER TABLE offers ADD COLUMN IF NOT EXISTS affiliate_url TEXT;
ALTER TABLE offers ADD COLUMN IF NOT EXISTS previous_price NUMERIC(12,2);
ALTER TABLE offers ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) NOT NULL DEFAULT 'platform';
ALTER TABLE offers ADD COLUMN IF NOT EXISTS source_ref TEXT;

-- Índice para consultar a série histórica de um produto por data.
CREATE INDEX IF NOT EXISTS idx_offers_platform_external ON offers(platform, external_id);

INSERT INTO app_settings(key,value) VALUES
('whatsapp_publishing','{"enabled":false}'::jsonb)
ON CONFLICT(key) DO NOTHING;


-- Mercado Livre OAuth state, tokens and webhook inbox.
CREATE TABLE IF NOT EXISTS meli_oauth_states (
  state TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meli_oauth_states_expiry ON meli_oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS meli_oauth_tokens (
  user_id TEXT PRIMARY KEY,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  token_type VARCHAR(30) NOT NULL DEFAULT 'Bearer',
  scope TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meli_notifications (
  request_id VARCHAR(200) PRIMARY KEY,
  application_id TEXT,
  user_id TEXT,
  topic VARCHAR(100) NOT NULL,
  resource TEXT NOT NULL,
  sent_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  process_status VARCHAR(30) NOT NULL DEFAULT 'received',
  payload JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meli_notifications_status_received
  ON meli_notifications(process_status, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_meli_notifications_topic_received
  ON meli_notifications(topic, received_at DESC);

-- Manual monthly affiliate totals (idempotent per platform + month).
ALTER TABLE affiliate_events ADD COLUMN IF NOT EXISTS orders_count INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_manual_month
  ON affiliate_events(platform, external_order_id)
  WHERE external_order_id LIKE 'manual:%';

-- Automatic affiliate sync (e.g. Shopee conversionReport): idempotent per
-- platform + external order/conversion id, never touching manual entries.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_external
  ON affiliate_events(platform, external_order_id)
  WHERE external_order_id IS NOT NULL AND external_order_id NOT LIKE 'manual:%';

-- WhatsApp Web session backup (RemoteAuth zip, optionally AES-256-GCM
-- encrypted). Lets the session survive Render free restarts/deploys, where
-- the filesystem is ephemeral and there is no Persistent Disk.
CREATE TABLE IF NOT EXISTS whatsapp_sessions (
  session_name TEXT PRIMARY KEY,
  archive BYTEA NOT NULL,
  size_bytes BIGINT NOT NULL,
  encrypted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
