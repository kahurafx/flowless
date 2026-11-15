-- Custom: the loss breakdown (R-02) is append-only like the balance run it belongs to (0099's default privileges gave the app role
-- UPDATE and DELETE on every new table in the `nrw` schema).
REVOKE UPDATE, DELETE, TRUNCATE ON "nrw"."loss_component" FROM "flowless_app";--> statement-breakpoint

-- `nrw.lossAssumptions.meterUnderRegistrationPercent` used to mean "not assumed" at 0; now null is "not set" and 0 is an explicit zero.
-- An organization whose setting in force still holds the old 0 gets a new version with null, so nothing it chose changes meaning.
-- Versions scheduled for later are left as they are (the schema still reads them).
INSERT INTO "kernel"."config_version" ("organization_id", "key", "version", "value", "effective_from", "reason")
SELECT cur."organization_id", cur."key", top."version" + 1,
       jsonb_set(cur."value", '{meterUnderRegistrationPercent}', 'null'::jsonb),
       now(),
       'Meter under-registration 0 meant "not assumed"; it is now empty (not set). An explicit 0 is a stated zero.'
  FROM (
    SELECT DISTINCT ON ("organization_id") "organization_id", "key", "value"
      FROM "kernel"."config_version"
     WHERE "key" = 'nrw.lossAssumptions' AND "effective_from" <= now()
     ORDER BY "organization_id", "effective_from" DESC, "version" DESC
  ) AS cur
  JOIN (
    SELECT "organization_id", max("version") AS "version" FROM "kernel"."config_version" WHERE "key" = 'nrw.lossAssumptions' GROUP BY "organization_id"
  ) AS top USING ("organization_id")
 WHERE (cur."value"->>'meterUnderRegistrationPercent') IS NOT NULL
   AND (cur."value"->>'meterUnderRegistrationPercent')::numeric = 0;
