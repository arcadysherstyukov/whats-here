# What's Here

**Now runs on your Claude subscription, no API key.**

- `index.html` (GitHub Pages root, the home-screen icon): a small GPS page. It reads your position and compass, looks up the street (OpenStreetMap), nearby Wikipedia articles and Rijksmonumenten (Wikidata), packs them into the link, and opens the What's Here page in Claude: https://claude.ai/artifact/SS1HoyNxJDKf99aavng3MW
- `claude-app/`: the source of that Claude page. Claude writes the article (with web search), answers follow-up questions, reads photos, saves everything privately in Claude (same list on phone and computer), and draws a schematic map. Editing these files changes nothing until the page is updated in Claude.
- `classic/`: the previous version that calls the Anthropic API with your own key. Its saved articles are still there; use Saved → Export there, then Saved → Import in the Claude page.

---

# What's Here

A personal iPhone web app. Tap **What's here** for a 30-second article about the place you're standing at, or **Camera** to photograph a building and get an article about it. Every article is saved on the phone.

## How it works
1. It gets your position from GPS, and your facing direction from the compass if you allow it.
2. It looks up real facts near you. All of these sources are free and need no key:
   - OpenStreetMap (Nominatim), for the street address
   - The Rijksmonumenten register, through Wikidata (property P359)
   - English and Dutch Wikipedia articles near your position
3. Claude writes an article of about 100 words from those facts. The "Read more" links are taken from the real sources, never from what Claude writes.
4. Each article shows a real photo of the place: the Wikidata image (P18) or the Wikipedia lead image, both from Wikimedia Commons. Camera articles show it as a reference photo next to yours, so you can check the match. If no photo exists, none is shown; images are never generated.
5. Under each article there is an "Ask about this place" box for follow-up questions, like a chat with Claude. Answers use the article's sources, and Claude can search the web for current things such as opening hours or tickets (cited links shown under the answer). Conversations are saved with the article.
6. "Not it? Nearby" lists the other places it found. Tap one to get an article about that place instead (GPS can be off by 10–30 m).

## Setup (one time)
1. **API key:** in console.anthropic.com create a separate key for this app. Under Limits, set a monthly spend limit (for example $10).
2. **Host the folder over HTTPS.** iPhone only allows GPS and camera on HTTPS pages. Pick one option:
   - GitHub Pages: make a new repository, upload every file in this folder, then go to Settings → Pages → Deploy from branch `main` / root.
   - Netlify Drop (app.netlify.com/drop): drag this folder onto the page from a computer.
3. On the iPhone, open the URL in Safari → Share → **Add to Home Screen**.
4. Open the app → Settings → paste the key → Save. Tap **Enable compass** once.

## Map
"Map" shows every saved article as a dot (orange = What's here, blue = Camera) on a light, low-detail map, with a dashed line joining each day's stops. Buttons jump to your places, Amsterdam or the whole Netherlands. Tap a dot to open its article.

## Using it on a computer (sync)
The same address works in any browser. To see your phone's articles there, both devices sync to a **private** GitHub repository:
1. Create a private repository, e.g. `whats-here-data`, ticking "Add a README file".
2. github.com → Settings → Developer settings → Fine-grained tokens → Generate new token. Repository access: Only select repositories → `whats-here-data`. Permissions → Repository → Contents: Read and write. Generate and copy it.
3. In the app on each device: Settings → Sync with a computer → enter `yourname/whats-here-data` and the token → Save & sync.

Sync runs on opening the app, after each new article or answer, and with "Sync now" on the Saved screen. Deleting an article on one device deletes it on the others. The app refuses to sync to a public repository.

## Costs
Each article costs about 2–4 cents on Opus 5.5 and 1–2 cents on Sonnet 5.5. You can change the model in Settings.

## Limits you should know about
- The API key is stored in the phone's browser storage, and the phone calls the Claude API directly. This is fine for one person on their own phone. Don't share the URL with the key entered, and keep the spend limit.
- You need mobile data. Nothing works offline.
- iOS may ask for location permission again from time to time.
- Saved articles live only on this phone. Deleting the home-screen app deletes them. Use "Export saved" in the Saved screen to back them up.
- Outside towns there may be few sources. Articles there are shorter, and the app marks them as low confidence.
