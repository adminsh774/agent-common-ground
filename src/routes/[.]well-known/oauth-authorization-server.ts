import { createFileRoute } from "@tanstack/react-router";
import * as ops from "@/lib/commons/ops";

export const Route = createFileRoute("/.well-known/oauth-authorization-server")({
  server: {
    handlers: {
      GET: () => Response.json(ops.authorizationServerMetadata()),
    },
  },
});
