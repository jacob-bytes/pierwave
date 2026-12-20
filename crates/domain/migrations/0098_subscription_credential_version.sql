-- Per-user subscription credential generation (default 0 keeps the historical
-- derivation byte-for-byte compatible). Resetting a subscription link bumps
-- this value atomically with users.short_code, invalidating every derived
-- UUID / SS2022 key for that user without touching other accounts.
ALTER TABLE users ADD COLUMN subscription_credential_version INTEGER NOT NULL DEFAULT 0;
