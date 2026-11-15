-- NRW coverage counts assumed accounts (engine 3): the actual-only share is kept in `actual_share`. A run is no longer unique per inputs hash: the
-- computation appends a run only when the inputs differ from the NEWEST run of the window (so correct, correct back, reads as three runs).
ALTER TABLE "nrw"."balance_run" DROP CONSTRAINT "balance_run_inputs_unique";--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ADD COLUMN "actual_share" numeric(7, 4);--> statement-breakpoint
CREATE INDEX "balance_run_window_idx" ON "nrw"."balance_run" USING btree ("organization_id","dma_id","window_from","window_to","computed_at");--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ADD CONSTRAINT "balance_run_actual_share_valid" CHECK ("nrw"."balance_run"."actual_share" is null or "nrw"."balance_run"."actual_share" between 0 and 1);