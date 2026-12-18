import type { ServerResponse } from "node:http";

/**
 * The shell every sign-in page shares, the CLI's (ID, CAPTCHA, SMS) and the MCP front's, so the flow reads
 * as one product. No web fonts or images: the pages' CSP allows inline styles only.
 */
const PAGE_STYLE = `:root{color-scheme:light dark;--paper:#f3f6f5;--surface:#fff;--ink:#14201b;--muted:#56665f;--line:#d3ddd8;--pine:#0b6e4f;--on-pine:#fff;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--paper:#0e1412;--surface:#151d1a;--ink:#e3ebe7;--muted:#98a9a1;--line:#2a3731;--pine:#4cc493;--on-pine:#062219;--err:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;padding:clamp(1.5rem,8vh,5rem) 1rem 2rem}
main{max-width:34rem;margin:0 auto}
h1{font:600 1.75rem/1.2 ui-rounded,system-ui,sans-serif;letter-spacing:-.01em;margin:0 0 .5rem}
h2{font:600 1.125rem/1.3 ui-rounded,system-ui,sans-serif;margin:0}
p{margin:0 0 1rem}
.lede{color:var(--muted);margin-bottom:1.5rem}
form{margin:0}
label{display:block;font-weight:600;margin-bottom:1rem}
label input{display:block;width:100%;margin-top:.35rem;padding:.7rem .8rem;font:inherit;font-weight:400;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:10px}
button,.button{display:inline-block;font:600 1rem/1.2 system-ui,sans-serif;padding:.8rem 1.15rem;border:0;border-radius:10px;background:var(--pine);color:var(--on-pine);cursor:pointer;text-decoration:none;text-align:center}
button.quiet{background:none;color:var(--muted);font-weight:400;padding:.25rem 0;text-decoration:underline;text-underline-offset:3px}
button:disabled,form[data-sent] button{opacity:.6;cursor:default;pointer-events:none}
:focus-visible{outline:2px solid var(--pine);outline-offset:2px}
a{color:inherit}
.err{color:var(--err);font-weight:600}
.note{font-size:.875rem;color:var(--muted);margin-top:1rem}
@media (max-width:30rem){button:not(.quiet),.button{display:block;width:100%}}`;


export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function layout(title: string, body: string, opts: { css?: string; refreshSeconds?: number; script?: string } = {}): string {
  const refresh = opts.refreshSeconds ? `<meta http-equiv="refresh" content="${opts.refreshSeconds}"/>` : "";
  const script = opts.script ? `<script>${opts.script}</script>` : "";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${refresh}<title>${escapeHtml(title)}</title><style>${PAGE_STYLE}${opts.css ?? ""}</style></head>
<body><main>${body}</main>${script}</body></html>`;
}

export const csrfField = (csrf: string): string => `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}"/>`;

export const errorBlock = (error?: string): string => (error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : "");

/** PRG: POST → 303 → GET so Refresh/double-Continue cannot replay the POST. */
export function redirectSeeOther(res: ServerResponse, location = "./"): void {
  res.writeHead(303, {
    location,
    "cache-control": "no-store",
    "content-type": "text/plain; charset=utf-8",
  });
  res.end("Redirecting…\n");
}
