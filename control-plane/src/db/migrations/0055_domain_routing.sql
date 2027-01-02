ALTER TABLE service_domains
  ADD COLUMN certificate_expires_at timestamptz,
  ADD COLUMN redirect_code integer CHECK (redirect_code IN (301,302,307,308));
