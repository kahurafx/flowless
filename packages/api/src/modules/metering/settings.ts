import { z } from "zod";
import { defineSetting } from "../../kernel/config-store";

/**
 * How readings are validated at entry (M-05, NF-32). Versioned configuration, read when a
 * reading is recorded. The expected range is relative to the meter's own recent daily use.
 */
export const meteringValidationSchema = z.object({
  /** Flag a reading whose consumption exceeds this many times the expected consumption for the days since the previous one. */
  highFactor: z.number().min(1).max(1000).default(3),
  /** Flag one below this fraction of the expected consumption (0 switches the check off). */
  lowFactor: z.number().min(0).max(1).default(0),
  /** How many earlier intervals make the expected daily consumption. */
  historyIntervals: z.number().int().min(1).max(12).default(3),
  /** Hard ceiling in units a day, regardless of history; null for none. */
  maxUnitsPerDay: z.number().min(0).nullable().default(null),
  /** A drop in the dial is a rollover candidate (needs confirming) only when the wrapped consumption is below this fraction of the dial's range; otherwise it is plainly below the last reading. */
  rolloverMaxFraction: z.number().gt(0).max(1).default(0.5),
});
export type MeteringValidation = z.infer<typeof meteringValidationSchema>;

/** Photo evidence on readings (M-04, M-05, NF-32). A missing photo never rejects a reading or holds it from billing. */
export const meteringPhotosSchema = z.object({
  /** While on, a reading a person enters without a photo raises a READING_PHOTO_MISSING exception for review. */
  required: z.boolean().default(true),
  /** How long after a reading is recorded its named photo may still arrive (an offline phone) before the reading is queued. */
  graceHours: z.number().int().min(1).max(720).default(72),
});

export const meteringPhotosSetting = defineSetting({
  key: "metering.photos",
  module: "metering",
  label: "Reading photos",
  description: "Whether a reading entered by a person needs a photo of the meter. A reading without one is accepted and put in the exception queue.",
  schema: meteringPhotosSchema,
  default: { required: true, graceHours: 72 },
});

export const meteringValidationSetting = defineSetting({
  key: "metering.validation",
  module: "metering",
  label: "Reading validation",
  description: "The expected range, rollover and ceiling checks applied when a reading is recorded.",
  schema: meteringValidationSchema,
  default: { highFactor: 3, lowFactor: 0, historyIntervals: 3, maxUnitsPerDay: null, rolloverMaxFraction: 0.5 },
});
