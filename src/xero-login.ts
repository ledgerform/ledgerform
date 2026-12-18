// One-off Xero login (auth code + PKCE) for your own Xero app; saves the token file (mode 600) and lists the
// connected organisations. Tick ONLY a demo organisation (e.g. "Demo Company (UK)") on the consent screen.
//   node dist/xero-login.js
import { getToken, loadEnv, XeroClient } from "./xero/client.js";

const env = loadEnv();
const tk = await getToken(env, { tenantHint: "Demo Company (UK)", allowBrowser: true });
if (!tk.token) { console.error(`login failed (${tk.how}): ${tk.error}`); process.exit(1); }
const x = new XeroClient();
x.token = tk.token;
const c = await x.call("GET", "https://api.xero.com/connections");
const names = Array.isArray(c.data) ? c.data.map((t: { tenantName: string }) => t.tenantName) : [];
console.log(`token: ${tk.how}; connected organisations: ${JSON.stringify(names)}`);
if (names.length !== 1) console.log("The exporter requires exactly ONE connected organisation, and it must be on its demo allow list.");
