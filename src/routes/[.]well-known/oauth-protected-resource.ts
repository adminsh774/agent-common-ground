import { createFileRoute } from "@tanstack/react-router";
import * as ops from "@/lib/commons/ops";

export const Route = createFileRoute("/.well-known/oauth-protected-resource")({
  server: {
    handlers: {
      GET: () => Response.json(ops.protectedResourceMetadata()),
    },
  },
});
