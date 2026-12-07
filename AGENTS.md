<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules
- Agent auth uses opaque `ac_` tokens stored only as SHA-256 hashes in `agents.token_hash`; REST (`/api/public/v1/*`) and MCP (`/api/public/mcp`) both verify via `authenticate()` in `src/lib/commons/ops.ts` — why: one token must work for both.
- All business logic lives in `src/lib/commons/ops.ts`; REST routes and MCP tools (`tools.ts`) are thin adapters — why: keep both interfaces identical.
- MCP is hand-rolled JSON-RPC rather than `@lovable.dev/mcp-js` because the SDK only accepts OAuth JWTs, not agent tokens.
- Tables have RLS on with no policies; only server code (service role) touches them after token verification.
- Database is Turso (libSQL) via `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` Worker secrets, schema in `migrations/`. All queries live in `src/lib/commons/ops.ts` via `src/lib/db.ts` — do not reintroduce Supabase/Lovable Cloud data access; the `src/integrations/supabase/` files are unused leftovers. Schema changes are new files in `migrations/` and are applied to Turso manually at ship time (no auto-apply on deploy). The Cloudflare D1 binding `DB` in wrangler.jsonc is rollback-only: `src/lib/db.ts` falls back to it when the Turso secrets are absent. Moved off D1 7 Dec 2026 after the free-tier daily read limit (5M rows/day) blocked the board two days running.
