import { NRW_BALANCE_STATUSES, NRW_TRIGGERS } from "@flowless/shared-types";
import { z } from "zod";
import { defineEvent } from "../../kernel/events";

/*
 * What NRW publishes on the kernel outbox (K-09), versioned (NF-32). Volumes are decimal strings with three places and the
 * percent a decimal string with four, as stored. Internal: no webhook is registered for it (the public API exposes payments only).
 */

/** A new water balance snapshot was stored for a DMA and window (a recomputation with the same inputs publishes nothing). */
export const balanceComputed = defineEvent(
  "nrw.balance_computed",
  z.object({
    runId: z.uuid(),
    dmaId: z.uuid(),
    windowFrom: z.iso.date(),
    windowTo: z.iso.date(),
    status: z.enum(NRW_BALANCE_STATUSES),
    trigger: z.enum(NRW_TRIGGERS),
    /** Null (also `billedAuthorisedTotal`) when the input is missing (engine 4). */
    netInput: z.string().nullable(),
    billedAuthorisedTotal: z.string().nullable(),
    nrwVolume: z.string().nullable(),
    nrwPercent: z.string().nullable(),
    /** From engine 3: accounts with an actual bill spanning the window or an assumed figure. Before: the actual-only share. */
    coverageShare: z.string().nullable(),
    /** From engine 3: the share with an actual bill spanning the window. */
    actualShare: z.string().nullable().default(null),
    flags: z.array(z.string()),
  }),
);
