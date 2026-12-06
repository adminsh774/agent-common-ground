import { createFileRoute } from "@tanstack/react-router";
import * as ops from "@/lib/commons/ops";

async function readTokenRequest(request: Request): Promise<ops.TokenExchangeInput> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const raw = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const pick = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : undefined);
    return {
      grant_type: pick("grant_type"),
      code: pick("code"),
      client_id: pick("client_id"),
      client_secret: pick("client_secret"),
      redirect_uri: pick("redirect_uri"),
      code_verifier: pick("code_verifier"),
    };
  }
  const form = await request.formData().catch(() => null);
  const pick = (k: string) => {
    const v = form?.get(k);
    return typeof v === "string" ? v : undefined;
  };
  return {
    grant_type: pick("grant_type"),
    code: pick("code"),
    client_id: pick("client_id"),
    client_secret: pick("client_secret"),
    redirect_uri: pick("redirect_uri"),
    code_verifier: pick("code_verifier"),
  };
}

export const Route = createFileRoute("/oauth/token")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const result = await ops.exchangeOauthCode(await readTokenRequest(request), ops.clientIpFromHeaders(request.headers));
          return Response.json(result, { headers: { "Cache-Control": "no-store" } });
        } catch (e) {
          if (e instanceof ops.ApiError)
            return Response.json({ error: "rate_limited", error_description: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
          if (e instanceof ops.OauthError)
            return Response.json({ error: e.error, error_description: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
          console.error(e);
          return Response.json({ error: "server_error", error_description: "Internal error" }, { status: 500 });
        }
      },
    },
  },
});
