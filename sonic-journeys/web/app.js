// Sonic Journeys — iPhone web app. Talks to the same server that runs the pipelines.
const view = document.getElementById("view");
const TOKEN_KEY = "sonic.token";
let styles = {};
let types = [];
let filter = localStorage.getItem("sonic.filter") || "";
let pollTimer = null;

// ---------- helpers ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== undefined && c !== null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

function toast(msg) {
  const t = h("div", { class: "toast" }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}

const fmtDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" }) : "—");

class AuthError extends Error {}

async function api(path, opts = {}) {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) throw new AuthError("no token");
  const res = await fetch(path, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  if (res.status === 401) throw new AuthError("unauthorized");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  if (res.headers.get("x-from-cache")) body.__offline = true;
  return body;
}

function setNav(name) {
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === name));
}

// ---------- views ----------
function renderLogin(message) {
  setNav("");
  view.replaceChildren(document.getElementById("tpl-login").content.cloneNode(true));
  const err = document.getElementById("login-error");
  if (message) {
    err.textContent = message;
    err.hidden = false;
  }
  document.getElementById("login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    localStorage.setItem(TOKEN_KEY, document.getElementById("token").value.trim());
    route();
  });
}

function badge(status) {
  return status === "complete" ? null : h("span", { class: `badge ${status}` }, status);
}

function issueRow(i) {
  const st = styles[i.type] || {};
  return h(
    "a",
    { class: "issue", href: `#/issue/${i.issueNumber}` },
    h("span", { class: "stripe", style: { background: st.color } }),
    h("div", { class: "emoji" }, st.emoji || "🎵"),
    h(
      "div",
      {},
      h("div", { class: "meta" }, `${i.type} · #${i.issueNumber} · ${fmtDate(i.date)}`, badge(i.status)),
      h("div", { class: "title" }, i.title || "(not generated yet)"),
      i.region ? h("div", { class: "meta" }, i.region) : null,
    ),
  );
}

async function renderArchive() {
  setNav("archive");
  view.replaceChildren(h("p", { class: "muted" }, h("span", { class: "spinner" }), "Loading…"));
  const q = new URLSearchParams({ limit: "30" });
  if (filter) q.set("type", filter);
  const [list, status] = await Promise.all([api(`/api/issues?${q}`), api("/api/status").catch(() => null)]);
  styles = list.styles;
  types = list.types;

  const children = [];
  if (list.__offline) children.push(h("div", { class: "offline" }, "Offline — showing saved copy"));
  if (status) {
    const t = status.today;
    const next = status.schedule.find((s) => s.name === "daily-newsletter");
    const st = t ? styles[t.type] : null;
    children.push(
      h(
        "a",
        { class: "card today", href: t ? `#/issue/${t.issueNumber}` : "#/control", style: { textDecoration: "none" } },
        h("div", { class: "emoji" }, st ? st.emoji : "⏰"),
        h(
          "div",
          {},
          h("div", { class: "muted", style: { fontSize: "13px" } }, t ? `Today · ${t.type}` : "No issue yet today"),
          h("div", { style: { fontWeight: 600 } }, t ? t.title || t.status : `Next: ${fmtTime(next && next.next)}`),
          status.running.daily ? h("div", { class: "muted", style: { fontSize: "13px" } }, h("span", { class: "spinner" }), "Generating…") : null,
        ),
      ),
    );
    if (status.running.daily) schedulePoll(renderArchive);
  }

  const chips = h("div", { class: "chips" });
  for (const [label, value] of [["All", ""], ...types.map((t) => [t, t])]) {
    chips.append(
      h(
        "button",
        {
          class: `chip${filter === value ? " on" : ""}`,
          onclick: () => {
            filter = value;
            localStorage.setItem("sonic.filter", value);
            renderArchive().catch(handleError);
          },
        },
        value ? `${styles[value]?.emoji ?? ""} ${label}` : label,
      ),
    );
  }
  children.push(chips);

  const listEl = h("div", {});
  if (list.issues.length === 0) listEl.append(h("p", { class: "muted" }, "Nothing here yet. The first issue arrives at the next scheduled run, or start one from Control."));
  list.issues.forEach((i) => listEl.append(issueRow(i)));
  children.push(listEl);

  if (list.issues.length === 30) {
    let before = list.issues[list.issues.length - 1].issueNumber;
    const more = h("button", { class: "btn" }, "Load more");
    more.addEventListener("click", async () => {
      const q2 = new URLSearchParams({ limit: "30", before: String(before) });
      if (filter) q2.set("type", filter);
      const r = await api(`/api/issues?${q2}`);
      r.issues.forEach((i) => listEl.append(issueRow(i)));
      if (r.issues.length < 30) more.remove();
      else before = r.issues[r.issues.length - 1].issueNumber;
    });
    children.push(h("div", { class: "more" }, more));
  }
  view.replaceChildren(...children);
}

