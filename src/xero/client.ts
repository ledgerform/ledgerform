// Xero client: user login (auth code + PKCE) on YOUR OWN Xero app (create one at developer.xero.com, redirect
// http://localhost:<port>/callback). Secrets live outside the repo:
//   ~/.ledgerform/xero.env (mode 600): XERO_CLIENT_ID; optional XERO_SCOPES, XERO_REDIRECT_PORT (default 5051),
//     XERO_FORBIDDEN_CLIENT_IDS (comma list of app IDs this tool must never use, e.g. apps connected to real orgs)
//   ~/.ledgerform/xero-token.json (mode 600): written on login; refresh tokens rotate and are saved on each refresh.
// Never prints the client ID, tokens or the authorise URL.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const SECRETS = path.join(os.homedir(), ".ledgerform");
export const ENV_FILE = path.join(SECRETS, "xero.env");
export const TOKEN_FILE = path.join(SECRETS, "xero-token.json");
export const API = "https://api.xero.com/api.xro/2.0";
const TOKEN_URL = "https://identity.xero.com/connect/token";
export const DEFAULT_SCOPES = "offline_access accounting.manualjournals accounting.settings accounting.attachments";
const LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface Env { clientId: string; scopes: string; port: number }

export function mustBe600(file: string) {
  if ((fs.statSync(file).mode & 0o777) !== 0o600) throw new Error(`${file} must be mode 600`);
}

export function loadEnv(): Env {
  if (!fs.existsSync(ENV_FILE)) throw new Error(`missing ${ENV_FILE}`);
  mustBe600(ENV_FILE);
  const v: Record<string, string> = {};
  for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && m[1] && m[2] !== undefined) v[m[1]] = m[2].trim().replace(/^"(.*)"$/, "$1");
  }
  if (!v.XERO_CLIENT_ID) throw new Error(`XERO_CLIENT_ID missing in ${ENV_FILE}`);
  const port = Number(v.XERO_REDIRECT_PORT || 5051);
  const forbidden = (v.XERO_FORBIDDEN_CLIENT_IDS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (forbidden.includes(v.XERO_CLIENT_ID)) throw new Error("XERO_CLIENT_ID is on XERO_FORBIDDEN_CLIENT_IDS; use a separate app for this tool");
  return { clientId: v.XERO_CLIENT_ID, scopes: v.XERO_SCOPES || DEFAULT_SCOPES, port };
}

interface TokenFile { access_token: string; refresh_token: string; expires_at: number }
interface TokenResp { access_token?: string; refresh_token?: string; expires_in?: number; error?: string }

function saveTokens(t: TokenResp): TokenFile {
  if (!t.access_token || !t.refresh_token) throw new Error("token response missing access/refresh token (was offline_access granted?)");
  const out = { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in ?? 1800) * 1000 };
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${TOKEN_FILE}.tmp`, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(`${TOKEN_FILE}.tmp`, TOKEN_FILE);
  fs.chmodSync(TOKEN_FILE, 0o600);
  return out;
}

async function tokenRequest(params: Record<string, string>): Promise<{ status: number; body: TokenResp }> {
  const r = await fetch(TOKEN_URL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as TokenResp };
}

// Browser login (auth code + PKCE). Resolves with the token response; never prints the URL or code.
function browserLogin(env: Env, tenantHint: string): Promise<{ status: number; body: TokenResp }> {
  const redirect = `http://localhost:${env.port}/callback`;
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  const authUrl = "https://login.xero.com/identity/connect/authorize?" + new URLSearchParams({
    response_type: "code", client_id: env.clientId, redirect_uri: redirect, scope: env.scopes,
    state, code_challenge: challenge, code_challenge_method: "S256",
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { server.close(); reject(new Error("login timed out after 10 minutes")); }, LOGIN_TIMEOUT_MS);
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", redirect);
      if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
      const end = (code: number, msg: string) => { res.writeHead(code, { "Content-Type": "text/plain" }).end(msg); clearTimeout(timer); server.close(); };
      if (url.searchParams.get("error")) { end(400, "Login refused. You can close this tab."); reject(new Error(`login refused: ${url.searchParams.get("error")}`)); return; }
      if (url.searchParams.get("state") !== state) { res.writeHead(400).end("State mismatch."); return; }
      try {
        const r = await tokenRequest({ grant_type: "authorization_code", client_id: env.clientId, code: url.searchParams.get("code") ?? "", redirect_uri: redirect, code_verifier: verifier });
        end(r.status === 200 ? 200 : 500, r.status === 200 ? "Logged in. You can close this tab." : "Token exchange failed. See the Terminal.");
        resolve(r);
      } catch (e) { end(500, "Token exchange failed."); reject(e as Error); }
    });
    server.on("error", (e) => { clearTimeout(timer); reject(e); });
    server.listen(env.port, "127.0.0.1", () => {
      execFile("/usr/bin/open", [authUrl], (e) => { if (e) console.error(`could not open the browser: ${e.message}`); });
      console.log(`Browser opened on the Xero login. Log in and tick ${tenantHint} ONLY. Waiting on port ${env.port} ...`);
    });
  });
}

