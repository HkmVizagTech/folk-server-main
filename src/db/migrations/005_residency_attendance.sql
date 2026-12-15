-- 005: FOLK residencies and the class attendance QR.
--
--   residencies        a physical FOLK centre; its permanent QR carries only its slug
--   class_sessions     one class occurrence per residency per local date (generated from the weekly rule or set by an admin / preacher)
--   class_attendance   one FOLK member marked present at one session (unique per session + member)
--   users              + residency_id, residency_manage (admin-assigned; see db/policies.js), college, study_year
--
-- The new tables are written by the server only (no browser write policy). weekly_programs needs no change: it is a
-- generic collection, and the class rules are rows with kind = 'class' and a residencyId.

ALTER TABLE "users" ADD COLUMN "residency_id" text;
ALTER TABLE "users" ADD COLUMN "residency_manage" boolean;
ALTER TABLE "users" ADD COLUMN "college" text;
ALTER TABLE "users" ADD COLUMN "study_year" text;
COMMENT ON COLUMN "users"."residency_id" IS 'document field "residencyId": home FOLK residency, admin-assigned';
COMMENT ON COLUMN "users"."residency_manage" IS 'document field "residencyManage": may change the class schedule of the home residency, admin-assigned';
COMMENT ON COLUMN "users"."college" IS 'document field "college"';
COMMENT ON COLUMN "users"."study_year" IS 'document field "studyYear"';
CREATE INDEX "users_residency_id_idx" ON "users" ("residency_id");

-- residencies
CREATE TABLE "residencies" (
  "id" text PRIMARY KEY,
  "name" text,
  "slug" text,
  "address" text,
  "map_url" text,
  "timezone" text,
  "active" boolean,
  "checkin_opens_min" integer,
  "checkin_closes_min" integer,
  "geo" jsonb,
  "geo_mode" text,
  "require_otp" boolean,
  "slug_aliases" text[],
  "head_id" text,
  "created_by" text,
  "doc_created_at" timestamptz,
  "doc_updated_at" timestamptz,
  "extra" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" bigint NOT NULL DEFAULT 1,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "residencies_checkin_opens_min_chk" CHECK ("checkin_opens_min" >= 0 AND "checkin_opens_min" <= 720),
  CONSTRAINT "residencies_checkin_closes_min_chk" CHECK ("checkin_closes_min" >= 0 AND "checkin_closes_min" <= 720),
  CONSTRAINT "residencies_geo_mode_chk" CHECK ("geo_mode" IN ('off', 'flag', 'block')),
  CONSTRAINT "residencies_extra_object_chk" CHECK (jsonb_typeof("extra") = 'object'),
  CONSTRAINT "residencies_slug_key" UNIQUE ("slug")
);
COMMENT ON TABLE "residencies" IS 'residencies: id = 20-char auto id';
COMMENT ON COLUMN "residencies"."name" IS 'document field "name"';
COMMENT ON COLUMN "residencies"."slug" IS 'document field "slug"';
COMMENT ON COLUMN "residencies"."address" IS 'document field "address"';
COMMENT ON COLUMN "residencies"."map_url" IS 'document field "mapUrl"';
COMMENT ON COLUMN "residencies"."timezone" IS 'document field "timezone"';
COMMENT ON COLUMN "residencies"."active" IS 'document field "active"';
COMMENT ON COLUMN "residencies"."checkin_opens_min" IS 'document field "checkinOpensMin"';
COMMENT ON COLUMN "residencies"."checkin_closes_min" IS 'document field "checkinClosesMin"';
COMMENT ON COLUMN "residencies"."geo" IS 'document field "geo"';
COMMENT ON COLUMN "residencies"."geo_mode" IS 'document field "geoMode"';
COMMENT ON COLUMN "residencies"."require_otp" IS 'document field "requireOtp"';
COMMENT ON COLUMN "residencies"."slug_aliases" IS 'document field "slugAliases"';
COMMENT ON COLUMN "residencies"."head_id" IS 'document field "headId"';
COMMENT ON COLUMN "residencies"."created_by" IS 'document field "createdBy"';
COMMENT ON COLUMN "residencies"."doc_created_at" IS 'document field "createdAt"';
COMMENT ON COLUMN "residencies"."doc_updated_at" IS 'document field "updatedAt"';
COMMENT ON COLUMN "residencies"."extra" IS 'Document keys that have no column, plus explicit nulls and values that do not fit their column type; merged back into the document on read.';