const stepLabel = { done: "✓ done", skipped: "— skipped", pending: "… pending", failed: "✕ failed" };

async function renderIssue(n) {
  setNav("archive");
  view.replaceChildren(h("p", { class: "muted" }, h("span", { class: "spinner" }), "Loading…"));
  const r = await api(`/api/issues/${n}`);
  const i = r.issue;
  const st = r.style;
  const article = h("div", { class: "article" });
  article.innerHTML = r.html; // sanitized on the server
  article.querySelectorAll("a").forEach((a) => {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  });

  const actions = h("div", { class: "actions" });
  if (i.spotifyUrl) actions.append(h("a", { class: "btn primary", href: i.spotifyUrl, target: "_blank", rel: "noopener" }, `▶ ${i.featuredSong || "Play"}`));
  if (i.notionPageUrl) actions.append(h("a", { class: "btn", href: i.notionPageUrl, target: "_blank", rel: "noopener" }, "Notion"));

  const steps = [
    ["Email", i.emailStatus, i.emailSentAt ? fmtTime(i.emailSentAt) : ""],
    ["Notion", i.notionStatus, ""],
    ...(i.type === "Master Gluck Mixtapes" ? [["Playlist", i.playlistStatus, ""]] : []),
  ];
  const delivery = h(
    "div",
    { class: "card delivery" },
    ...steps.map(([name, s, extra]) => h("div", {}, h("span", {}, name), h("span", { class: s === "failed" ? "bad" : s === "done" ? "ok" : "muted" }, `${stepLabel[s] || s} ${extra}`))),
    i.lastError && i.status !== "complete" ? h("p", { class: "error", style: { fontSize: "13px", margin: "8px 0 0" } }, `${i.failedStep || ""}: ${i.lastError}`) : null,
    i.status !== "complete"
      ? h(
          "button",
          {
            class: "btn",
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                await api(`/api/issues/${n}/retry`, { method: "POST" });
                toast("Retrying failed steps…");
                schedulePoll(() => renderIssue(n), 4000);
              } catch (err) {
                toast(err.message);
                e.target.disabled = false;
              }
            },
          },
          "Retry failed steps",
        )
      : null,
  );

  view.replaceChildren(
    r.__offline ? h("div", { class: "offline" }, "Offline — showing saved copy") : "",
    h(
      "div",
      { class: "hero", style: { background: st.color } },
      h("div", { class: "emoji" }, st.emoji),
      h("div", { class: "kicker" }, `${i.type} · ${st.subtitle}`),
      h("h1", {}, i.title || "(not generated yet)"),
      h("div", { class: "sub" }, `Issue #${i.issueNumber} · ${fmtDate(i.date)}${i.playcount ? ` · ${i.playcount} plays` : ""}`),
    ),
    actions,
    h("div", { class: "card" }, article),
    delivery,
  );
  window.scrollTo(0, 0);
}

