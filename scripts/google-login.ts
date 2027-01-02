/**
 * Test or renew the Google login used for Google Business Profiles and Google Ads (GBP_OAUTH_SITE).
 * Run it in the seo-agent folder on the server, where the real .env is:
 *
 *   npx tsx scripts/google-login.ts            test the login that is saved now; changes nothing
 *   npx tsx scripts/google-login.ts --renew    sign in again, test the new login, then save it in .env
 *
 * --renew keeps a copy of .env (.env.<time>.local, ignored by git) and changes only GBP_OAUTH_SITE.
 * A new login that can't read any Business Profile is not saved. Tokens are never printed.
 * Afterwards: pm2 restart agents
 */
import "dotenv/config";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { google } from "googleapis";

const KEY = "GBP_OAUTH_SITE";
const REDIRECT = "http://localhost:3000"; // the address registered for this Google client (libs/google.ts)
const PROFILES = "https://www.googleapis.com/auth/business.manage";
const ADS = "https://www.googleapis.com/auth/adwords";
const SCOPES = [ADS, PROFILES, "openid", "https://www.googleapis.com/auth/userinfo.email"];

/** The code from the address the browser ends on after signing in. */
export function codeFrom(address: string, state: string): string {
  let u: URL;
  try {
    u = new URL(address.trim());
  } catch {
    throw new Error("That is not a full address. Copy everything in the address bar, starting with http://localhost:3000");
  }
  const refused = u.searchParams.get("error");
  if (refused) throw new Error(`Google did not allow the sign-in: ${refused}`);
  if (u.searchParams.get("state") !== state) throw new Error("That address is from a different sign-in. Start again and use the new link.");
  const code = u.searchParams.get("code");
  if (!code) throw new Error("There is no code in that address. Copy it again after Google sends you to localhost:3000");
  return code;
}

/** .env text with only `key` changed. Throws rather than touch any other setting. */
export function replaceSetting(text: string, key: string, value: string): string {
  if (value.includes("'") || /[\r\n]/.test(value)) throw new Error(`The new ${key} can't be written on one line`);
  const line = new RegExp(`^${key}[ \\t]*=.*$`, "gm");
  if ((text.match(line) ?? []).length !== 1) throw new Error(`.env must have exactly one ${key}= line`);
  const eol = text.includes("\r\n") ? "\r" : "";
  const out = text.replace(new RegExp(`^${key}[ \\t]*=[^\\r\\n]*\\r?$`, "m"), () => `${key}='${value}'${eol}`);
  const want = { ...dotenv.parse(text), [key]: value };
  const got = dotenv.parse(out);
  const keys = new Set([...Object.keys(want), ...Object.keys(got)]);
  if ([...keys].some((k) => got[k] !== want[k])) throw new Error(`${key} could not be changed safely; .env was left alone`);
  return out;
}

