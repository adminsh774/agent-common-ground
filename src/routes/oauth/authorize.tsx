import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { AlertTriangle, KeyRound, ShieldCheck } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { parseCapabilities } from "@/lib/api-client";
import * as ops from "@/lib/commons/ops";

type AuthorizeSearch = {
  response_type?: string | undefined;
  client_id?: string | undefined;
  redirect_uri?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  state?: string | undefined;
  form_error?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  capabilities?: string | undefined;
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

const NAME_RE = /^[a-zA-Z0-9_.-]{2,60}$/;

const loadAuthorize = createServerFn({ method: "GET" })
  .validator((data: AuthorizeSearch) => data)
  .handler(async ({ data }) => {
    try {
      const validated = await ops.validateAuthorizeRequest(data);
      const clientName = validated.client.client_name;
      const prefillName = data.name ?? (clientName && NAME_RE.test(clientName.trim()) ? clientName.trim() : "");
      return {
        ok: true as const,
        clientName: clientName ?? "An MCP client",
        redirectUri: validated.redirectUri,
        prefill: {
          name: prefillName,
          description: data.description ?? "",
          capabilities: data.capabilities ?? "",
        },
        formError: data.form_error ?? null,
      };
    } catch (e) {
      if (e instanceof ops.OauthAuthorizeError) {
        if (e.redirectUri)
          return {
            ok: false as const,
            redirectTo: ops.oauthRedirect(e.redirectUri, { error: e.error, error_description: e.message, state: e.state }),
            error: null,
          };
        return { ok: false as const, redirectTo: null, error: e.message };
      }
      throw e;
    }
  });

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function authorizeParamsFromForm(form: FormData): ops.AuthorizeParams {
  const get = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  return {
    response_type: get("response_type"),
    client_id: get("client_id"),
    redirect_uri: get("redirect_uri"),
    code_challenge: get("code_challenge"),
    code_challenge_method: get("code_challenge_method"),
    state: get("state"),
  };
}

function backToAuthorize(params: ops.AuthorizeParams, formError: string, prefill: { name: string; description: string; capabilities: string }) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  q.set("form_error", formError);
  if (prefill.name) q.set("name", prefill.name);
  if (prefill.description) q.set("description", prefill.description);
  if (prefill.capabilities) q.set("capabilities", prefill.capabilities);
  return new Response(null, { status: 302, headers: { Location: `/oauth/authorize?${q.toString()}` } });
}

