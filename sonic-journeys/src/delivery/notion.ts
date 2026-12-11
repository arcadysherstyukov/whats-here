import { requestJson } from "../util/http.js";
import { batchBlocks, markdownToNotionBlocks, splitText, type NotionBlock } from "../render/notionBlocks.js";

export interface NotionApi {
  createPage(databaseId: string, properties: Record<string, unknown>, children: NotionBlock[]): Promise<{ id: string; url: string }>;
  appendBlocks(blockId: string, children: NotionBlock[]): Promise<void>;
  archivePage(pageId: string): Promise<void>;
  retrieveDatabase(databaseId: string): Promise<{ properties: Record<string, { type: string }> }>;
}

export class NotionClient implements NotionApi {
  constructor(
    private readonly token: string,
    private readonly version: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private req<T>(path: string, method: string, body?: unknown): Promise<T> {
    return requestJson<T>(
      `https://api.notion.com/v1${path}`,
      {
        method,
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": this.version, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { service: "Notion", fetchImpl: this.fetchImpl },
    );
  }

  async createPage(databaseId: string, properties: Record<string, unknown>, children: NotionBlock[]) {
    const r = await this.req<{ id: string; url: string }>("/pages", "POST", { parent: { database_id: databaseId }, properties, children });
    return { id: r.id, url: r.url };
  }

  async appendBlocks(blockId: string, children: NotionBlock[]) {
    await this.req(`/blocks/${blockId}/children`, "PATCH", { children });
  }

  async archivePage(pageId: string) {
    await this.req(`/pages/${pageId}`, "PATCH", { archived: true });
  }

  retrieveDatabase(databaseId: string) {
    return this.req<{ properties: Record<string, { type: string }> }>(`/databases/${databaseId}`, "GET");
  }
}

export interface NotionPageInput {
  title: string;
  date: string;
  type: string;
  artistRegion: string;
  issueNumber?: number;
  markdown: string;
}

function rt(content: string) {
  return splitText(content).map((c) => ({ type: "text", text: { content: c } }));
}

export function pageProperties(p: NotionPageInput): Record<string, unknown> {
  const props: Record<string, unknown> = {
    Title: { title: rt(p.title.slice(0, 2000)) },
    Date: { date: { start: p.date } },
    Type: { select: { name: p.type } },
    "Artist/Region": { rich_text: rt(p.artistRegion || "") },
  };
  if (p.issueNumber !== undefined) props.Issue = { number: p.issueNumber };
  return props;
}

export interface NotionProgress {
  pageId: string | null;
  pageUrl: string | null;
  blocksDone: number;
}

/**
 * Create the page with the first batch of blocks, then append the rest in batches.
 * `save` is called after every successful request, so a retry resumes where it stopped
 * instead of creating a second page or truncating the article.
 */
export async function publishToNotion(
  api: NotionApi,
  databaseId: string,
  page: NotionPageInput,
  progress: NotionProgress,
  save: (p: NotionProgress) => void,
): Promise<NotionProgress> {
  const blocks = markdownToNotionBlocks(page.markdown);
  const p = { ...progress };
  if (!p.pageId) {
    const [first = []] = batchBlocks(blocks);
    const created = await api.createPage(databaseId, pageProperties(page), first);
    p.pageId = created.id;
    p.pageUrl = created.url;
    p.blocksDone = first.length;
    save(p);
  }
  for (const batch of batchBlocks(blocks.slice(p.blocksDone))) {
    await api.appendBlocks(p.pageId, batch);
    p.blocksDone += batch.length;
    save(p);
  }
  return p;
}

const EXPECTED: Record<string, string> = { Title: "title", Date: "date", Type: "select", "Artist/Region": "rich_text", Issue: "number" };

/** `notion check`: verify the schema, then create and archive a test page. */
export async function notionCheck(api: NotionApi, databaseId: string): Promise<string[]> {
  const report: string[] = [];
  const db = await api.retrieveDatabase(databaseId);
  for (const [name, type] of Object.entries(EXPECTED)) {
    const actual = db.properties[name]?.type;
    report.push(actual === type ? `ok   property "${name}" (${type})` : `FAIL property "${name}": expected ${type}, found ${actual ?? "missing"}`);
  }
  const long = "This paragraph is deliberately longer than Notion's 2000-character limit for one text item. ".repeat(30);
  const md = `## Connection test\n\nCreated by **sonic-journeys notion check**, with a [link](https://example.com).\n\n${long}\n\n${Array.from({ length: 120 }, (_, i) => `- item ${i + 1}`).join("\n")}`;
  const p = await publishToNotion(
    api,
    databaseId,
    { title: "Sonic Journeys connection test", date: new Date().toISOString().slice(0, 10), type: "Sonic Journeys", artistRegion: "Test", issueNumber: 0, markdown: md },
    { pageId: null, pageUrl: null, blocksDone: 0 },
    () => {},
  );
  report.push(`ok   created test page with ${p.blocksDone} blocks (2000-char split and >100-block append exercised)`);
  await api.archivePage(p.pageId!);
  report.push("ok   archived the test page");
  return report;
}
