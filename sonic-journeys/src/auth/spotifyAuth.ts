import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { requestJson } from "../util/http.js";

export const SPOTIFY_SCOPES = [
  "user-top-read",
  "user-read-recently-played",
  "user-read-currently-playing",
  "user-library-read",
  "playlist-modify-private",
  "playlist-read-private",
];

/**
 * One-off authorization-code flow. Listens on the redirect URI (which must be registered in the
 * Spotify dashboard; Spotify accepts http only for loopback IPs such as 127.0.0.1, not "localhost"),
 * prints the authorize URL, exchanges the code and returns the refresh token.
 */
export async function spotifyAuthFlow(clientId: string, clientSecret: string, redirectUri: string, print: (s: string) => void): Promise<string> {
  const redirect = new URL(redirectUri);
  if (redirect.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(redirect.hostname)) {
    throw new Error(`SPOTIFY_REDIRECT_URI must be a loopback address like http://127.0.0.1:8888/callback (got ${redirectUri})`);
  }
  const state = randomBytes(16).toString("hex");
  const authUrl = new URL("https://accounts.spotify.com/authorize");
  authUrl.search = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirectUri, scope: SPOTIFY_SCOPES.join(" "), state }).toString();

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", redirectUri);
      if (u.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      const err = u.searchParams.get("error");
      const c = u.searchParams.get("code");
      if (err || !c || u.searchParams.get("state") !== state) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end(`Authorization failed: ${err ?? "bad state"}`);
        server.close();
        reject(new Error(`Spotify authorization failed: ${err ?? "state mismatch"}`));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end("Spotify connected. You can close this tab and return to the terminal.");
      server.close();
      resolve(c);
    });
    server.listen(Number(redirect.port || 80), redirect.hostname.replace(/[[\]]/g, ""), () => {
      print(`Open this URL in a browser on this computer and approve access:\n\n${authUrl}\n\nWaiting for the redirect to ${redirectUri} ...`);
    });
    server.on("error", reject);
  });

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const tok = await requestJson<{ refresh_token: string; scope: string }>(
    "https://accounts.spotify.com/api/token",
    {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    },
    { service: "Spotify auth", retries: 1 },
  );
  return tok.refresh_token;
}
