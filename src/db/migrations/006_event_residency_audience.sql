-- Events can now be for one residency (audience "residency", with a residencyId): the residency's own QR takes
-- their attendance next to the weekly class.
ALTER TABLE "events" DROP CONSTRAINT "events_audience_chk";
ALTER TABLE "events" ADD CONSTRAINT "events_audience_chk" CHECK ("audience" IN ('all', 'mine', 'residents', 'residency'));
