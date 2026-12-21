import { config } from "../config.js";
import { defaultInferenceManager } from "./inferenceManager.js";

const REQUEST_TIMEOUT_MS = 60000;
const MAX_HTML_CHARS = 25_000;

export interface EventResult {
  title: string;
  date: string;
  time?: string;
  venue?: string;
  address?: string;
  link?: string;
  source?: string;
  price?: string;
  imageUrl?: string;
}

type RawScraperEvent = {
  title?: unknown;
  date?: unknown;
  time?: unknown;
  venue?: unknown;
  address?: unknown;
  url?: unknown;
  link?: unknown;
  source?: unknown;
  price?: unknown;
  imageUrl?: unknown;
};

function s(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return undefined;
  return trimmed;
}

function normalize(raw: RawScraperEvent): EventResult | null {
  const title = s(raw.title);
  const date = s(raw.date);
  if (!title || !date) return null;

  const result: EventResult = { title, date };
  const time = s(raw.time);
  const venue = s(raw.venue);
  const address = s(raw.address);
  const link = s(raw.url ?? raw.link);
  const source = s(raw.source);
  const price = s(raw.price);
  const imageUrl = s(raw.imageUrl);

  if (time) result.time = time;
  if (venue) result.venue = venue;
  if (address) result.address = address;
  if (link) result.link = link;
  if (source) result.source = source;
  if (price) result.price = price;
  if (imageUrl) result.imageUrl = imageUrl;
  return result;
}

function normalizeEvents(rawEvents: unknown): EventResult[] {
  if (!Array.isArray(rawEvents)) return [];
  const out: EventResult[] = [];
  const seen = new Set<string>();
  for (const event of rawEvents as RawScraperEvent[]) {
    if (!event || typeof event !== "object") continue;
    const normalized = normalize(event);
    if (!normalized) continue;
    const key = `${normalized.title.toLowerCase()}|${normalized.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= 10) break;
  }
  return out;
}

export type EventsScraperDeps = {
  fetchImpl?: typeof fetch;
  complete?: typeof defaultInferenceManager.complete;
  isConfigured?: () => boolean;
  scraperServiceUrl?: string;
};

/**
 * Fetches cached events or rendered HTML from the scraper sidecar and extracts
 * events with one inference call on cache miss. Returns [] on any failure so
 * the caller degrades gracefully.
 */
export async function scrapeGoogleEvents(
  query: string,
  location: string | null,
  deps: EventsScraperDeps = {}
): Promise<EventResult[]> {
  if (!query || query.trim().length === 0) return [];
  const baseUrl = (deps.scraperServiceUrl ?? config.scraperServiceUrl).replace(/\/$/, "");
  if (!baseUrl) return [];

  const fetchImpl = deps.fetchImpl ?? fetch;
  const complete =
    deps.complete ?? ((params) => defaultInferenceManager.complete(params));
  const isConfigured =
    deps.isConfigured ?? (() => defaultInferenceManager.isConfigured());

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let data: unknown;
  try {
    const res = await fetchImpl(`${baseUrl}/scrape`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, location: location ?? "" }),
    });

    if (!res.ok) return [];
    data = (await res.json()) as unknown;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }

  if (!data || typeof data !== "object") return [];
  const payload = data as { source?: unknown; events?: unknown; html?: unknown };

  if (payload.source === "cache" && Array.isArray(payload.events)) {
    return normalizeEvents(payload.events);
  }

  const html = payload.html;
  if (typeof html !== "string" || !html) return [];
  if (!isConfigured()) return [];

  try {
    const raw = await complete({
      systemPrompt:
        'Extract Google Events from supplied HTML. Return JSON {"events":[{"title":string,"date":string,"time"?:string,"venue"?:string,"address"?:string,"url"?:string,"source"?:string,"price"?:string,"imageUrl"?:string}]}. Use only data present in HTML.',
      userPrompt: html.slice(0, MAX_HTML_CHARS),
      maxTokens: 3000,
      temperature: 0,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw) as { events?: unknown };
    const events = normalizeEvents(parsed.events);

    if (events.length > 0) {
      // Best-effort cache write-back so subsequent identical queries avoid
      // both Playwright rendering and LLM extraction.
      void fetchImpl(`${baseUrl}/cache`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, location: location ?? "", events }),
      }).catch(() => {});
    }

    return events;
  } catch {
    return [];
  }
}
