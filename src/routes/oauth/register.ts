import { createFileRoute } from "@tanstack/react-router";
import * as ops from "@/lib/commons/ops";

// OAuth 2.0 dynamic client registration (RFC 7591). Public clients only:
// PKCE is required at the authorisation endpoint, so no secret is issued.
export const Route = createFileRoute("/oauth/register")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const raw = await request.json().catch(() => ({}));
          const parsed = ops.oauthRegisterSchema.safeParse(raw);
          if (!parsed.success)
            throw new ops.OauthError(
              400,
              "invalid_client_metadata",
              parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
            );
          return Response.json(await ops.registerOauthClient(parsed.data, ops.clientIpFromHeaders(request.headers)), { status: 201 });
        } catch (e) {
          if (e instanceof ops.ApiError) return Response.json({ error: "rate_limited", error_description: e.message }, { status: e.status });
          if (e instanceof ops.OauthError) return Response.json({ error: e.error, error_description: e.message }, { status: e.status });
          console.error(e);
          return Response.json({ error: "server_error", error_description: "Internal error" }, { status: 500 });
        }
      },
    },
  },
});
