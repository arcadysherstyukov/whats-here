# Sonic Journeys

A personal music newsletter. Every morning at 07:00 (Europe/Amsterdam) it writes one issue with Claude, based on your Spotify and Last.fm listening. Each issue is emailed to you, saved in an archive, and posted to Notion. A second job, **Claudio Says**, runs every hour: it turns open Todoist tasks into short essays, emails them, and then closes the tasks.

You use it on the iPhone as a **home-screen web app**. It shows the archive, lets you read every issue (song names link to Spotify), shows whether each step worked, and lets you start or retry runs. The same server also runs the scheduled jobs. The jobs can't run on the phone itself, because iOS doesn't let a web app or an App Store app run at a fixed time every day.

```
┌──────────── server (Fly.io, 1 small machine + volume) ────────────┐
│ node-cron ─ 07:00 daily ─▶ generate ▶ link songs ▶ playlist ▶      │
│           └ hourly ──────▶ Claudio Says + retry failed steps       │
│ SQLite: archive, issue counter, link cache, locks, Todoist IDs     │
│ HTTPS: web app + JSON API (token) ◀─────────── iPhone home screen  │
└────────────────────────────────────────────────────────────────────┘
        │ Anthropic  │ Spotify  │ Last.fm  │ Notion  │ Todoist  │ SMTP
```

## Daily rotation

The issue number comes from a counter that only ever goes up. The type is `issue_number % 5`:

| # % 5 | Type | Data | Header |
|---|---|---|---|
| 1 | Sonic Journeys | none (traditions already covered are excluded) | 🎵 green |
| 2 | Deep Cuts | Spotify top artists, long term (falls back to Last.fm) | 🎸 green |
| 3 | Track Story | one random track from your 30 most recently played (Spotify, falls back to Last.fm) | 🎶 green |
| 4 | Listening Archaeology | Last.fm `Humbleseeker`: in your all-time top 100, not in last month's top 30, more than 20 plays | 🕜 purple |
| 0 | Master Gluck Mixtapes | Last.fm `master_gluck`: 80 plays or more; the track is also added to a private Spotify playlist | 💼 orange |

Issue #1 is Sonic Journeys. A track that was already featured in Archaeology or Master Gluck is not picked again while other tracks qualify.

## Setup

You need Node 22 on a computer for the one-time steps. You don't need it for daily use.

1. **Get the keys**
   - **Anthropic**: console.anthropic.com → API key. Set a monthly spend limit.
   - **Spotify**: developer.spotify.com → Create app. Add the redirect URI `http://127.0.0.1:8888/callback` exactly as written; Spotify doesn't accept `localhost`. Copy the client ID and secret.
   - **Last.fm**: last.fm/api/account/create → API key.
   - **Notion**: notion.so/my-integrations → new integration → copy the secret. Open your database → ••• → Connections → add the integration. The database needs these properties: `Title` (title), `Date` (date), `Type` (select), `Artist/Region` (text), `Issue` (number).
   - **Todoist**: Settings → Integrations → Developer → API token. Open the project in the web app; the project ID is in the URL.
   - **Email**: for Gmail, turn on 2-step verification, then myaccount.google.com/apppasswords → create an app password. Use `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER` = your address, and `SMTP_PASS` = the app password.
2. **Configure locally**
   ```bash
   cd sonic-journeys
   npm install
   cp .env.example .env        # fill it in; .env is git-ignored
   npm run cli -- auth spotify # opens the Spotify login, prints SPOTIFY_REFRESH_TOKEN → put it in .env
   npm run cli -- notion check # checks the properties, creates a test page, then archives it
   npm run cli -- run daily --dry-run   # writes one issue and sends nothing; preview at data/preview.html
   ```
3. **Deploy (Fly.io)**
   ```bash
   fly launch --no-deploy --copy-config      # choose an app name; region ams
   fly volumes create sonic_data --region ams --size 1
   fly secrets set $(grep -v '^#' .env | grep -v '^$' | grep -v -e '^DATA_DIR=' -e '^PORT=' | xargs)
   fly secrets set APP_TOKEN=$(openssl rand -hex 24) PUBLIC_URL=https://<app>.fly.dev
   fly deploy
   ```
   Keep the `APP_TOKEN` value: you type it once on the phone. Cost is about one `shared-cpu-1x` machine plus a 1 GB volume. The machine must stay running, because the scheduler runs inside it.
