import { Lexer, type Token, type Tokens } from "marked";

export const RICH_TEXT_MAX = 2000;
export const RICH_TEXT_ITEMS_MAX = 100;
export const CHILDREN_MAX = 100;

export interface RichText {
  type: "text";
  text: { content: string; link?: { url: string } | null };
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean };
}

export type NotionBlock = { object: "block"; type: string } & Record<string, unknown>;

interface Marks {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  code?: boolean;
  link?: string;
}

/** Split text into pieces of at most `max` chars, preferring whitespace boundaries. */
export function splitText(s: string, max = RICH_TEXT_MAX): string[] {
  if (s.length <= max) return [s];
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    // Avoid cutting a surrogate pair in half.
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function makeRich(content: string, m: Marks): RichText[] {
  if (!content) return [];
  const annotations: RichText["annotations"] = {};
  if (m.bold) annotations.bold = true;
  if (m.italic) annotations.italic = true;
  if (m.strikethrough) annotations.strikethrough = true;
  if (m.code) annotations.code = true;
  const validLink = m.link && /^https?:\/\//i.test(m.link) && m.link.length <= RICH_TEXT_MAX ? m.link : undefined;
  return splitText(content).map((piece) => ({
    type: "text",
    text: validLink ? { content: piece, link: { url: validLink } } : { content: piece },
    ...(Object.keys(annotations).length ? { annotations } : {}),
  }));
}

function inline(tokens: Token[] | undefined, m: Marks = {}): RichText[] {
  const out: RichText[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "strong":
        out.push(...inline((t as Tokens.Strong).tokens, { ...m, bold: true }));
        break;
      case "em":
        out.push(...inline((t as Tokens.Em).tokens, { ...m, italic: true }));
        break;
      case "del":
        out.push(...inline((t as Tokens.Del).tokens, { ...m, strikethrough: true }));
        break;
      case "link":
        out.push(...inline((t as Tokens.Link).tokens, { ...m, link: (t as Tokens.Link).href }));
        break;
      case "codespan":
        out.push(...makeRich(decodeEntities((t as Tokens.Codespan).text), { ...m, code: true }));
        break;
      case "br":
        out.push(...makeRich("\n", m));
        break;
      case "image": {
        const img = t as Tokens.Image;
        out.push(...makeRich(img.text || img.href, { ...m, link: img.href }));
        break;
      }
      case "text": {
        const tt = t as Tokens.Text;
        if (tt.tokens?.length) out.push(...inline(tt.tokens, m));
        else out.push(...makeRich(decodeEntities(tt.text), m));
        break;
      }
      case "escape":
        out.push(...makeRich((t as Tokens.Escape).text, m));
        break;
      case "html":
        out.push(...makeRich((t as Tokens.HTML).text.replace(/<[^>]+>/g, ""), m));
        break;
      default:
        if ("text" in t && typeof t.text === "string") out.push(...makeRich(decodeEntities(t.text), m));
    }
  }
  return out;
}

/** One logical block, split into several when its rich_text has more than 100 items. */
function textBlocks(type: string, rich: RichText[], extra: Record<string, unknown> = {}): NotionBlock[] {
  if (rich.length === 0) return [];
  const blocks: NotionBlock[] = [];
  for (let i = 0; i < rich.length; i += RICH_TEXT_ITEMS_MAX) {
    blocks.push({ object: "block", type, [type]: { rich_text: rich.slice(i, i + RICH_TEXT_ITEMS_MAX), ...extra } });
  }
  return blocks;
}