// Saved access token if 5+ min remain, else refresh (rotating), else browser login (only if allowed).
export async function getToken(env: Env, opts: { tenantHint: string; allowBrowser: boolean }): Promise<{ how: string; status: number; token?: string; error?: string }> {
  if (fs.existsSync(TOKEN_FILE)) {
    mustBe600(TOKEN_FILE);
    const t = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8")) as TokenFile;
    if (t.access_token && t.expires_at - Date.now() >= 5 * 60_000) return { how: "saved token", status: 200, token: t.access_token };
    if (t.refresh_token) {
      const r = await tokenRequest({ grant_type: "refresh_token", client_id: env.clientId, refresh_token: t.refresh_token });
      if (r.status === 200) return { how: "refresh", status: 200, token: saveTokens(r.body).access_token };
      console.log(`refresh failed (HTTP ${r.status} ${r.body.error ?? ""})${opts.allowBrowser ? "; falling back to browser login" : ""}`);
    }
  }
  if (!opts.allowBrowser) return { how: "no browser login (not allowed in this mode)", status: 0, error: "no valid saved or refreshable token" };
  const r = await browserLogin(env, opts.tenantHint);
  if (r.status !== 200) return { how: "PKCE login", status: r.status, error: r.body.error ?? "unknown" };
  return { how: "PKCE login", status: 200, token: saveTokens(r.body).access_token };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function validation(data: any): string {
  const errs: string[] = [];
  for (const el of data?.Elements ?? []) for (const e of el?.ValidationErrors ?? []) errs.push(e.Message);
  return errs.length ? errs.join("; ") : (data?.Message ?? data?.Detail ?? data?.Title ?? "");
}

export class XeroClient {
  token = "";
  tenantId = "";
  scopeErrors: string[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async call(method: string, url: string, opts: { json?: unknown; body?: Blob; contentType?: string } = {}): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: "application/json" };
    if (this.tenantId) headers["Xero-tenant-id"] = this.tenantId;
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const res = await fetch(url.startsWith("http") ? url : `${API}${url}`, {
      method, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body, signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: unknown;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 500) }; }
    if (res.status === 401 || res.status === 403) this.scopeErrors.push(`${method} ${url.replace(API, "")} -> ${res.status}: ${text.slice(0, 500)}`);
    return { status: res.status, data };
  }
}

/** Org guard (pure, testable): exactly one connected tenant, its name on the allow list, and the
 *  /Organisation record has the same name and is not flagged as a non-demo company when the allow
 *  list entry is a demo company. Returns a reason when refused. */
export function checkOrg(tenantNames: string[], org: { Name?: string; IsDemoCompany?: boolean } | undefined,
  allow: readonly { name: string; demo: boolean }[]): string | null {
  if (tenantNames.length !== 1) return `connected tenants must be exactly one; got ${JSON.stringify(tenantNames)}`;
  const entry = allow.find((a) => a.name === tenantNames[0]);
  if (!entry) return `tenant "${tenantNames[0]}" is not on the allow list ${JSON.stringify(allow.map((a) => a.name))}`;
  if (!org || org.Name !== entry.name) return `organisation name "${org?.Name}" does not match the tenant "${entry.name}"`;
  if (entry.demo && org.IsDemoCompany !== true) return `"${entry.name}" must be a Xero demo company (IsDemoCompany=${org.IsDemoCompany})`;
  return null;
}
