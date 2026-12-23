-- Local PostgreSQL initialization script for Zuddle / main-logic
-- Consolidates base schema (from docs/database) and all migrations (supabase/migrations).
-- Safe to run on an empty database or re-run idempotently.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ─── 1. Core Identity: users ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  country_code        text NOT NULL,
  phone_number        bigint NOT NULL,
  id                  uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  password_hash       text NOT NULL,
  dob                 date NOT NULL,
  first_name          varchar NOT NULL,
  last_name           varchar NOT NULL,
  h3_cell             text,
  h3_neighbors        text[],
  device_token        text,
  bio                 text,
  interests           text[] NOT NULL DEFAULT '{}',
  language_preference text NOT NULL DEFAULT 'en',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (country_code, phone_number),
  CONSTRAINT users_language_preference_check CHECK (
    language_preference IN (
      'en', 'ar', 'bn', 'es', 'fr', 'hi', 'ja', 'pt', 'ru', 'zh-Hans', 'zh-Hant'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_users_h3_cell ON users (h3_cell);

-- ─── 2. Reference: countries ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS countries (
  country_code  text PRIMARY KEY,
  country_name  text,
  phone_code    text,
  currency_name text,
  flag_url      text,
  continent     text
);

INSERT INTO countries (country_code, country_name, phone_code, currency_name, continent) VALUES
  ('IN', 'India', '+91', 'Indian Rupee', 'Asia'),
  ('US', 'United States', '+1', 'US Dollar', 'North America'),
  ('GB', 'United Kingdom', '+44', 'Pound Sterling', 'Europe'),
  ('CA', 'Canada', '+1', 'Canadian Dollar', 'North America'),
  ('AU', 'Australia', '+61', 'Australian Dollar', 'Oceania'),
  ('DE', 'Germany', '+49', 'Euro', 'Europe'),
  ('FR', 'France', '+33', 'Euro', 'Europe'),
  ('JP', 'Japan', '+81', 'Japanese Yen', 'Asia'),
  ('SG', 'Singapore', '+65', 'Singapore Dollar', 'Asia'),
  ('AE', 'United Arab Emirates', '+971', 'UAE Dirham', 'Asia')
ON CONFLICT (country_code) DO NOTHING;

-- ─── 3. Auth: expired_tokens & security_incidents ─────────────────────────────
CREATE TABLE IF NOT EXISTS expired_tokens (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expired_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_expired_tokens_expired_at ON expired_tokens (expired_at);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('user', 'assistant')),
  content    text NOT NULL,
  metadata   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_assistant_messages_user_created
  ON assistant_messages (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS security_incidents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  incident_type text NOT NULL,
  token_hash    text,
  ip_address    text,
  user_agent    text,
  metadata      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_incidents_user_id ON security_incidents (user_id);
CREATE INDEX IF NOT EXISTS idx_security_incidents_type ON security_incidents (incident_type);
CREATE INDEX IF NOT EXISTS idx_security_incidents_created_at ON security_incidents (created_at DESC);

-- ─── 4. Social Graph: connections ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS connections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id      uuid NOT NULL REFERENCES users(id),
  addressee_id      uuid NOT NULL REFERENCES users(id),
  status            text NOT NULL CHECK (status IN ('pending', 'accepted', 'blocked', 'rejected')),
  requester_blocked boolean NOT NULL DEFAULT false,
  addressee_blocked boolean NOT NULL DEFAULT false,
  created_at        timestamptz DEFAULT now(),
  updated_at        timestamptz DEFAULT now(),
  UNIQUE (requester_id, addressee_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS unique_connection_pair
  ON connections (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));

CREATE INDEX IF NOT EXISTS idx_connections_requester ON connections (requester_id);
CREATE INDEX IF NOT EXISTS idx_connections_addressee ON connections (addressee_id);
CREATE INDEX IF NOT EXISTS idx_connections_status ON connections (status);
CREATE INDEX IF NOT EXISTS idx_connections_addressee_status ON connections (addressee_id, status);
CREATE INDEX IF NOT EXISTS idx_connections_requester_status ON connections (requester_id, status);

-- ─── 5. Proximity Notifications ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_a_id         uuid NOT NULL,
  user_b_id         uuid NOT NULL,
  initiator_id      uuid NOT NULL,
  overlap_hex       text NOT NULL,
  notification_type text NOT NULL DEFAULT 'hex_overlap',
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_pair_created
  ON notifications (user_a_id, user_b_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_initiator
  ON notifications (initiator_id, created_at DESC);

CREATE TABLE IF NOT EXISTS connection_proximity_notifications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_a_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  overlapping_cells text[] NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ordered_pair CHECK (user_a_id < user_b_id),
  CONSTRAINT unique_pair UNIQUE (user_a_id, user_b_id)
);

CREATE INDEX IF NOT EXISTS idx_cpn_user_a ON connection_proximity_notifications (user_a_id);
CREATE INDEX IF NOT EXISTS idx_cpn_user_b ON connection_proximity_notifications (user_b_id);

-- ─── 6. E2EE Messaging: conversations & messages ──────────────────────────────
CREATE TABLE IF NOT EXISTS conversations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  participant_one   uuid NOT NULL REFERENCES users(id),
  participant_two   uuid NOT NULL REFERENCES users(id),
  initiator_user_id uuid NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_conversation_pair UNIQUE (participant_one, participant_two),
  CONSTRAINT chk_participant_order CHECK (participant_one < participant_two)
);

CREATE INDEX IF NOT EXISTS idx_conversations_participant_one
  ON conversations (participant_one, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_participant_two
  ON conversations (participant_two, updated_at DESC);

DO $$ BEGIN
  CREATE TYPE encryption_type AS ENUM ('none', 'signal');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       uuid NOT NULL REFERENCES users(id),
  content                text,
  ephemeral_key          text,
  ratchet_index          integer,
  previous_ratchet_index integer,
  header_mac             text,
  attachment_url         text,
  attachment_type text,
  envelope        text,
  encryption_type encryption_type DEFAULT 'none',
  bootstrap_json  jsonb NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_message_has_content CHECK (
    content IS NOT NULL OR attachment_url IS NOT NULL OR envelope IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_sender
  ON messages (sender_id, created_at DESC);

-- ─── 7. Signal Protocol / PQXDH Keys & SVR Backups ────────────────────────────
CREATE TABLE IF NOT EXISTS user_prekeys (
  user_id                    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  identity_key_public        text NOT NULL,
  identity_signing_key_public text,
  signed_prekey_public       text NOT NULL,
  signed_prekey_id           integer NOT NULL DEFAULT 1,
  pq_signed_prekey_public    text NOT NULL,
  pq_signed_prekey_id        integer NOT NULL DEFAULT 1,
  signature                  text NOT NULL,
  pq_signature               text NOT NULL DEFAULT '',
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS one_time_prekeys (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_public text NOT NULL,
  is_pq      boolean NOT NULL DEFAULT false,
  prekey_id  integer,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_unused
  ON one_time_prekeys (user_id, is_pq)
  WHERE used_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_otp_prekey_id
  ON one_time_prekeys (user_id, is_pq, prekey_id)
  WHERE prekey_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS signed_prekeys (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prekey_id  integer NOT NULL,
  is_pq      boolean NOT NULL DEFAULT false,
  public_key text NOT NULL,
  signature  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, prekey_id, is_pq)
);

CREATE INDEX IF NOT EXISTS idx_signed_prekeys_lookup
  ON signed_prekeys (user_id, is_pq, prekey_id);

CREATE TABLE IF NOT EXISTS svr_backups (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  oprf_seed            bytea NOT NULL,
  oprf_key_version     smallint NOT NULL DEFAULT 1,
  encrypted_master_key bytea NOT NULL,
  encrypted_blob       bytea NOT NULL,
  guess_count          smallint NOT NULL DEFAULT 0,
  max_guesses          smallint NOT NULL DEFAULT 10,
  version              smallint NOT NULL DEFAULT 1,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  locked_until         timestamptz DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_svr_backups_locked
  ON svr_backups (locked_until)
  WHERE locked_until IS NOT NULL;

-- ─── 8. Stored Functions ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION consume_one_time_prekey(p_user_id uuid, p_is_pq boolean)
RETURNS TABLE(id uuid, key_public text) LANGUAGE sql AS $$
  UPDATE one_time_prekeys
  SET used_at = now()
  WHERE id = (
    SELECT id
    FROM   one_time_prekeys
    WHERE  user_id = p_user_id
      AND  is_pq   = p_is_pq
      AND  used_at IS NULL
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING id, key_public;
$$;

CREATE OR REPLACE FUNCTION consume_prekeys_atomic(p_user_id uuid)
RETURNS TABLE(id uuid, key_public text, is_pq boolean, prekey_id integer) LANGUAGE sql AS $$
  WITH classical AS (
    UPDATE one_time_prekeys
       SET used_at = now()
     WHERE id = (
       SELECT id FROM one_time_prekeys
        WHERE user_id = p_user_id AND is_pq = false AND used_at IS NULL
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id, key_public, is_pq, prekey_id
  ),
  pq AS (
    UPDATE one_time_prekeys
       SET used_at = now()
     WHERE id = (
       SELECT id FROM one_time_prekeys
        WHERE user_id = p_user_id AND is_pq = true AND used_at IS NULL
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id, key_public, is_pq, prekey_id
  )
  SELECT id, key_public, is_pq, prekey_id FROM classical
  UNION ALL
  SELECT id, key_public, is_pq, prekey_id FROM pq;
$$;

CREATE OR REPLACE FUNCTION rotate_signed_prekey(
  p_user_id    uuid,
  p_is_pq      boolean,
  p_prekey_id  integer,
  p_public_key text,
  p_signature  text,
  p_keep       integer DEFAULT 5
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO signed_prekeys (user_id, prekey_id, is_pq, public_key, signature)
  VALUES (p_user_id, p_prekey_id, p_is_pq, p_public_key, p_signature)
  ON CONFLICT (user_id, prekey_id, is_pq)
  DO UPDATE SET public_key = EXCLUDED.public_key,
                signature  = EXCLUDED.signature,
                created_at = now();

  IF p_is_pq THEN
    UPDATE user_prekeys
       SET pq_signed_prekey_public = p_public_key,
           pq_signed_prekey_id     = p_prekey_id,
           pq_signature            = p_signature,
           updated_at              = now()
     WHERE user_id = p_user_id;
  ELSE
    UPDATE user_prekeys
       SET signed_prekey_public = p_public_key,
           signed_prekey_id     = p_prekey_id,
           signature            = p_signature,
           updated_at              = now()
     WHERE user_id = p_user_id;
  END IF;

  DELETE FROM signed_prekeys s
   WHERE s.user_id = p_user_id
     AND s.is_pq   = p_is_pq
     AND s.id NOT IN (
       SELECT id FROM signed_prekeys
        WHERE user_id = p_user_id AND is_pq = p_is_pq
        ORDER BY created_at DESC, prekey_id DESC
        LIMIT p_keep
     );
END;
$$;

CREATE OR REPLACE FUNCTION check_connection_in_h3(uid uuid, h3_cells text[])
RETURNS TABLE(matched_user_id uuid, h3_cell text) LANGUAGE sql STABLE AS $$
  SELECT
    u.id AS matched_user_id,
    u.h3_cell
  FROM public.connections c
  JOIN public.users u
    ON (
      CASE
        WHEN c.requester_id = uid THEN c.addressee_id
        ELSE c.requester_id
      END = u.id
    )
  WHERE
    c.status = 'accepted'
    AND (c.requester_id = uid OR c.addressee_id = uid)
    AND u.h3_cell = ANY(h3_cells);
$$;