4. **On the iPhone**: open `https://<app>.fly.dev` in Safari → Share → **Add to Home Screen** → open it → paste the `APP_TOKEN`.

## Commands

```
sonic serve                                  scheduler + web app (what runs on Fly)
sonic run daily [--type N] [--force] [--dry-run]
sonic run claudio
sonic run retry                              retry failed steps of the last 7 days
sonic auth spotify
sonic notion check
sonic triggers status                        schedule (defined in code), next runs, recent runs
sonic archive list [--limit N] [--type NAME]
sonic archive show <issue-number>
```
Run them locally with `npm run cli -- <command>`, or on Fly with `fly ssh console -C "node dist/cli.js <command>"`.

`--type` takes the remainder (0–4) or a name. Running `run daily` again on the same day changes nothing if today's issue was already sent. If a step failed, it retries only that step. `--force` makes an extra issue, which gets the next issue number.

## How failures are handled

- Each issue moves through **generate → playlist → Notion → email**, and the archive records the status of every step. The generated text is saved before anything is sent, so a retry never writes a new article or sends the email again.
- If Notion is down, the email still goes out. The error report says Notion failed, and the hourly job retries only Notion, up to 5 attempts. If the Notion upload stops halfway, the retry continues on the same page from where it stopped.
- If Spotify is down, songs stay unlinked, Deep Cuts and Track Story use Last.fm instead, and a warning goes into the report.
- Every failure is logged and emailed to `OWNER_EMAIL` with the pipeline, step and message.
- A lock in the database stops two daily runs (or two Claudio runs) from overlapping. If the server was down at 07:00, it makes today's issue when it starts again.
- Claudio Says closes a Todoist task only after its email has been sent. Processed tasks are recorded by task ID and due date. If closing the task fails, the next run retries only the close and doesn't send a second email. A recurring task gets one essay for each occurrence.

## Spotify links

Claude writes every song it mentions as `{{track|Artist|Song}}`. The app searches Spotify with `track:"Song" artist:"Artist"` and accepts a result only when both the title and one of the credited artists match. The match ignores case, accents, punctuation, "The", and suffixes like "- Remastered". A song with no confident match stays plain text. Results are cached in SQLite, and failed lookups are retried after 30 days.

## Tests

`npm test` runs 53 tests. They cover the rotation and the monotonic counter, the selection rules for each type, Markdown → Notion conversion (2000-character split, more than 100 blocks, resuming a page), Spotify matching and caching, email rendering and HTML sanitizing, and idempotency: same-day re-runs, retrying only the failed step, playlist dedupe, and isolation and no duplicates in Claudio Says. All external services are faked in the tests.

## Known limits

- **Spotify developer-mode limits.** Spotify has restricted Web API access for new apps several times since 2024. Top artists, recently played, search and playlist writes are what this app uses. I could not check their current status at build time, because this build environment can't reach Spotify. The app tries the newer playlist endpoints first (`/me/playlists`, `/playlists/{id}/items`) and falls back to the older ones. When Spotify data is unavailable, it uses Last.fm. If Spotify search is unavailable, songs simply aren't linked.
- **Todoist** uses the unified API v1 (`api.todoist.com/api/v1`, cursor pagination). I could not check this live either.
- **Notion** uses API version `2022-06-28` with `parent.database_id`. Newer versions (2025-09+) need data-source IDs. If you upgrade `NOTION_VERSION`, change the parent in `src/delivery/notion.ts` as well.
- **Email is sent at least once, not exactly once.** If the process crashes after the SMTP server accepts a message but before the archive records it, the retry sends that email again. Without an idempotent email provider, that gap can't be closed.
- **The web app** keeps its token in the phone's browser storage. Anyone who has the token can start runs, and runs cost API money. Treat the token like a password, and keep the Anthropic spend limit.
