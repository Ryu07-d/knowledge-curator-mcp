/**
 * Free, key-less evidence sources for fact-checking.
 *
 * - Wikipedia REST/Action API: search + article intro extract (no key, generous limits).
 * - DuckDuckGo Instant Answer API: best-effort abstract (no key). Often empty for
 *   narrow claims, so it supplements Wikipedia rather than replacing it.
 *
 * Both degrade gracefully: a network error returns [] instead of throwing, so a
 * single flaky source never fails the whole fact-check run.
 */

export interface Source {
  title: string;
  url: string;
  excerpt: string;
}

const WIKI_LANG = process.env.WIKI_LANG ?? "ja";
const USER_AGENT = "knowledge-curator-mcp/2.0 (local fact-checker; +https://github.com/)";

async function getJSON(url: string): Promise<any | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Search Wikipedia and return the intro extract of the top matches.
 * Uses generator=search + prop=extracts so each result carries real article
 * prose (not just an HTML snippet), which gives the LLM something to reason over.
 */
export async function searchWikipedia(query: string, limit = 3): Promise<Source[]> {
  const keywords = extractKeywords(query);
  if (!keywords) return [];

  const api = `https://${WIKI_LANG}.wikipedia.org/w/api.php`;
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: keywords,
    gsrlimit: String(limit),
    prop: "extracts|info",
    exintro: "1",
    explaintext: "1",
    inprop: "url",
    format: "json",
    formatversion: "2",
    origin: "*",
  });

  const data = await getJSON(`${api}?${params.toString()}`);
  const pages: any[] = data?.query?.pages ?? [];
  if (!Array.isArray(pages)) return [];

  return pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((p) => ({
      title: `Wikipedia: ${p.title}`,
      url: p.fullurl ?? `https://${WIKI_LANG}.wikipedia.org/wiki/${encodeURIComponent(p.title)}`,
      excerpt: (p.extract ?? "").slice(0, 600).trim(),
    }))
    .filter((s) => s.excerpt.length > 0);
}

/** DuckDuckGo Instant Answer — free, no key. Returns at most one abstract. */
export async function searchDuckDuckGo(query: string): Promise<Source[]> {
  const params = new URLSearchParams({
    q: query,
    format: "json",
    no_html: "1",
    no_redirect: "1",
    skip_disambig: "1",
  });
  const data = await getJSON(`https://api.duckduckgo.com/?${params.toString()}`);
  if (!data) return [];

  const out: Source[] = [];
  if (data.AbstractText && data.AbstractURL) {
    out.push({
      title: data.Heading ? `DuckDuckGo: ${data.Heading}` : "DuckDuckGo",
      url: data.AbstractURL,
      excerpt: String(data.AbstractText).slice(0, 600),
    });
  }
  return out;
}

/** Gather evidence from all free sources, de-duplicated by URL. */
export async function gatherSources(query: string, limit = 3): Promise<Source[]> {
  const [wiki, ddg] = await Promise.all([searchWikipedia(query, limit), searchDuckDuckGo(query)]);
  const seen = new Set<string>();
  const merged: Source[] = [];
  for (const s of [...wiki, ...ddg]) {
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    merged.push(s);
  }
  return merged;
}

/** Reduce a claim sentence to a few content keywords for search. */
function extractKeywords(claim: string): string {
  return claim
    .replace(/[。、！？「」『』（）()[\]【】,.!?]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .slice(0, 6)
    .join(" ")
    .trim();
}
