import { createTrpcHandler } from "@flowless/api";
import { getCaller, getStaff } from "@/server/auth";
import { getDb } from "@/server/db";

const handler = createTrpcHandler({ endpoint: "/api/trpc", getDb, getSession: getCaller, getStaff });

export { handler as GET, handler as POST };
