import { NextResponse } from "next/server";
import { roomEqBusiness } from "../../../lib/room-eq-gateway";
import { getReleaseReadiness } from "../../../lib/release-readiness";

export const dynamic = "force-dynamic";

export async function GET() {
  const readiness = getReleaseReadiness();
  const database = await roomEqBusiness<boolean>("health").then(value => value === true, () => false);
  const ready = readiness.ready && database;
  return NextResponse.json(
    {
      status: ready ? "ready" : readiness.ready ? "unavailable" : "configuration-required",
      ...readiness,
      ready,
      checks: { database: database ? "ok" : "error" },
    },
    {
      status: ready ? 200 : 503,
      headers: { "cache-control": "no-store" },
    },
  );
}
