// Re-delivers an organization's processed events to one consumer with replay: true (K-09).
// pnpm --filter worker replay -- --consumer <name> --organization <id> [--since <date or ISO instant>]
// A bare date (2026-11-01) starts at the organization's midnight.
import { consumers, replayEvents } from "@flowless/api";
import { createDatabase } from "@flowless/db";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { consumer: { type: "string" }, organization: { type: "string" }, since: { type: "string" } },
});
const consumer = consumers.find((c) => c.name === values.consumer);
if (!consumer || !values.organization) {
  console.error(`Usage: replay --consumer <${consumers.map((c) => c.name).join(" | ")}> --organization <id> [--since <date>]`);
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must be set (see .env.example)");

const { db, close } = createDatabase(url, { max: 1 });
try {
  const bareDate = /^\d{4}-\d{2}-\d{2}$/;
  const since = !values.since || bareDate.test(values.since) ? values.since : new Date(values.since);
  const count = await replayEvents(db, consumer, { organizationId: values.organization, since });
  console.log(`Replayed ${count} event(s) to ${consumer.name}`);
} finally {
  await close();
}