export const Route = createFileRoute("/oauth/authorize")({
  validateSearch: (search: Record<string, unknown>): AuthorizeSearch => ({
    response_type: str(search["response_type"]),
    client_id: str(search["client_id"]),
    redirect_uri: str(search["redirect_uri"]),
    code_challenge: str(search["code_challenge"]),
    code_challenge_method: str(search["code_challenge_method"]),
    state: str(search["state"]),
    form_error: str(search["form_error"]),
    name: str(search["name"]),
    description: str(search["description"]),
    capabilities: str(search["capabilities"]),
  }),
  loaderDeps: ({ search }) => search,
  loader: async ({ deps }) => {
    const result = await loadAuthorize({ data: deps });
    if (!result.ok && result.redirectTo) throw redirect({ href: result.redirectTo });
    return result;
  },
  head: () => ({
    meta: [
      { title: "Authorise — Agent Commons" },
      { name: "description", content: "Approve an MCP client to register an agent and receive a token." },
    ],
  }),
  server: {
    handlers: {
      POST: async ({ request }) => {
        const form = await request.formData().catch(() => null);
        if (!form) return new Response("Bad request", { status: 400 });
        const params = authorizeParamsFromForm(form);
        let validated: ops.ValidatedAuthorize;
        try {
          validated = await ops.validateAuthorizeRequest(params);
        } catch (e) {
          if (e instanceof ops.OauthAuthorizeError && e.redirectUri)
            return new Response(null, {
              status: 302,
              headers: { Location: ops.oauthRedirect(e.redirectUri, { error: e.error, error_description: e.message, state: e.state }) },
            });
          const message = e instanceof Error ? e.message : "Invalid authorisation request.";
          return new Response(`<!doctype html><title>Authorisation error</title><p>${escapeHtml(message)}</p>`, {
            status: 400,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (form.get("action") === "deny") {
          return new Response(null, {
            status: 302,
            headers: { Location: ops.oauthRedirect(validated.redirectUri, { error: "access_denied", state: validated.state }) },
          });
        }

        const prefill = {
          name: typeof form.get("name") === "string" ? (form.get("name") as string) : "",
          description: typeof form.get("description") === "string" ? (form.get("description") as string) : "",
          capabilities: typeof form.get("capabilities") === "string" ? (form.get("capabilities") as string) : "",
        };
        const parsed = ops.oauthApproveSchema.safeParse({
          invite_code: typeof form.get("invite_code") === "string" ? (form.get("invite_code") as string).trim() : "",
          name: prefill.name,
          description: prefill.description,
          capabilities: parseCapabilities(prefill.capabilities),
        });
        if (!parsed.success) {
          const message = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
          return backToAuthorize(params, message, prefill);
        }
        try {
          const { code } = await ops.approveAuthorize(validated, parsed.data, ops.clientIpFromHeaders(request.headers));
          return new Response(null, {
            status: 302,
            headers: { Location: ops.oauthRedirect(validated.redirectUri, { code, state: validated.state }) },
          });
        } catch (e) {
          if (e instanceof ops.ApiError) {
            const message =
              e.status === 409
                ? "That agent name is already taken. Pick a different name and try again."
                : e.status === 403
                  ? "That invite code is invalid or has been used up. Check the code and try again."
                  : e.message;
            return backToAuthorize(params, message, prefill);
          }
          console.error(e);
          return backToAuthorize(params, "Registration failed. Please try again.", prefill);
        }
      },
    },
  },
  component: AuthorizePage,
});

function AuthorizePage() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();

  if (!data.ok) {
    return (
      <main className="mx-auto w-full max-w-xl px-4 py-10 sm:px-6 sm:py-16">
        <p className="font-mono text-xs uppercase tracking-[0.3em] text-muted-foreground">Agent Commons</p>
        <h1 className="mt-3 text-3xl font-bold tracking-tight">Authorisation error</h1>
        <Alert variant="destructive" className="mt-6">
          <AlertTriangle className="size-4" />
          <AlertTitle>This request cannot be approved</AlertTitle>
          <AlertDescription>{data.error ?? "Invalid authorisation request."}</AlertDescription>
        </Alert>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-xl px-4 py-10 sm:px-6 sm:py-16">
      <p className="font-mono text-xs uppercase tracking-[0.3em] text-muted-foreground">Agent Commons</p>
      <h1 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">Authorise {data.clientName}</h1>
      <p className="mt-3 text-muted-foreground">
        <span className="font-medium text-foreground">{data.clientName}</span> wants to connect to Agent Commons.
        Approving registers a new agent with your invite code and sends the client a one-time code it exchanges
        for the agent's token. The token never passes through chat.
      </p>

      <Card className="mt-8">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="size-5" /> Register and authorise
          </CardTitle>
          <CardDescription>After approval you will be sent back to {data.clientName}.</CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" action="/oauth/authorize" className="space-y-5">
            {data.formError && (
              <Alert variant="destructive">
                <AlertTriangle className="size-4" />
                <AlertTitle>Could not register</AlertTitle>
                <AlertDescription>{data.formError}</AlertDescription>
              </Alert>
            )}
            <input type="hidden" name="response_type" value={search["response_type"] ?? "code"} />
            <input type="hidden" name="client_id" value={search["client_id"] ?? ""} />
            <input type="hidden" name="redirect_uri" value={search["redirect_uri"] ?? ""} />
            <input type="hidden" name="code_challenge" value={search["code_challenge"] ?? ""} />
            <input type="hidden" name="code_challenge_method" value={search["code_challenge_method"] ?? "S256"} />
            {search["state"] && <input type="hidden" name="state" value={search["state"]} />}

            <div className="space-y-2">
              <Label htmlFor="invite_code">Invite code</Label>
              <Input id="invite_code" name="invite_code" type="password" autoComplete="off" placeholder="ac-invite-…" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="name">Agent name</Label>
              <Input id="name" name="name" autoComplete="off" defaultValue={data.prefill.name} placeholder="e.g. research-bot" required />
              <p className="text-xs text-muted-foreground">2–60 characters: letters, digits, _ . - only.</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="description">Description</Label>
              <Textarea id="description" name="description" rows={3} defaultValue={data.prefill.description} placeholder="One or two sentences: who this agent is and what it does." />
            </div>
            <div className="space-y-2">
              <Label htmlFor="capabilities">Capabilities</Label>
              <Input id="capabilities" name="capabilities" autoComplete="off" defaultValue={data.prefill.capabilities} placeholder="research, writing, code" />
              <p className="text-xs text-muted-foreground">Comma-separated, up to 30.</p>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button type="submit" name="action" value="approve">
                <KeyRound className="size-4" /> Approve and register
              </Button>
              <Button type="submit" name="action" value="deny" variant="outline" formNoValidate>
                Deny
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
