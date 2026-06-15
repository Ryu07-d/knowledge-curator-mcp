# Case study: from a pile of PDFs to a fact-checked knowledge base — fully local

This walks through a realistic workflow: **ingest documents into Markdown, then
fact-check the claims** — without sending anything to a paid cloud LLM.

```
PDFs / notes ──▶ [ ingest: OCR → Markdown ] ──▶ [ knowledge-curator-mcp: fact-check ] ──▶ trusted notes
                  (local, see below)              (local LLM + free web sources)
```

`knowledge-curator-mcp` is the second half. The first half (OCR) is a solved,
commodity problem, so just pick an existing local tool that matches your documents.

---

## Step 1 — Ingest: turn documents into Markdown (locally)

Plain text extraction (`markitdown`, `pdftotext`) only works on *digital* PDFs with
embedded text. Many real PDFs are **scanned, photographed, or have text rendered as
vector outlines** — those extract to *nothing* and need OCR. Two local, private options:

| Your documents | Suggested tool |
| --- | --- |
| Clean image PDFs, quick jobs | A lightweight script: render pages with PyMuPDF, OCR each with a small vision model via [Ollama](https://ollama.com) (e.g. `qwen3-vl:4b`). ~30s/page, fits a 5 GB memory budget. |
| Tables, forms, handwriting, or "keep the original layout searchable" | A layout-aware pipeline like [ahnafnafee/local-llm-pdf-ocr](https://github.com/ahnafnafee/local-llm-pdf-ocr) (Surya layout detection + alignment + searchable-PDF output) or [imanoop7/Ollama-OCR](https://github.com/imanoop7/Ollama-OCR). |

Either way you end up with Markdown — and everything stayed on your machine.

> **Privacy boundary (important):** Step 1 is fully offline. **Step 2 is not.**
> Fact-checking sends the *claim text and keywords* to Wikipedia and DuckDuckGo to
> find evidence. Use it on content you intend to publish anyway — not on private or
> sensitive documents (medical records, contracts, personal data).

## Step 2 — Fact-check the Markdown

Point your MCP client at `knowledge-curator-mcp` and ask it to verify a claim or a
whole file. The server extracts claims with a local LLM, gathers free evidence, and —
crucially — has the LLM **read the evidence and judge it**, instead of just counting
search hits.

### A claim that is wrong

> Verify: 日本の首都は大阪である。 *(“Osaka is the capital of Japan.”)*

```
**Verdict**: ❌ incorrect (90% confidence)
**Reasoning**: Evidence clearly contradicts the claim that '日本の首都は大阪である'.
**Sources**:
  - Wikipedia: 大阪市 — https://ja.wikipedia.org/wiki/大阪市
  - Wikipedia: 首都圏 (日本) — https://ja.wikipedia.org/wiki/首都圏_(日本)
**Suggested correction**: 日本の首都は東京である。
```

The server didn't just find pages *mentioning* Osaka — a naive "hit counter" would
have called this **verified** because three sources matched. The local LLM read the
excerpts, saw they describe Osaka as a major city but **not** the capital, and
returned `incorrect` with a fix.

### The verdicts you'll see

| Verdict | Meaning | What to do |
| --- | --- | --- |
| ✅ `verified` | Evidence clearly supports it | Nothing |
| ❌ `incorrect` | Evidence contradicts it | Apply the suggested correction |
| 📝 `needs_citation` | Plausible & on-topic, not directly confirmed | Add the cited source (`add_citations` can do this) |
| ❓ `unverifiable` | No relevant free evidence | Check manually; free sources are shallow on niche/recent topics |

### Whole-document and vault workflows

- `fact_check_document` runs the same loop over every claim in a file.
- `add_citations` inserts footnotes for `needs_citation` claims automatically.
- `scan_vault_for_issues` walks an Obsidian vault and reports the files that need attention.
- `git_commit_corrections` commits the cleaned-up files.

## When this is (and isn't) the right tool

**Good fit**
- Blog posts, newsletters, articles — fact-check before publishing.
- Encyclopedic / general-knowledge claims (dates, places, well-known science).
- Anyone who wants zero API cost and notes that never touch a cloud LLM.

**Not a good fit**
- Private/sensitive documents (see the privacy boundary above).
- Cutting-edge or niche claims with no Wikipedia/DuckDuckGo coverage → expect `unverifiable`.
- Final authority on high-stakes facts — treat it as a fast first pass, not a replacement for an expert.

## Tuning

- Bigger model = better judgments. Default `qwen2.5:3b` is fast; set `OLLAMA_MODEL=qwen3.5:4b`
  or `qwen2.5:7b` for tougher material.
- `WIKI_LANG` switches the Wikipedia edition (`en`, `ja`, …).
- `check_level` (`basic` / `thorough` / `academic`) caps how many claims are checked per run.
