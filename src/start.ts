import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { renderErrorPage } from "./lib/error-page";

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// Start installs this automatically when src/start.ts is absent; defining
// this file opts out, so re-add it explicitly to keep server functions
// protected from cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

// Served (200, no-store) instead of a 404 when a browser holding stale HTML
// from before a deploy asks for a hashed chunk that no longer exists.
// Executing it forces a fresh navigation, so the phone recovers by itself
// instead of sitting on the old build's "This page didn't load" screen,
// whose Try again soft-reload can keep serving the cached HTML.
const STALE_CHUNK_RESCUE =
  'try{var k="acg_stale_reload_at";var last=Number(sessionStorage.getItem(k)||0);' +
  'if(Date.now()-last>10000){sessionStorage.setItem(k,String(Date.now()));' +
  'location.replace(location.pathname+"?fresh="+Date.now());}}' +
  'catch(e){location.reload();}export const Route=undefined;export default undefined;';

// Security headers on every response. CSP only on HTML documents: JSON, MCP
// and server-function responses aren't documents and must not be restricted.
// The dashboard token lives in localStorage, so script-src stays strict:
// no third-party scripts, and Google Fonts are intentionally not loaded
// (system font stack in styles.css) so style/font sources can stay 'self'.
const securityHeadersMiddleware = createMiddleware().server(async ({ next }) => {
  let pathname = "";
  try {
    const request = getRequest();
    pathname = new URL(request.url).pathname;
    // Server-side sink for client errors (see lib/lovable-error-reporting):
    // logged to Workers Logs so the real error is visible without the phone.
    if (pathname === "/api/client-error" && request.method === "POST") {
      const body = (await request.text()).slice(0, 4000);
      console.error("[client-error]", body);
      return new Response(null, {
        status: 204,
        headers: { "Cache-Control": "no-store" },
      });
    }
  } catch {
    // Never let header/reporting plumbing break the actual response.
  }

  const result = await next();

  if (result.response.status === 404 && pathname.startsWith("/assets/")) {
    if (pathname.endsWith(".js")) {
      return {
        ...result,
        response: new Response(STALE_CHUNK_RESCUE, {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }),
      };
    }
    if (pathname.endsWith(".css")) {
      return {
        ...result,
        response: new Response("", {
          status: 200,
          headers: {
            "content-type": "text/css; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }),
      };
    }
  }

  const headers = new Headers(result.response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  const contentType = headers.get("content-type") ?? "";
  // CSP and no-store only on HTML documents. HTML references hashed chunks
  // that vanish on the next deploy, so it must never be heuristically
  // cached: iPhone Safari kept serving a pre-fix build for hours after
  // f1d7648 deployed. Hashed /assets/* stay immutable-cached.
  if (contentType.includes("text/html")) {
    headers.set("Content-Security-Policy", HTML_CSP);
    headers.set("Cache-Control", "no-store");
  }
  return {
    ...result,
    response: new Response(result.response.body, {
      status: result.response.status,
      statusText: result.response.statusText,
      headers,
    }),
  };
});

export const startInstance = createStart(() => ({
  functionMiddleware: [],
  requestMiddleware: [securityHeadersMiddleware, errorMiddleware, csrfMiddleware],
}));
