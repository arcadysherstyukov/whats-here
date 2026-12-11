import { Marked } from "marked";
import sanitizeHtml from "sanitize-html";
import { STYLES, type IssueType, type TypeStyle } from "../types.js";

const marked = new Marked({ gfm: true, breaks: false, async: false });

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: ["h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "strong", "b", "em", "i", "del", "s", "a", "ul", "ol", "li", "blockquote", "code", "pre", "table", "thead", "tbody", "tr", "th", "td"],
  allowedAttributes: { a: ["href", "title"] },
  allowedSchemes: ["https", "http", "mailto"],
  transformTags: {
    a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" } }),
  },
};

/** Markdown -> sanitized HTML (no inline styles). Used by the web app. */
export function markdownToSafeHtml(md: string): string {
  const raw = marked.parse(md) as string;
  return sanitizeHtml(raw, { ...SANITIZE, allowedAttributes: { a: ["href", "title", "target", "rel"] } });
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline styles per tag, since many mail clients ignore <style>. */
function inlineStyles(html: string, accent: string): string {
  const styles: Record<string, string> = {
    h1: "font-size:24px;line-height:1.3;margin:24px 0 8px;color:#111;",
    h2: "font-size:20px;line-height:1.3;margin:24px 0 8px;color:#111;",
    h3: "font-size:17px;line-height:1.3;margin:20px 0 6px;color:#111;",
    p: "margin:0 0 14px;",
    ul: "margin:0 0 14px;padding-left:22px;",
    ol: "margin:0 0 14px;padding-left:22px;",
    li: "margin:0 0 6px;",
    blockquote: `margin:0 0 14px;padding:4px 0 4px 14px;border-left:3px solid ${accent};color:#555;`,
    a: `color:${accent};text-decoration:underline;`,
    hr: "border:0;border-top:1px solid #e5e5e5;margin:20px 0;",
    code: "font-family:Menlo,Consolas,monospace;font-size:14px;background:#f3f3f3;padding:1px 4px;border-radius:3px;",
  };
  return html.replace(/<(h1|h2|h3|p|ul|ol|li|blockquote|a|hr|code)(\s[^>]*)?>/g, (_m, tag: string, attrs = "") => `<${tag}${attrs} style="${styles[tag]}">`);
}

export interface EmailParts {
  type: IssueType;
  title: string;
  markdown: string;
  meta?: string; // e.g. "Issue #12 · 11 December 2026"
  preface?: string; // e.g. the original Todoist prompt for Claudio Says
  links?: { label: string; url: string }[];
  /** Override the per-type header (used for error reports). */
  style?: TypeStyle & { label: string };
}

export function renderEmail(p: EmailParts): { html: string; text: string } {
  const style = p.style ?? STYLES[p.type];
  const label = p.style?.label ?? p.type;
  const body = inlineStyles(sanitizeHtml(marked.parse(p.markdown) as string, SANITIZE), style.color);
  const preface = p.preface
    ? `<div style="margin:0 0 18px;padding:12px 14px;background:#f4f6f8;border-radius:8px;color:#333;font-size:15px;"><strong>Your prompt:</strong> ${esc(p.preface)}</div>`
    : "";
  const links = (p.links ?? [])
    .map((l) => `<a href="${esc(l.url)}" style="color:${style.color};margin-right:16px;">${esc(l.label)}</a>`)
    .join("");
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(p.title)}</title></head>
<body style="margin:0;padding:0;background:#f2f2f2;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td style="background:${style.color};padding:24px 28px;color:#ffffff;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<div style="font-size:28px;line-height:1;">${style.emoji}</div>
<div style="font-size:13px;letter-spacing:.06em;text-transform:uppercase;opacity:.9;margin-top:10px;">${esc(label)} · ${esc(style.subtitle)}</div>
<div style="font-size:24px;font-weight:700;line-height:1.25;margin-top:6px;">${esc(p.title)}</div>
${p.meta ? `<div style="font-size:13px;opacity:.85;margin-top:6px;">${esc(p.meta)}</div>` : ""}
</td></tr>
<tr><td style="padding:24px 28px;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:1.6;color:#222;">
${preface}${body}
${links ? `<div style="margin-top:20px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;">${links}</div>` : ""}
</td></tr>
</table></td></tr></table></body></html>`;
  const text = `${label}: ${p.title}\n${p.meta ?? ""}\n\n${p.preface ? `Your prompt: ${p.preface}\n\n` : ""}${p.markdown}`;
  return { html, text };
}
