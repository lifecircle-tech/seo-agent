/**
 * GBP engine (L5) — the Google calls. One OAuth login (GBP_OAUTH_SITE, libs/google.ts).
 *
 *  - Business Information v1: list profiles with place id, phone, website and metadata; rename.
 *  - Performance v1: daily metrics per profile.
 *  - My Business v4 (still the only API for these): reviews, review replies, local posts. v4 paths
 *    need the account: accounts/<a>/locations/<l>/… (the old publishPost sent "locations/<l>"
 *    without the account, so it could never have worked).
 */
import { getGbpAccountsClient, getGbpLocationsClient, getGbpOAuth, getGbpPerformaceClient } from "../../libs/google.js";

const V4 = "https://mybusiness.googleapis.com/v4";

export interface GoogleLocation {
  location_name: string; // locations/<id>
  account_name: string; // accounts/<id>
  title: string;
  place_id: string | null;
  locality: string | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  has_google_updated: boolean;
  has_pending_edits: boolean;
  has_voice_of_merchant: boolean | null;
}

export async function listAllLocations(): Promise<GoogleLocation[]> {
  const accounts = (await getGbpAccountsClient().accounts.list()).data.accounts ?? [];
  const info = getGbpLocationsClient();
  const out: GoogleLocation[] = [];
  for (const acc of accounts) {
    if (!acc.name) continue;
    let pageToken: string | undefined;
    do {
      const res = await info.accounts.locations.list({
        parent: acc.name,
        pageSize: 100,
        pageToken,
        readMask: "name,title,storefrontAddress,phoneNumbers,websiteUri,metadata",
      });
      for (const l of res.data.locations ?? []) {
        if (!l.name) continue;
        const md = (l.metadata ?? {}) as Record<string, any>;
        out.push({
          location_name: l.name,
          account_name: acc.name,
          title: l.title ?? "",
          place_id: md.placeId ?? null,
          locality: l.storefrontAddress?.locality ?? null,
          address: (l.storefrontAddress?.addressLines ?? []).join(", ") || null,
          phone: l.phoneNumbers?.primaryPhone ?? null,
          website: l.websiteUri ?? null,
          has_google_updated: Boolean(md.hasGoogleUpdated),
          has_pending_edits: Boolean(md.hasPendingEdits),
          has_voice_of_merchant: typeof md.hasVoiceOfMerchant === "boolean" ? md.hasVoiceOfMerchant : null,
        });
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
  }
  return out;
}

const parts = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return { y, m, d };
};

/** Raw fetchMultiDailyMetricsTimeSeries response for a profile and day range (rules.splitDaily reads it). */
export async function fetchDailyMetrics(locationName: string, metrics: string[], from: string, to: string): Promise<any> {
  const perf = await getGbpPerformaceClient();
  const a = parts(from);
  const b = parts(to);
  const res = await perf.locations.fetchMultiDailyMetricsTimeSeries({
    location: locationName,
    dailyMetrics: metrics,
    "dailyRange.startDate.year": a.y,
    "dailyRange.startDate.month": a.m,
    "dailyRange.startDate.day": a.d,
    "dailyRange.endDate.year": b.y,
    "dailyRange.endDate.month": b.m,
    "dailyRange.endDate.day": b.d,
  });
  return res.data;
}

async function v4<T>(url: string, method: "GET" | "POST" | "PUT", data?: unknown, params?: Record<string, unknown>): Promise<T> {
  const res = await getGbpOAuth().request<T>({ url: `${V4}/${url}`, method, data, params });
  return res.data;
}

export interface GoogleReview {
  name: string; // accounts/<a>/locations/<l>/reviews/<r>
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  starRating?: string;
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string };
}

/** Newest reviews first, up to `max` (Google pages by 50). */
export async function listReviews(accountName: string, locationName: string, max = 100): Promise<GoogleReview[]> {
  const out: GoogleReview[] = [];
  let pageToken: string | undefined;
  do {
    const data = await v4<{ reviews?: GoogleReview[]; nextPageToken?: string }>(
      `${accountName}/${locationName}/reviews`,
      "GET",
      undefined,
      { pageSize: 50, orderBy: "updateTime desc", ...(pageToken ? { pageToken } : {}) },
    );
    out.push(...(data.reviews ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken && out.length < max);
  return out.slice(0, max);
}

export async function putReply(reviewName: string, comment: string): Promise<void> {
  await v4(`${reviewName}/reply`, "PUT", { comment });
}

export async function createLocalPost(accountName: string, locationName: string, body: Record<string, unknown>): Promise<{ name?: string; searchUrl?: string }> {
  return v4(`${accountName}/${locationName}/localPosts`, "POST", body);
}

export async function renameLocation(locationName: string, title: string): Promise<void> {
  await getGbpLocationsClient().locations.patch({ name: locationName, updateMask: "title", requestBody: { title } });
}
