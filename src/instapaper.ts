import { createHmac, randomBytes } from "node:crypto";

const API = "https://www.instapaper.com/api/1";

export async function addToInstapaper(url: string, title: string, note: string) {
  const user = process.env.INSTAPAPER_USERNAME;
  const pass = process.env.INSTAPAPER_PASSWORD;
  if (!user) throw new Error("INSTAPAPER_USERNAME not set");
  const res = await fetch("https://www.instapaper.com/api/add", {
    method: "POST",
    body: new URLSearchParams({ username: user, password: pass ?? "", url, title, selection: note }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status !== 201) throw new Error(`Instapaper ${res.status}: ${await res.text()}`);
}

// ---- Full API (OAuth 1.0a / xAuth) ----

const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export type Bookmark = { bookmark_id: number; url: string; title: string };
export type Folder = { folder_id: number; title: string };

export const hasFullApiCredentials = () =>
  !!(process.env.INSTAPAPER_CONSUMER_KEY && process.env.INSTAPAPER_CONSUMER_SECRET &&
     process.env.INSTAPAPER_USERNAME);

export class InstapaperClient {
  private token = "";
  private tokenSecret = "";
  private constructor(private key: string, private secret: string) {}

  static async login(): Promise<InstapaperClient> {
    const key = process.env.INSTAPAPER_CONSUMER_KEY;
    const secret = process.env.INSTAPAPER_CONSUMER_SECRET;
    const user = process.env.INSTAPAPER_USERNAME;
    if (!key || !secret || !user) {
      throw new Error("INSTAPAPER_CONSUMER_KEY / INSTAPAPER_CONSUMER_SECRET / INSTAPAPER_USERNAME not set");
    }
    const c = new InstapaperClient(key, secret);
    const body = await c.post("oauth/access_token", {
      x_auth_username: user,
      x_auth_password: process.env.INSTAPAPER_PASSWORD ?? "",
      x_auth_mode: "client_auth",
    });
    const p = new URLSearchParams(body);
    c.token = p.get("oauth_token") ?? "";
    c.tokenSecret = p.get("oauth_token_secret") ?? "";
    if (!c.token) throw new Error(`Instapaper xAuth failed: ${body.slice(0, 200)}`);
    return c;
  }

  private async post(path: string, params: Record<string, string | number> = {}): Promise<string> {
    const url = `${API}/${path}`;
    const all: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) all[k] = String(v);
    Object.assign(all, {
      oauth_consumer_key: this.key,
      oauth_nonce: randomBytes(12).toString("hex"),
      oauth_signature_method: "HMAC-SHA1",
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_version: "1.0",
    });
    if (this.token) all.oauth_token = this.token;
    const norm = Object.entries(all)
      .map(([k, v]) => [enc(k), enc(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const base = `POST&${enc(url)}&${enc(norm)}`;
    all.oauth_signature = createHmac("sha1", `${enc(this.secret)}&${enc(this.tokenSecret)}`)
      .update(base)
      .digest("base64");
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(all),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Instapaper ${path} ${res.status}: ${text.slice(0, 300)}`);
    return text;
  }

  private async json(path: string, params: Record<string, string | number> = {}): Promise<any[]> {
    return JSON.parse(await this.post(path, params));
  }

  async folders(): Promise<Folder[]> {
    return (await this.json("folders/list")).filter((x) => x.type === "folder");
  }

  /** Returns the folder id for a title, creating the folder if needed. */
  async ensureFolder(title: string): Promise<number> {
    const hit = (await this.folders()).find((f) => f.title.toLowerCase() === title.toLowerCase());
    if (hit) return hit.folder_id;
    const made = (await this.json("folders/add", { title })).find((x) => x.type === "folder");
    if (!made) throw new Error(`Could not create Instapaper folder "${title}"`);
    return made.folder_id;
  }

  /** folder: "unread" | "starred" | "archive" | numeric folder id */
  async list(folder: string | number, limit = 25): Promise<Bookmark[]> {
    return (await this.json("bookmarks/list", { folder_id: folder, limit })).filter(
      (x) => x.type === "bookmark",
    );
  }

  /** Instapaper's cleaned article HTML. */
  getText(bookmark_id: number): Promise<string> {
    return this.post("bookmarks/get_text", { bookmark_id });
  }

  async archive(bookmark_id: number) {
    await this.post("bookmarks/archive", { bookmark_id });
  }
}
