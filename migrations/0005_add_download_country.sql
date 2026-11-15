-- Migration number: 0005
-- Add the country of the client to downloads

ALTER TABLE file_downloads ADD COLUMN country TEXT;
