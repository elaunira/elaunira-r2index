-- Migration number: 0004
-- Add a keyed hash of the client IP address to downloads, so unique clients can be counted without the address

ALTER TABLE file_downloads ADD COLUMN ip_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_downloads_ip_hash_day ON file_downloads(ip_hash, day_bucket);
