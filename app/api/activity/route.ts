import { getAuthenticatedUser } from "../../../lib/auth-server";
import { roomEqBusiness } from "../../../lib/room-eq-gateway";

export async function POST(request: Request) {
  if (request.headers.get("sec-fetch-site") !== "same-origin") {
    return new Response(null, { status: 403 });
  }
  try {
    const user = await getAuthenticatedUser({ useCookieCache: true });
    if (!user) return new Response(null, { status: 401 });
    await roomEqBusiness("recordActivity", { userId: user.id });
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
