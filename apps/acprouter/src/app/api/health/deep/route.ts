import { createDeepHealthCheck } from "openlib/health/deep-health-check";
import { createDatabaseProbe } from "openlib/health/probes";
import { getDb } from "~/db";

// Never prerender or cache at the framework level — the check keeps its own 10s cache.
export const dynamic = "force-dynamic";

// Module level: one cache and one in-flight run for every request this process serves.
const deepHealthCheck = createDeepHealthCheck({
  service: "acprouter",
  // The router's only stateful dependency is its database.
  probes: { database: createDatabaseProbe(getDb) },
});

/**
 * Dependency health for monitoring: 200 when the database answered, 503 otherwise; 404
 * without `Authorization: Bearer <HEALTH_CHECK_TOKEN>`.
 */
export function GET(request: Request): Promise<Response> {
  return deepHealthCheck.respond(request);
}