async function renderControl() {
  setNav("control");
  const s = await api("/api/status");
  const typeSel = h("select", {}, h("option", { value: "" }, `Next in rotation (#${s.nextIssueNumber})`), ...(types.length ? types : Object.keys(styles).filter((t) => t !== "Claudio Says")).map((t) => h("option", { value: t }, t)));
  const force = h("input", { type: "checkbox" });

  const run = async (path, body, label, btn) => {
    btn.disabled = true;
    try {
      await api(path, { method: "POST", body: JSON.stringify(body || {}) });
      toast(`${label} started`);
      schedulePoll(renderControl, 4000);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
    }
  };

  const dailyBtn = h("button", { class: "btn primary", disabled: s.running.daily }, s.running.daily ? "Running…" : "Generate issue now");
  dailyBtn.addEventListener("click", () => {
    if (!force.checked && s.today && s.today.status === "complete") {
      toast("Today's issue is already sent. Tick “Extra issue” to make another.");
      return;
    }
    run("/api/run/daily", { type: typeSel.value || undefined, force: force.checked }, "Daily run", dailyBtn);
  });
  const claudioBtn = h("button", { class: "btn", disabled: s.running.claudio }, s.running.claudio ? "Running…" : "Run Claudio Says now");
  claudioBtn.addEventListener("click", () => run("/api/run/claudio", {}, "Claudio Says", claudioBtn));
  const retryBtn = h("button", { class: "btn" }, "Retry failed steps (last 7 days)");
  retryBtn.addEventListener("click", () => run("/api/run/retry", {}, "Retry", retryBtn));

  const yes = (b) => h("span", { class: b ? "ok" : "bad" }, b ? "connected" : "not set");
  view.replaceChildren(
    h(
      "section",
      { class: "card" },
      h("h3", { style: { marginTop: 0 } }, "Run"),
      typeSel,
      h("label", { class: "row" }, force, "Extra issue (even if today's was sent)"),
      dailyBtn,
      claudioBtn,
      retryBtn,
      s.running.daily || s.running.claudio ? h("p", { class: "muted" }, h("span", { class: "spinner" }), "A run is in progress. This page refreshes.") : null,
    ),
    h(
      "section",
      { class: "card" },
      h("h3", { style: { marginTop: 0 } }, "Schedule"),
      h("div", { class: "kv" }, ...s.schedule.flatMap((x) => [h("span", { class: "muted" }, x.name), h("span", {}, `${fmtTime(x.next)} · ${x.description}`)])),
      h("p", { class: "muted", style: { fontSize: "13px" } }, `Time zone ${s.timezone}`),
    ),
    h(
      "section",
      { class: "card" },
      h("h3", { style: { marginTop: 0 } }, "Integrations"),
      h("div", { class: "kv" }, ...Object.entries(s.configured).flatMap(([k, v]) => [h("span", { class: "muted" }, k), yes(v)])),
    ),
    h(
      "section",
      { class: "card" },
      h("h3", { style: { marginTop: 0 } }, "Recent runs"),
      h(
        "div",
        { class: "runs" },
        ...(s.runs.length ? s.runs : [{ kind: "", status: "", summary: "No runs yet", started_at: null }]).map((r) =>
          h("div", {}, h("span", { class: r.status === "error" ? "bad" : r.status === "ok" ? "ok" : "muted" }, `${r.kind} ${r.status}`), " ", fmtTime(r.started_at), h("br"), h("span", { class: "muted" }, r.summary || "")),
        ),
      ),
    ),
    s.claudio.length
      ? h(
          "section",
          { class: "card" },
          h("h3", { style: { marginTop: 0 } }, "🧠 Claudio Says"),
          h("div", { class: "runs" }, ...s.claudio.map((t) => h("div", {}, h("strong", {}, t.title || t.content), h("br"), h("span", { class: t.lastError && t.status !== "closed" ? "bad" : "muted" }, `${t.status}${t.lastError && t.status !== "closed" ? ` · ${t.lastError}` : ""}`)))),
        )
      : "",
    h(
      "button",
      {
        class: "btn",
        onclick: () => {
          localStorage.removeItem(TOKEN_KEY);
          route();
        },
      },
      "Sign out of this phone",
    ),
  );
}

// ---------- routing ----------
function schedulePoll(fn, ms = 5000) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => fn().catch(handleError), ms);
}

function handleError(e) {
  if (e instanceof AuthError) return renderLogin(e.message === "unauthorized" ? "That token was not accepted." : "");
  view.replaceChildren(h("div", { class: "card" }, h("p", { class: "error" }, e.message), h("button", { class: "btn", onclick: route }, "Try again")));
}

function route() {
  clearTimeout(pollTimer);
  const hash = location.hash.replace(/^#/, "") || "/";
  let p;
  const m = hash.match(/^\/issue\/(\d+)$/);
  if (!localStorage.getItem(TOKEN_KEY)) return renderLogin();
  if (m) p = renderIssue(Number(m[1]));
  else if (hash === "/control") p = (types.length ? Promise.resolve() : api("/api/issues?limit=1").then((r) => ((styles = r.styles), (types = r.types)))).then(renderControl);
  else p = renderArchive();
  p.catch(handleError);
}

window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") route();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
route();