-- class_sessions
CREATE TABLE "class_sessions" (
  "id" text PRIMARY KEY,
  "residency_id" text,
  "program_id" text,
  "slot" text,
  "date" date,
  "starts_at" timestamptz,
  "ends_at" timestamptz,
  "status" text,
  "origin" text,
  "title" text,
  "note" text,
  "created_by" text,
  "doc_created_at" timestamptz,
  "doc_updated_at" timestamptz,
  "extra" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" bigint NOT NULL DEFAULT 1,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "class_sessions_status_chk" CHECK ("status" IN ('scheduled', 'cancelled', 'rescheduled')),
  CONSTRAINT "class_sessions_origin_chk" CHECK ("origin" IN ('rule', 'admin')),
  CONSTRAINT "class_sessions_extra_object_chk" CHECK (jsonb_typeof("extra") = 'object'),
  CONSTRAINT "class_sessions_residency_id_date_slot_key" UNIQUE ("residency_id", "date", "slot")
);
CREATE INDEX "class_sessions_residency_id_date_idx" ON "class_sessions" ("residency_id", "date");
COMMENT ON TABLE "class_sessions" IS 'class_sessions: id = <residencyId>_<YYYY-MM-DD>_<slot>  (slot = weekly_programs id for a rule class, "extra-HHMM" for a one-off)';
COMMENT ON COLUMN "class_sessions"."residency_id" IS 'document field "residencyId"';
COMMENT ON COLUMN "class_sessions"."program_id" IS 'document field "programId"';
COMMENT ON COLUMN "class_sessions"."slot" IS 'document field "slot"';
COMMENT ON COLUMN "class_sessions"."date" IS 'document field "date"';
COMMENT ON COLUMN "class_sessions"."starts_at" IS 'document field "startsAt"';
COMMENT ON COLUMN "class_sessions"."ends_at" IS 'document field "endsAt"';
COMMENT ON COLUMN "class_sessions"."status" IS 'document field "status"';
COMMENT ON COLUMN "class_sessions"."origin" IS 'document field "origin"';
COMMENT ON COLUMN "class_sessions"."title" IS 'document field "title"';
COMMENT ON COLUMN "class_sessions"."note" IS 'document field "note"';
COMMENT ON COLUMN "class_sessions"."created_by" IS 'document field "createdBy"';
COMMENT ON COLUMN "class_sessions"."doc_created_at" IS 'document field "createdAt"';
COMMENT ON COLUMN "class_sessions"."doc_updated_at" IS 'document field "updatedAt"';
COMMENT ON COLUMN "class_sessions"."extra" IS 'Document keys that have no column, plus explicit nulls and values that do not fit their column type; merged back into the document on read.';

-- class_attendance
CREATE TABLE "class_attendance" (
  "id" text PRIMARY KEY,
  "session_id" text,
  "residency_id" text,
  "user_id" text,
  "name" text,
  "home_residency_id" text,
  "is_visitor" boolean,
  "method" text,
  "source" text,
  "marked_by" text,
  "marked_at" timestamptz,
  "device_id" text,
  "ip_hash" text,
  "distance_m" integer,
  "flagged" boolean,
  "extra" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" bigint NOT NULL DEFAULT 1,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "class_attendance_method_chk" CHECK ("method" IN ('residency-qr', 'staff-manual', 'staff-qr')),
  CONSTRAINT "class_attendance_distance_m_chk" CHECK ("distance_m" >= 0),
  CONSTRAINT "class_attendance_extra_object_chk" CHECK (jsonb_typeof("extra") = 'object'),
  CONSTRAINT "class_attendance_session_id_user_id_key" UNIQUE ("session_id", "user_id")
);
CREATE INDEX "class_attendance_residency_id_session_id_idx" ON "class_attendance" ("residency_id", "session_id");
CREATE INDEX "class_attendance_user_id_idx" ON "class_attendance" ("user_id");
COMMENT ON TABLE "class_attendance" IS 'class_attendance: id = <sessionId>_<userId>';
COMMENT ON COLUMN "class_attendance"."session_id" IS 'document field "sessionId"';
COMMENT ON COLUMN "class_attendance"."residency_id" IS 'document field "residencyId"';
COMMENT ON COLUMN "class_attendance"."user_id" IS 'document field "userId"';
COMMENT ON COLUMN "class_attendance"."name" IS 'document field "name"';
COMMENT ON COLUMN "class_attendance"."home_residency_id" IS 'document field "homeResidencyId"';
COMMENT ON COLUMN "class_attendance"."is_visitor" IS 'document field "isVisitor"';
COMMENT ON COLUMN "class_attendance"."method" IS 'document field "method"';
COMMENT ON COLUMN "class_attendance"."source" IS 'document field "source"';
COMMENT ON COLUMN "class_attendance"."marked_by" IS 'document field "markedBy"';
COMMENT ON COLUMN "class_attendance"."marked_at" IS 'document field "markedAt"';
COMMENT ON COLUMN "class_attendance"."device_id" IS 'document field "deviceId"';
COMMENT ON COLUMN "class_attendance"."ip_hash" IS 'document field "ipHash"';
COMMENT ON COLUMN "class_attendance"."distance_m" IS 'document field "distanceM"';
COMMENT ON COLUMN "class_attendance"."flagged" IS 'document field "flagged"';
COMMENT ON COLUMN "class_attendance"."extra" IS 'Document keys that have no column, plus explicit nulls and values that do not fit their column type; merged back into the document on read.';

