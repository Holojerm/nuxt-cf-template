-- The made-up account every eval run starts from (docs: .claude/docs/evals.md).
-- Loaded into a temporary local database after the app's migrations, never anywhere else.
-- Timestamps are epoch seconds.
INSERT INTO users (id, email, name, created_at, updated_at)
VALUES ('4b1f7c52-90de-4a63-8a5e-2f6c1d7e9b04', 'robin@example.com', 'Robin Example', unixepoch(), unixepoch());

INSERT INTO entitlements (id, user_id, billing_ref, product_key, status, current_period_end, created_at, updated_at)
VALUES ('c02d8a1e-5b7f-4e19-b3c6-7a94f0d2e611', '4b1f7c52-90de-4a63-8a5e-2f6c1d7e9b04', 'sub_made_up', 'default', 'active', unixepoch() + 20 * 86400, unixepoch(), unixepoch());