function listBlocks(list: Tokens.List, depth: number): NotionBlock[] {
  const type = list.ordered ? "numbered_list_item" : "bulleted_list_item";
  const out: NotionBlock[] = [];
  for (const item of list.items) {
    const rich: RichText[] = [];
    const nested: NotionBlock[] = [];
    for (const t of item.tokens) {
      if (t.type === "list") nested.push(...listBlocks(t as Tokens.List, depth + 1));
      else if (t.type === "text" || t.type === "paragraph") {
        if (rich.length) rich.push(...makeRich("\n", {}));
        rich.push(...inline((t as Tokens.Text).tokens ?? [t]));
      } else nested.push(...blocksFromTokens([t], depth + 1));
    }
    const blocks = textBlocks(type, rich.length ? rich : makeRich(" ", {}));
    // Notion accepts two levels of nesting per request: deeper items are flattened.
    if (nested.length && depth === 0) {
      const last = blocks[blocks.length - 1]!;
      (last[type] as Record<string, unknown>).children = nested;
      out.push(...blocks);
    } else out.push(...blocks, ...nested);
  }
  return out;
}

function blocksFromTokens(tokens: Token[], depth = 0): NotionBlock[] {
  const out: NotionBlock[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case "heading": {
        const h = t as Tokens.Heading;
        const level = Math.min(Math.max(h.depth, 1), 3);
        out.push(...textBlocks(`heading_${level}`, inline(h.tokens)));
        break;
      }
      case "paragraph":
        out.push(...textBlocks("paragraph", inline((t as Tokens.Paragraph).tokens)));
        break;
      case "text":
        out.push(...textBlocks("paragraph", inline((t as Tokens.Text).tokens ?? [t])));
        break;
      case "list":
        out.push(...listBlocks(t as Tokens.List, depth));
        break;
      case "blockquote": {
        const inner = blocksFromTokens((t as Tokens.Blockquote).tokens, depth + 1);
        const rich: RichText[] = [];
        for (const b of inner) {
          const rt = (b[b.type] as { rich_text?: RichText[] }).rich_text ?? [];
          if (rich.length) rich.push(...makeRich("\n", {}));
          rich.push(...rt);
        }
        out.push(...textBlocks("quote", rich));
        break;
      }
      case "code":
        out.push(...textBlocks("code", makeRich((t as Tokens.Code).text, {}), { language: "plain text" }));
        break;
      case "hr":
        out.push({ object: "block", type: "divider", divider: {} });
        break;
      case "table": {
        const tb = t as Tokens.Table;
        const row = (cells: Tokens.TableCell[]) => cells.flatMap((c, i) => [...(i ? makeRich(" | ", {}) : []), ...inline(c.tokens)]);
        out.push(...textBlocks("paragraph", row(tb.header).map((r) => ({ ...r, annotations: { ...r.annotations, bold: true } }))));
        for (const r of tb.rows) out.push(...textBlocks("paragraph", row(r)));
        break;
      }
      case "html": {
        const text = (t as Tokens.HTML).text.replace(/<[^>]+>/g, "").trim();
        if (text) out.push(...textBlocks("paragraph", makeRich(text, {})));
        break;
      }
      case "space":
        break;
      default:
        if ("text" in t && typeof t.text === "string" && t.text.trim()) out.push(...textBlocks("paragraph", makeRich(t.text, {})));
    }
  }
  return out;
}

export function markdownToNotionBlocks(md: string): NotionBlock[] {
  return blocksFromTokens(new Lexer({ gfm: true }).lex(md));
}

function countBlocks(b: NotionBlock): number {
  const children = (b[b.type] as { children?: NotionBlock[] } | undefined)?.children ?? [];
  return 1 + children.reduce((n, c) => n + countBlocks(c), 0);
}

/** Batches of at most 100 top-level blocks and at most 1000 blocks including children. */
export function batchBlocks(blocks: NotionBlock[], maxTop = CHILDREN_MAX, maxTotal = 1000): NotionBlock[][] {
  const batches: NotionBlock[][] = [];
  let cur: NotionBlock[] = [];
  let total = 0;
  for (const b of blocks) {
    const n = countBlocks(b);
    if (cur.length && (cur.length >= maxTop || total + n > maxTotal)) {
      batches.push(cur);
      cur = [];
      total = 0;
    }
    cur.push(b);
    total += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
