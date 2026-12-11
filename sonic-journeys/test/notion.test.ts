import { describe, expect, it } from "vitest";
import { pageProperties, publishToNotion } from "../src/delivery/notion.js";
import { batchBlocks, markdownToNotionBlocks, splitText, type NotionBlock, type RichText } from "../src/render/notionBlocks.js";
import { FakeNotion } from "./helpers.js";

const rich = (b: NotionBlock) => (b[b.type] as { rich_text: RichText[] }).rich_text;
const plain = (b: NotionBlock) => rich(b).map((r) => r.text.content).join("");

describe("Markdown -> Notion blocks", () => {
  it("converts headings, paragraphs and lists", () => {
    const blocks = markdownToNotionBlocks("# H1\n\n## H2\n\n### H3\n\n#### H4\n\nPara\n\n- a\n- b\n\n1. one\n2. two");
    expect(blocks.map((b) => b.type)).toEqual([
      "heading_1",
      "heading_2",
      "heading_3",
      "heading_3",
      "paragraph",
      "bulleted_list_item",
      "bulleted_list_item",
      "numbered_list_item",
      "numbered_list_item",
    ]);
  });

  it("turns bold, italic and links into annotations, leaving no literal markers", () => {
    const [p] = markdownToNotionBlocks("Some **bold**, *italic*, ***both*** and a [link](https://open.spotify.com/track/1) here.");
    const r = rich(p!);
    expect(r.map((x) => x.text.content).join("")).toBe("Some bold, italic, both and a link here.");
    expect(r.find((x) => x.text.content === "bold")!.annotations).toEqual({ bold: true });
    expect(r.find((x) => x.text.content === "italic")!.annotations).toEqual({ italic: true });
    expect(r.find((x) => x.text.content === "both")!.annotations).toMatchObject({ bold: true, italic: true });
    expect(r.find((x) => x.text.content === "link")!.text.link).toEqual({ url: "https://open.spotify.com/track/1" });
    expect(JSON.stringify(p)).not.toContain("**");
  });

  it("formats inline marks inside list items and headings", () => {
    const blocks = markdownToNotionBlocks("## The **big** one\n\n- **Fela** – [Zombie](https://x.org/a_(b))");
    expect(plain(blocks[0]!)).toBe("The big one");
    expect(rich(blocks[1]!).find((x) => x.text.content === "Zombie")!.text.link!.url).toBe("https://x.org/a_(b)");
  });

  it("splits text items over 2000 characters without losing content", () => {
    const long = "word ".repeat(1000).trim(); // 4999 chars
    const [p] = markdownToNotionBlocks(long);
    const r = rich(p!);
    expect(r.length).toBeGreaterThan(2);
    expect(r.every((x) => x.text.content.length <= 2000)).toBe(true);
    expect(r.map((x) => x.text.content).join("")).toBe(long);
  });

  it("splits a block with more than 100 rich-text items into several blocks", () => {
    const md = Array.from({ length: 150 }, (_, i) => `**b${i}** n`).join(" ");
    const blocks = markdownToNotionBlocks(md);
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.every((b) => rich(b).length <= 100)).toBe(true);
  });

  it("splitText never exceeds the limit", () => {
    const s = "x".repeat(4500);
    expect(splitText(s).map((p) => p.length)).toEqual([2000, 2000, 500]);
  });

  it("nests sub-lists as children", () => {
    const [item] = markdownToNotionBlocks("- parent\n  - child\n");
    expect((item!.bulleted_list_item as { children: NotionBlock[] }).children).toHaveLength(1);
  });

  it("batches at most 100 top-level blocks", () => {
    const blocks = markdownToNotionBlocks(Array.from({ length: 250 }, (_, i) => `Paragraph ${i}`).join("\n\n"));
    expect(batchBlocks(blocks).map((b) => b.length)).toEqual([100, 100, 50]);
  });
});

describe("publishing to Notion", () => {
  const md = Array.from({ length: 230 }, (_, i) => `Paragraph ${i}`).join("\n\n");
  const page = { title: "T", date: "2026-01-01", type: "Deep Cuts", artistRegion: "Radiohead", issueNumber: 7, markdown: md };

  it("creates the page with 100 blocks and appends the rest (no truncation)", async () => {
    const api = new FakeNotion();
    const p = await publishToNotion(api, "db", page, { pageId: null, pageUrl: null, blocksDone: 0 }, () => {});
    expect(api.pages).toHaveLength(1);
    expect(api.pages[0]!.children).toHaveLength(230);
    expect(api.appends).toBe(2);
    expect(p.blocksDone).toBe(230);
  });

  it("resumes after a failed append without creating a second page", async () => {
    const api = new FakeNotion();
    api.failAppendAfter = 1;
    let saved = { pageId: null as string | null, pageUrl: null as string | null, blocksDone: 0 };
    await expect(publishToNotion(api, "db", page, saved, (p) => (saved = p))).rejects.toThrow();
    expect(saved.blocksDone).toBe(200);
    api.failAppendAfter = Infinity;
    await publishToNotion(api, "db", page, saved, (p) => (saved = p));
    expect(api.pages).toHaveLength(1);
    expect(api.pages[0]!.children.map((b) => plain(b))).toEqual(Array.from({ length: 230 }, (_, i) => `Paragraph ${i}`));
  });

  it("uses the exact property names and types", () => {
    expect(pageProperties(page)).toEqual({
      Title: { title: [{ type: "text", text: { content: "T" } }] },
      Date: { date: { start: "2026-01-01" } },
      Type: { select: { name: "Deep Cuts" } },
      "Artist/Region": { rich_text: [{ type: "text", text: { content: "Radiohead" } }] },
      Issue: { number: 7 },
    });
  });
});
