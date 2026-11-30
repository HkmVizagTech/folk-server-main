-- 004: per-member module access.
--
--   users.modules  text[]  (document field "modules")
--
-- The app sections (e.g. courses, trips, hostels) an admin has switched on for a member. NULL = "use the role's
-- defaults", so every existing profile keeps working unchanged. Only admins can write it (db/policies.js).

ALTER TABLE "users" ADD COLUMN "modules" text[];
COMMENT ON COLUMN "users"."modules" IS 'document field "modules": admin-granted app sections; NULL = role defaults';
