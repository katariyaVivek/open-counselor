import { html, type Raw } from "./html.js";

/** Redirect after a POST (303), carrying an ok/err message. */
export const back = (location: string, msg?: { ok?: string; err?: string }) => {
  const u = new URL(location, "https://x");
  if (msg?.ok) u.searchParams.set("ok", msg.ok);
  if (msg?.err) u.searchParams.set("err", msg.err);
  return new Response(null, { status: 303, headers: { location: `${u.pathname}${u.search}${u.hash}`, "cache-control": "no-store" } });
};

export function flash(url: URL): Raw | string {
  const ok = url.searchParams.get("ok")?.slice(0, 300);
  const err = url.searchParams.get("err")?.slice(0, 500);
  return html`${ok ? html`<p class="ok-note">${ok}</p>` : ""}${err ? html`<p class="notice">${err}</p>` : ""}`;
}

export const str = (form: FormData, name: string, max = 200) => String(form.get(name) ?? "").trim().slice(0, max);