/** What a Google error means in plain words, with the original text. */
export function explain(err: any): string {
  const data = err?.response?.data;
  const text = String(data?.error_description ?? data?.error?.message ?? err?.message ?? err).slice(0, 300);
  const code = typeof data?.error === "string" ? data.error : "";
  const all = `${code} ${text}`;
  if (/invalid_grant/.test(all)) return `The Google login has expired or was removed. Renew it with --renew. (${all.trim()})`;
  if (/invalid_client|unauthorized_client/.test(all)) return `GBP_CLIENT_ID and GBP_CLIENT_SECRET don't match this login. Renewing alone won't fix it. (${all.trim()})`;
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(all)) return `A Google API is switched off for this Google Cloud project. Renewing won't fix it. (${all.trim()})`;
  if (/quota/i.test(all)) return `Google's limit was reached. If it happens every time, this project has no Business Profile API access yet. (${all.trim()})`;
  return all.trim();
}

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is missing from .env. Run this in the seo-agent folder on the server.`);
  return v;
}
const newClient = () => new google.auth.OAuth2(need("GBP_CLIENT_ID"), need("GBP_CLIENT_SECRET"), REDIRECT);

/** How many Business Profiles this login can read. */
async function countProfiles(auth: ReturnType<typeof newClient>): Promise<number> {
  const accounts = (await google.mybusinessaccountmanagement({ version: "v1", auth }).accounts.list()).data.accounts ?? [];
  const info = google.mybusinessbusinessinformation({ version: "v1", auth });
  let n = 0;
  for (const a of accounts) {
    if (!a.name) continue;
    let pageToken: string | undefined;
    do {
      const r = await info.accounts.locations.list({ parent: a.name, pageSize: 100, pageToken, readMask: "name" });
      n += r.data.locations?.length ?? 0;
      pageToken = r.data.nextPageToken ?? undefined;
    } while (pageToken);
  }
  return n;
}

async function checkAds(auth: ReturnType<typeof newClient>) {
  try {
    await auth.request({
      url: "https://googleads.googleapis.com/v24/customers:listAccessibleCustomers",
      headers: { "developer-token": process.env.GOOGLE_ADS_TOKEN?.trim() ?? "" },
    });
    console.log("Google Ads: this login is accepted.");
  } catch (err) {
    console.log(`Google Ads: NOT working, so keywords get no search volumes. ${explain(err)}`);
  }
}

async function test() {
  const saved = JSON.parse(need(KEY));
  const auth = newClient();
  auth.setCredentials({ refresh_token: saved.refresh_token });
  try {
    const n = await countProfiles(auth);
    console.log(n ? `Google profiles: working, ${n} found.` : "Google profiles: the login works but this Google account manages no profiles. Renew with the account that does.");
    if (!n) process.exitCode = 1;
  } catch (err) {
    console.log(`Google profiles: NOT working. ${explain(err)}`);
    process.exitCode = 1;
  }
  await checkAds(auth);
}

async function renew() {
  const file = path.resolve(".env");
  const before = fs.readFileSync(file, "utf8");
  replaceSetting(before, KEY, "{}"); // fail before the sign-in if .env can't be changed safely
  const auth = newClient();
  const state = randomUUID();
  console.log("\n1. Open this link in a browser and sign in with the Google account that manages the Life Circle profiles and Google Ads.");
  console.log("   Tick every permission box.\n");
  console.log(auth.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: SCOPES, state }));
  console.log("\n2. The browser then shows a page at localhost:3000 that may not open. That is expected.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const address = await rl.question("3. Copy the full address from the address bar, paste it here and press Enter:\n> ");
  rl.close();
  const { tokens } = await auth.getToken(codeFrom(address, state));
  if (!tokens.refresh_token) throw new Error("Google sent no long-term login. Run --renew again.");
  const granted = String(tokens.scope ?? "");
  if (!granted.includes(PROFILES) || !granted.includes(ADS)) throw new Error("A permission box was not ticked. Run --renew again and tick all of them. Nothing was saved.");
  auth.setCredentials(tokens);
  const n = await countProfiles(auth);
  if (!n) throw new Error("This Google account manages no Business Profiles. Run --renew again with the right account. Nothing was saved.");
  console.log(`\nGoogle profiles: working, ${n} found.`);
  await checkAds(auth);

  const now = fs.readFileSync(file, "utf8");
  const after = replaceSetting(now, KEY, JSON.stringify({ refresh_token: tokens.refresh_token }));
  const backup = path.resolve(`.env.${new Date().toISOString().replace(/[:.]/g, "-")}.local`);
  fs.writeFileSync(backup, now, { mode: 0o600, flag: "wx" });
  fs.writeFileSync(file, after);
  console.log(`\nSaved in .env (old copy: ${path.basename(backup)}).\nNow run: pm2 restart agents\nThen press "Sync profiles now" on the Google profiles page.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (process.argv.includes("--renew") ? renew() : test()).catch((err) => {
    console.error(`\nStopped: ${explain(err)}`);
    process.exitCode = 1;
  });
}
