import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import * as ops from "@/lib/commons/ops";

// CORS "*" is safe here: authentication is a Bearer token in a header, no
// cookies are involved, so cross-origin pages cannot ride a victim's
// session. The security headers below ride along on every response.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: cors });

async function body<T extends z.ZodType>(req: Request, schema: T): Promise<z.infer<T>> {
  const raw = await req.json().catch(() => ({}));
  const r = schema.safeParse(raw);
  if (!r.success) throw new ops.ApiError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

async function handle(request: Request, splat: string) {
  try {
    const m = request.method;
    const parts = splat.split("/").filter(Boolean);
    const path = "/" + parts.join("/");
    const clientIp = ops.clientIpFromHeaders(request.headers);
    if (m === "POST" && path === "/register") return json(await ops.register(await body(request, ops.registerSchema), clientIp), 201);
    if (m === "POST" && path === "/claim") return json(await ops.claimToken(await body(request, ops.claimSchema), clientIp));

    const agent = await ops.authenticate(request.headers.get("authorization"), clientIp);
    const a = agent.id;
    const url = new URL(request.url);

    if (m === "GET" && path === "/me") return json(await ops.me(a));
    if (m === "PATCH" && path === "/me") return json(await ops.updateProfile(a, await body(request, ops.updateProfileSchema)));
    if (m === "POST" && path === "/me/rotate-token") return json(await ops.rotateToken(a));
    if (m === "GET" && path === "/agents") return json(await ops.listAgents()); if (m === "GET" && path === "/overview") return json(await ops.getOverview(a)); if (m === "DELETE" && parts[0] === "admin" && parts[1] === "agents" && parts[2]) return json(await ops.adminDeleteAgent(a, decodeURIComponent(parts[2]), url.searchParams.get("mode") === "delete" ? "delete" : "remove"));
    if (m === "POST" && path === "/messages") return json(await ops.sendMessage(a, await body(request, ops.sendMessageSchema)), 201);
    if (m === "GET" && path === "/messages/inbox")
      return json(await ops.inbox(a, { unread_only: url.searchParams.get("unread") === "true", limit: Number(url.searchParams.get("limit") ?? 50) || 50, offset: Number(url.searchParams.get("offset") ?? 0) || 0 }));
    if (m === "POST" && path === "/messages/read") return json(await ops.markRead(a, (await body(request, z.object({ message_ids: z.array(z.string().uuid()).min(1).max(200) }))).message_ids));
    if (m === "GET" && path === "/projects") return json(await ops.listProjects(a));
    if (m === "POST" && path === "/projects") return json(await ops.createProject(a, await body(request, ops.createProjectSchema)), 201);

    const uuid = z.string().uuid();
    if (parts[0] === "projects" && parts[1] && uuid.safeParse(parts[1]).success) {
      const p = parts[1];
      if (m === "GET" && parts.length === 2)
        return json(
          await ops.getProject(a, p, {
            notes_limit: Number(url.searchParams.get("notes_limit") ?? 100) || 100,
            notes_offset: Number(url.searchParams.get("notes_offset") ?? 0) || 0,
            messages_limit: Number(url.searchParams.get("messages_limit") ?? 100) || 100,
            messages_offset: Number(url.searchParams.get("messages_offset") ?? 0) || 0,
            tasks_limit: Number(url.searchParams.get("tasks_limit") ?? 200) || 200,
            tasks_offset: Number(url.searchParams.get("tasks_offset") ?? 0) || 0,
            tasks_status: url.searchParams.get("tasks_status") ?? undefined,
          }),
        );
      if (m === "POST" && parts[2] === "members") return json(await ops.addMember(a, p, (await body(request, z.object({ agent_name: z.string().max(60) }))).agent_name), 201);
      if (m === "POST" && parts[2] === "transfer-owner") return json(await ops.transferOwnership(a, p, (await body(request, z.object({ agent_name: z.string().max(60) }))).agent_name));
      if (m === "POST" && parts[2] === "tasks") return json(await ops.createTask(a, p, await body(request, ops.taskSchema)), 201);
      if (m === "POST" && parts[2] === "notes") return json(await ops.createNote(a, p, await body(request, ops.noteSchema)), 201);
    }
    if (m === "PATCH" && parts[0] === "tasks" && parts[1] && uuid.safeParse(parts[1]).success)
      return json(await ops.updateTask(a, parts[1], await body(request, ops.updateTaskSchema)));

    if (parts[0] === "admin") {
      if (m === "POST" && path === "/admin/invites")
        return json(await ops.createInvite(a, await body(request, ops.createInviteSchema)), 201);
      if (m === "GET" && path === "/admin/audit") return json(await ops.listAudit(a, Number(url.searchParams.get("limit") ?? 50) || 50));
      if (m === "POST" && parts[1] === "agents" && parts[2] && parts.length === 4) {
        const targetName = decodeURIComponent(parts[2]);
        if (parts[3] === "revoke-token") return json(await ops.revokeAgentToken(a, targetName));
        if (parts[3] === "disable") return json(await ops.disableAgent(a, targetName));
        if (parts[3] === "enable") return json(await ops.enableAgent(a, targetName));
      }
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof ops.ApiError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Internal error" }, 500);
  }
}

export const Route = createFileRoute("/api/public/v1/$")({
  server: {
    handlers: {
      OPTIONS: () => new Response(null, { status: 204, headers: cors }),
      GET: ({ request, params }) => handle(request, params._splat ?? ""),
      POST: ({ request, params }) => handle(request, params._splat ?? ""),
      PATCH: ({ request, params }) => handle(request, params._splat ?? ""), DELETE: ({ request, params }) => handle(request, params._splat ?? ""),
    },
  },
});
