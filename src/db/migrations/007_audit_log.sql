-- 007: the admin's edit history (who changed a yatra / residency / registration, with old and new values). Server only.
CREATE TABLE "audit_log" (
  "id" text PRIMARY KEY,
  "actor_id" text,
  "actor_name" text,
  "actor_role" text,
  "doc_collection" text,
  "kind" text,
  "doc_id" text,
  "title" text,
  "edit_type" text,
  "changes" jsonb,
  "trip_id" text,
  "residency_id" text,
  "edited_at" timestamptz,
  "extra" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" bigint NOT NULL DEFAULT 1,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "audit_log_edit_type_chk" CHECK ("edit_type" IN ('create', 'update', 'delete')),
  CONSTRAINT "audit_log_extra_object_chk" CHECK (jsonb_typeof("extra") = 'object')
);
CREATE INDEX "audit_log_edited_at_idx" ON "audit_log" ("edited_at");
CREATE INDEX "audit_log_actor_id_idx" ON "audit_log" ("actor_id");
COMMENT ON TABLE "audit_log" IS 'audit_log: id = 20-char auto id';
COMMENT ON COLUMN "audit_log"."actor_id" IS 'document field "actorId"';
COMMENT ON COLUMN "audit_log"."actor_name" IS 'document field "actorName"';
COMMENT ON COLUMN "audit_log"."actor_role" IS 'document field "actorRole"';
COMMENT ON COLUMN "audit_log"."doc_collection" IS 'document field "docCollection"';
COMMENT ON COLUMN "audit_log"."kind" IS 'document field "kind"';
COMMENT ON COLUMN "audit_log"."doc_id" IS 'document field "docId"';
COMMENT ON COLUMN "audit_log"."title" IS 'document field "title"';
COMMENT ON COLUMN "audit_log"."edit_type" IS 'document field "editType"';
COMMENT ON COLUMN "audit_log"."changes" IS 'document field "changes"';
COMMENT ON COLUMN "audit_log"."trip_id" IS 'document field "tripId"';
COMMENT ON COLUMN "audit_log"."residency_id" IS 'document field "residencyId"';
COMMENT ON COLUMN "audit_log"."edited_at" IS 'document field "editedAt"';
COMMENT ON COLUMN "audit_log"."extra" IS 'Document keys that have no column, plus explicit nulls and values that do not fit their column type; merged back into the document on read.';

