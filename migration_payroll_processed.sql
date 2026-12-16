-- Migration: Hrs Autorizadas -> "payroll procesado" (hr_backend, synchronize=false)
-- Equivalente SQL de src/migrations/1793600000000-CreatePayrollProcessed.ts
-- Correr UNA sola vez (con la migration TS O con este script, no ambos).
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS "payroll_processed" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "company" character varying(20) NOT NULL,
  "employee_number" character varying(50) NOT NULL,
  "start_date" date NOT NULL,
  "end_date" date NOT NULL,
  "processed_by_employee_number" character varying(50) NOT NULL,
  "processed_by_name" character varying(200) NOT NULL,
  "processed_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "reverted_at" TIMESTAMP WITH TIME ZONE NULL,
  "reverted_by_employee_number" character varying(50) NULL,
  "reverted_by_name" character varying(200) NULL,
  "revert_reason" text NULL,
  CONSTRAINT "PK_payroll_processed_id" PRIMARY KEY ("id"),
  CONSTRAINT "CHK_payroll_processed_range" CHECK ("start_date" <= "end_date")
);
CREATE INDEX IF NOT EXISTS "idx_payroll_processed_lookup"
  ON "payroll_processed" ("company", "employee_number", "start_date", "end_date");

-- My Payroll: PDF cifrado (equivalente a 1793700000000-AddPdfToPayrollProcessed.ts)
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "pdf_encrypted" bytea NULL;

-- My Payroll: enlace V-Out -> Nova One por nombre (equivalente a 1793800000000-AddLinkToPayrollProcessed.ts)
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "employee_name" character varying(200) NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "linked_employee_number" character varying(50) NULL;
CREATE INDEX IF NOT EXISTS "idx_payroll_processed_linked" ON "payroll_processed" ("linked_employee_number");

-- Payroll combinado Nova/V-Out + Instructor/Teacher (equivalente a 1793900000000-AddPairedToPayrollProcessed.ts)
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "paired_id" uuid NULL;

-- Facturas de My Payroll (equivalente a 1794000000000-AddInvoiceToPayrollProcessed.ts)
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_amount" numeric(12,2) NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_s3_key" character varying(512) NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_file_name" character varying(255) NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_mime" character varying(100) NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_size" integer NULL;
ALTER TABLE "payroll_processed" ADD COLUMN IF NOT EXISTS "invoice_uploaded_at" TIMESTAMP WITH TIME ZONE NULL;
