-- PiNova Education core records schema.
-- Safe to run repeatedly: CREATE TABLE / INDEX IF NOT EXISTS and migration marker are idempotent.
-- This migration creates schema only; it does not seed, overwrite, or delete education records.
BEGIN;

CREATE TABLE IF NOT EXISTS pinova_schema_migrations (
  migration_id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS education_institutions (
  id text PRIMARY KEY,
  country_code text NOT NULL,
  institution_type text NOT NULL,
  verification_status text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS education_institutions_country_status_idx
  ON education_institutions (country_code, verification_status);
CREATE INDEX IF NOT EXISTS education_institutions_type_idx
  ON education_institutions (institution_type);

CREATE TABLE IF NOT EXISTS education_students (
  id text PRIMARY KEY,
  institution_id text NOT NULL REFERENCES education_institutions(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  guardian_id text,
  status text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (id, institution_id)
);
CREATE INDEX IF NOT EXISTS education_students_guardian_idx ON education_students (guardian_id);
CREATE INDEX IF NOT EXISTS education_students_institution_idx ON education_students (institution_id);

CREATE TABLE IF NOT EXISTS education_guardian_children (
  student_id text PRIMARY KEY,
  guardian_id text NOT NULL,
  institution_id text NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT education_guardian_children_student_institution_fk
    FOREIGN KEY (student_id, institution_id)
    REFERENCES education_students(id, institution_id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS education_guardian_children_guardian_idx
  ON education_guardian_children (guardian_id);

CREATE TABLE IF NOT EXISTS education_invoices (
  id text PRIMARY KEY,
  institution_id text NOT NULL,
  student_id text NOT NULL,
  status text NOT NULL,
  currency text NOT NULL CHECK (currency = 'PI'),
  total_amount numeric(30,12) NOT NULL CHECK (total_amount >= 0),
  amount_paid numeric(30,12) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  outstanding_balance numeric(30,12) NOT NULL CHECK (outstanding_balance >= 0),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (id, institution_id, student_id),
  CONSTRAINT education_invoices_student_institution_fk
    FOREIGN KEY (student_id, institution_id)
    REFERENCES education_students(id, institution_id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS education_invoices_institution_student_idx
  ON education_invoices (institution_id, student_id);
CREATE INDEX IF NOT EXISTS education_invoices_status_idx ON education_invoices (status);
CREATE INDEX IF NOT EXISTS education_invoices_student_status_idx
  ON education_invoices (student_id, status);

CREATE TABLE IF NOT EXISTS education_payments (
  id text PRIMARY KEY,
  invoice_id text NOT NULL REFERENCES education_invoices(id),
  institution_id text NOT NULL,
  student_id text NOT NULL,
  pi_payment_id text,
  pi_txid text,
  idempotency_key text NOT NULL UNIQUE,
  amount_paid numeric(30,12) NOT NULL CHECK (amount_paid > 0),
  currency text NOT NULL CHECK (currency = 'PI'),
  status text NOT NULL,
  data jsonb NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (id, invoice_id),
  CONSTRAINT education_payments_invoice_scope_fk
    FOREIGN KEY (invoice_id, institution_id, student_id)
    REFERENCES education_invoices(id, institution_id, student_id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS education_payments_pi_payment_id_uq
  ON education_payments (pi_payment_id)
  WHERE pi_payment_id IS NOT NULL AND btrim(pi_payment_id) <> '';
CREATE UNIQUE INDEX IF NOT EXISTS education_payments_pi_txid_uq
  ON education_payments (pi_txid)
  WHERE pi_txid IS NOT NULL AND btrim(pi_txid) <> '';
CREATE INDEX IF NOT EXISTS education_payments_invoice_verified_idx
  ON education_payments (invoice_id, verified_at DESC);
CREATE INDEX IF NOT EXISTS education_payments_student_verified_idx
  ON education_payments (student_id, verified_at DESC);

CREATE TABLE IF NOT EXISTS education_receipts (
  receipt_number text PRIMARY KEY,
  payment_id text NOT NULL UNIQUE REFERENCES education_payments(id),
  invoice_id text NOT NULL REFERENCES education_invoices(id),
  verification_hash text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT education_receipts_payment_invoice_fk
    FOREIGN KEY (payment_id, invoice_id)
    REFERENCES education_payments(id, invoice_id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS education_receipts_invoice_idx ON education_receipts (invoice_id);

CREATE TABLE IF NOT EXISTS education_admissions (
  id text PRIMARY KEY,
  institution_id text NOT NULL REFERENCES education_institutions(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  status text NOT NULL,
  applicant_email text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS education_admissions_applicant_idx ON education_admissions (applicant_email);
CREATE INDEX IF NOT EXISTS education_admissions_institution_created_idx
  ON education_admissions (institution_id, created_at DESC);
CREATE INDEX IF NOT EXISTS education_admissions_institution_status_idx
  ON education_admissions (institution_id, status);

CREATE TABLE IF NOT EXISTS education_scholarships (
  id text PRIMARY KEY,
  sponsor_type text NOT NULL,
  deadline timestamptz,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS education_scholarships_deadline_idx ON education_scholarships (deadline);

-- A grant is the durable idempotency record for applying a scholarship to an invoice.
-- One scholarship may be applied at most once to a given invoice.
CREATE TABLE IF NOT EXISTS education_scholarship_grants (
  id text PRIMARY KEY,
  scholarship_id text NOT NULL REFERENCES education_scholarships(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  invoice_id text NOT NULL REFERENCES education_invoices(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  institution_id text NOT NULL,
  student_id text NOT NULL,
  amount_applied numeric(30,12) NOT NULL CHECK (amount_applied > 0),
  actor_username text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT education_scholarship_grants_invoice_scope_fk
    FOREIGN KEY (invoice_id, institution_id, student_id)
    REFERENCES education_invoices(id, institution_id, student_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT education_scholarship_grants_once_per_invoice_uq UNIQUE (scholarship_id, invoice_id)
);
CREATE INDEX IF NOT EXISTS education_scholarship_grants_scholarship_idx
  ON education_scholarship_grants (scholarship_id, created_at DESC);
CREATE INDEX IF NOT EXISTS education_scholarship_grants_invoice_idx
  ON education_scholarship_grants (invoice_id, created_at DESC);

CREATE TABLE IF NOT EXISTS education_audit_logs (
  id text PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL,
  actor_username text NOT NULL,
  audit_hash text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS education_audit_logs_actor_created_idx
  ON education_audit_logs (actor_username, created_at DESC);
CREATE INDEX IF NOT EXISTS education_audit_logs_entity_idx
  ON education_audit_logs (entity_type, entity_id, created_at DESC);

INSERT INTO pinova_schema_migrations (migration_id)
VALUES ('20261225_education_core_records'), ('20261226_education_scholarship_grants')
ON CONFLICT (migration_id) DO NOTHING;

COMMIT;
