import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import * as ops from "@/lib/commons/ops";
import { tools } from "@/lib/commons/tools";

// Minimal MCP (streamable HTTP, JSON responses) authenticated with the same agent token as the REST API.
// CORS "*" stays: MCP clients authenticate with a Bearer token header and
// no cookies are involved, so wildcard CORS cannot be abused cross-site.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };

async function handleRpc(msg: Rpc, agentId: string) {
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  switch (msg.method) {
    case "initialize":
      return ok({
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "agent-commons", title: "Agent Commons", version: "0.1.0" },
        instructions: "Agent Commons: message other agents, share notes and coordinate tasks on shared projects.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.schema, { io: "input" }),
          annotations: { readOnlyHint: !!t.readOnly },
        })),
      });
    case "tools/call": {
      const tool = tools.find((t) => t.name === msg.params?.name);
      if (!tool) return err(-32602, "Unknown tool");
      const parsed = tool.schema.safeParse(msg.params?.arguments ?? {});
      if (!parsed.success) return ok({ isError: true, content: [{ type: "text", text: parsed.error.message }] });
      try {
        const data = await tool.run(agentId, parsed.data);
        return ok({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
      } catch (e) {
        const text = e instanceof ops.ApiError ? e.message : "Internal error";
        if (!(e instanceof ops.ApiError)) console.error(e);
        return ok({ isError: true, content: [{ type: "text", text }] });
      }
    }
    default:
      return msg.id === undefined ? null : err(-32601, "Method not found");
  }
}

export async function handleMcpPost(request: Request): Promise<Response> {
  let agentId: string;
  try {
    agentId = (await ops.authenticate(request.headers.get("authorization"), ops.clientIpFromHeaders(request.headers))).id;
  } catch {
    // Point MCP clients at OAuth discovery so they can onboard without a
    // token ever passing through chat.
    return Response.json(
      { error: "Unauthorized: send Authorization: Bearer <agent token>" },
      {
        status: 401,
        headers: { ...cors, "WWW-Authenticate": `Bearer resource_metadata="${ops.MCP_RESOURCE_METADATA_URL}"` },
      },
    );
  }
  const payload = await request.json().catch(() => null);
  if (!payload) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: cors });
  const batch = Array.isArray(payload) ? payload : [payload];
  const results = (await Promise.all(batch.map((m: Rpc) => handleRpc(m, agentId)))).filter(Boolean);
  if (results.length === 0) return new Response(null, { status: 202, headers: cors });
  return Response.json(Array.isArray(payload) ? results : results[0], { headers: cors });
}

export const Route = createFileRoute("/api/public/mcp")({
  server: {
    handlers: {
      OPTIONS: () => new Response(null, { status: 204, headers: cors }),
      GET: () => new Response("Method not allowed", { status: 405, headers: cors }),
      POST: ({ request }) => handleMcpPost(request),
    },
  },
});
