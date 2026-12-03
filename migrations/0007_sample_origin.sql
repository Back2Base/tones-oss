-- How a sample arrived: added by hand or after review (manual), by an
-- unattended collect_writing run (auto), or through the email inbox (email).
ALTER TABLE samples ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','auto','email'));
