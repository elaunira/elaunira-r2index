-- Migration number: 0003
-- Add the client label, the full/partial flag and the byte count of the recorded request to downloads

ALTER TABLE file_downloads ADD COLUMN client TEXT;
ALTER TABLE file_downloads ADD COLUMN partial INTEGER NOT NULL DEFAULT 0;
ALTER TABLE file_downloads ADD COLUMN bytes INTEGER;
