// arXiv and Crossref search for harden runs, which need prior work beyond what Semantic Scholar's search surfaces.
// Results carry `arXiv:<id>` / `DOI:<doi>` ids, which paper_details resolves through Semantic Scholar.

export interface LitHit {
	id: string;
	title: string;
	year?: number;
	venue?: string;
	abstract?: string;
}

const ABSTRACT_CHARS = 500;
const TIMEOUT_MS = 30_000;
const squash = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const clip = (s: string) => (s.length > ABSTRACT_CHARS ? `${s.slice(0, ABSTRACT_CHARS)}…` : s);
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e]);

/** Parse an arXiv Atom feed; the version suffix is dropped so ids resolve in Semantic Scholar. */
export function parseArxiv(xml: string): LitHit[] {
	return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
		const tag = (t: string) => unescape(squash(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(e)?.[1] ?? ""));
		const id = /<id>[^<]*abs\/([^<]+?)(v\d+)?<\/id>/.exec(e)?.[1] ?? "";
		const year = Number(tag("published").slice(0, 4)) || undefined;
		return { id: `arXiv:${id}`, title: tag("title"), year, venue: "arXiv", abstract: clip(tag("summary")) };
	});
}

interface CrossrefItem {
	DOI: string;
	title?: string[];
	issued?: { "date-parts"?: (number | null)[][] };
	"container-title"?: string[];
	abstract?: string;
}

export function parseCrossref(json: { message?: { items?: CrossrefItem[] } }): LitHit[] {
	return (json.message?.items ?? []).map((it) => ({
		id: `DOI:${it.DOI}`,
		title: squash(it.title?.[0] ?? "(untitled)"),
		year: it.issued?.["date-parts"]?.[0]?.[0] ?? undefined,
		venue: it["container-title"]?.[0],
		abstract: it.abstract ? clip(squash(it.abstract)) : undefined,
	}));
}

/** Errors propagate on purpose: the tool call fails and the agent sees the message. */
async function fetchText(host: string, path: string): Promise<string> {
	const r = await fetch(`https://${host}${path}`, { headers: { "User-Agent": "auto-research (harden literature search)" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
	if (!r.ok) throw new Error(`HTTP ${r.status} from ${host}`);
	return r.text();
}

export async function searchArxiv(query: string, limit: number): Promise<LitHit[]> {
	const q = new URLSearchParams({ search_query: `all:${query}`, max_results: String(limit), sortBy: "relevance" });
	return parseArxiv(await fetchText("export.arxiv.org", `/api/query?${q}`));
}

export async function searchCrossref(query: string, limit: number): Promise<LitHit[]> {
	const q = new URLSearchParams({ query, rows: String(limit), select: "DOI,title,issued,container-title,abstract" });
	const body = await fetchText("api.crossref.org", `/works?${q}`);
	try {
		return parseCrossref(JSON.parse(body));
	} catch {
		throw new Error(`Crossref returned a non-JSON response: ${body.slice(0, 200)}`);
	}
}

export const formatHit = (h: LitHit) =>
	`${h.id} | ${h.title} (${[h.year, h.venue].filter(Boolean).join(", ") || "n.d."})${h.abstract ? `\n  ${h.abstract}` : ""}`;
