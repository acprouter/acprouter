import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

/**
 * Health Check Endpoint
 * Returns service status and build information
 * Used for uptime monitoring and deployment verification
 */
export async function GET(_request: NextRequest) {
  try {
    return NextResponse.json(
      {
        status: "ok",
        timestamp: new Date().toISOString(),
        service: "acprouter",
        version: process.env.VERSION || process.env.NEXT_PUBLIC_VERSION || "unknown",
        buildNumber: process.env.NEXT_PUBLIC_BUILD_NUMBER || "0",
        buildSha: process.env.NEXT_PUBLIC_BUILD_SHA || "local",
        buildTime: process.env.NEXT_PUBLIC_BUILD_TIME || "local",
      },
      { status: 200 },
    );
  } catch (error) {
    return NextResponse.json(
      {
        status: "error",
        timestamp: new Date().toISOString(),
        service: "acprouter",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 },
    );
  }
}
