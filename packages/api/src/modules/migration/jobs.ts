import { z } from "zod";
import { defineJob } from "../../kernel/jobs";
import { defaultStorage } from "../../kernel/storage";
import { stageBatch } from "./stage";
import { failBatch } from "./store";
import { validateBatch } from "./validate";

/*
 * The staging and validation jobs (NF-12). Both are safe to run again: staging skips tables already read, and
 * validation only looks at rows still `staged`. A problem with the data is recorded on the batch; an unexpected
 * error is retried, and on the last attempt the batch becomes `failed` with an exception owned by whoever started it (NF-24).
 */

const MAX_ATTEMPTS = 3;

export const stageJob = defineJob({
  type: "migration.stage",
  module: "migration",
  label: "Data import staging",
  maxAttempts: MAX_ATTEMPTS,
  schema: z.object({ batchId: z.uuid(), entities: z.record(z.string(), z.string()).optional() }),
  async run(ctx, { batchId, entities }) {
    try {
      return await stageBatch(ctx, defaultStorage(), batchId, entities ? { entities } : {});
    } catch (error) {
      if (ctx.attempt < MAX_ATTEMPTS) throw error;
      await failBatch(ctx, batchId, `Staging stopped after ${ctx.attempt} attempts: ${error instanceof Error ? error.message : String(error)}`, "Data import could not be staged");
      return { gaveUp: true };
    }
  },
});

export const validateJob = defineJob({
  type: "migration.validate",
  module: "migration",
  label: "Data import validation",
  maxAttempts: MAX_ATTEMPTS,
  schema: z.object({ batchId: z.uuid() }),
  async run(ctx, { batchId }) {
    try {
      return await validateBatch(ctx, batchId);
    } catch (error) {
      if (ctx.attempt < MAX_ATTEMPTS) throw error;
      await failBatch(ctx, batchId, `Validation stopped after ${ctx.attempt} attempts: ${error instanceof Error ? error.message : String(error)}`, "Data import could not be validated");
      return { gaveUp: true };
    }
  },
});
