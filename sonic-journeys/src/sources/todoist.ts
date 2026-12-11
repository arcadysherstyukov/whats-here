import { requestJson } from "../util/http.js";

export interface TodoistTask {
  id: string;
  content: string;
  description?: string;
  due?: { date?: string; is_recurring?: boolean } | null;
}

export interface TodoistApi {
  openTasks(projectId: string): Promise<TodoistTask[]>;
  closeTask(id: string): Promise<void>;
}

/**
 * Todoist unified API v1 (https://api.todoist.com/api/v1), which replaces REST v2 and Sync v9.
 * List endpoints are cursor-paginated: { results, next_cursor }.
 */
export class TodoistClient implements TodoistApi {
  private readonly base = "https://api.todoist.com/api/v1";

  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers() {
    return { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" };
  }

  async openTasks(projectId: string): Promise<TodoistTask[]> {
    const out: TodoistTask[] = [];
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams({ project_id: projectId, limit: "100" });
      if (cursor) q.set("cursor", cursor);
      const r: { results: TodoistTask[]; next_cursor: string | null } = await requestJson(
        `${this.base}/tasks?${q}`,
        { headers: this.headers() },
        { service: "Todoist", fetchImpl: this.fetchImpl },
      );
      out.push(...r.results);
      cursor = r.next_cursor;
    } while (cursor);
    return out;
  }

  async closeTask(id: string): Promise<void> {
    await requestJson(`${this.base}/tasks/${encodeURIComponent(id)}/close`, { method: "POST", headers: this.headers() }, { service: "Todoist", fetchImpl: this.fetchImpl });
  }
}
