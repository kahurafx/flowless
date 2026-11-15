-- R-01: a bulk or master meter has a flow direction. Net input to a DMA is its inlets minus its outlets (an outlet exports to a neighbouring DMA).
-- Existing bulk and master meters are inlets (they were registered as DMA inlets); a customer meter has none.
ALTER TABLE "metering"."meter" ADD COLUMN "direction" text;--> statement-breakpoint
UPDATE "metering"."meter" SET "direction" = 'inlet' WHERE "kind" <> 'customer';--> statement-breakpoint
ALTER TABLE "metering"."meter" ADD CONSTRAINT "meter_direction_valid" CHECK ("metering"."meter"."direction" is null or "metering"."meter"."direction" in ('inlet', 'outlet'));--> statement-breakpoint
ALTER TABLE "metering"."meter" ADD CONSTRAINT "meter_direction_only_supply" CHECK (("metering"."meter"."kind" = 'customer') = ("metering"."meter"."direction" is null));
