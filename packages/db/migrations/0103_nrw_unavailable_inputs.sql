ALTER TABLE "nrw"."balance_run" ALTER COLUMN "system_input_inlet" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "system_input_outlet" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "net_input" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "billed_metered_actual" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "billed_estimated" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "billed_assumed" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "nrw"."balance_run" ALTER COLUMN "billed_authorised_total" DROP NOT NULL;