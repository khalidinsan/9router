import { getUsageStats } from "@/lib/usageDb";
import { getQueryTimeZone } from "@/lib/tz";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });

    // Client IANA zone (e.g. ?tz=Asia/Jakarta): day boundaries follow it.
    const { timeZone, error: tzError } = getQueryTimeZone(new URL(request.url).searchParams);
    if (tzError) return Response.json({ error: tzError }, { status: 400 });

    const result = await getUsageStats(period, keyId, timeZone);
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    return Response.json(result);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
