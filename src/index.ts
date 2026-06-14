#!/usr/bin/env node

/**
 * Knowledge Curator MCP Server (local, no API cost)
 *
 * Fact-checks Markdown/Obsidian notes using:
 *   - a local LLM via Ollama (claim extraction + evidence entailment)
 *   - free, key-less evidence: Wikipedia + DuckDuckGo
 *
 * Unlike a naive "more search hits = true" heuristic, the LLM actually reads each
 * source and decides whether it SUPPORTS, CONTRADICTS, or is IRRELEVANT to the claim.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import * as fs from "fs/promises";
import * as path from "path";
import { execSync } from "child_process";
import { chatJSON, activeModel, type ChatMessage } from "./ollama.js";
import { gatherSources, type Source } from "./search.js";

// ── Types ────────────────────────────────────────────────────────────────────

type Verdict = "verified" | "needs_citation" | "incorrect" | "unverifiable";

interface FactCheckResult {
  claim: string;
  verdict: Verdict;
  confidence: number;
  reasoning: string;
  sources: Source[];
  suggestion?: string;
  originalLine: number;
}

interface DocumentAnalysis {
  filePath: string;
  totalClaims: number;
  verified: number;
  needsCitation: number;
  incorrect: number;
  unverifiable: number;
  results: FactCheckResult[];
}

// ── Tool definitions ──────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "fact_check_document",
    description:
      "Fact-check a Markdown/Obsidian note using a local LLM (Ollama) and free sources (Wikipedia, DuckDuckGo). Identifies claims that are verified, contradicted, or need a citation.",
    inputSchema: {
      type: "object" as const,
      properties: {
        file_path: { type: "string", description: "Path to the Markdown file to check" },
        auto_fix: {
          type: "boolean",
          description: "Apply citations/corrections to the file (default: false)",
          default: false,
        },
        check_level: {
          type: "string",
          enum: ["basic", "thorough", "academic"],
          description: "Max number of claims to verify (basic: 5, thorough: 15, academic: 50)",
          default: "thorough",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "verify_claim",
    description: "Verify a single claim with a local LLM against free sources, returning a verdict and citations.",
    inputSchema: {
      type: "object" as const,
      properties: {
        claim: { type: "string", description: "The claim/statement to verify" },
        context: { type: "string", description: "Optional surrounding context" },
      },
      required: ["claim"],
    },
  },
  {
    name: "add_citations",
    description: "Fact-check a file and automatically insert citations for claims that need them.",
    inputSchema: {
      type: "object" as const,
      properties: {
        file_path: { type: "string", description: "Path to the Markdown file" },
        citation_style: {
          type: "string",
          enum: ["footnote", "inline", "reference"],
          description: "Citation style (currently rendered as footnotes)",
          default: "footnote",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "scan_vault_for_issues",
    description: "Scan an entire Obsidian vault and report files containing claims that are contradicted or need citations.",
    inputSchema: {
      type: "object" as const,
      properties: {
        vault_path: { type: "string", description: "Path to the Obsidian vault directory" },
        output_report: { type: "string", description: "Optional path to write the report" },
        exclude_patterns: {
          type: "array",
          items: { type: "string" },
          description: "Glob-ish patterns to skip (e.g. ['templates/*', 'daily/*'])",
        },
      },
      required: ["vault_path"],
    },
  },
  {
    name: "git_commit_corrections",
    description: "Commit corrected files to git.",
    inputSchema: {
      type: "object" as const,
      properties: {
        file_paths: { type: "array", items: { type: "string" }, description: "Files to commit" },
        message: { type: "string", description: "Optional commit message" },
      },
      required: ["file_paths"],
    },
  },
];

// ── Claim extraction (LLM) ─────────────────────────────────────────────────────

const MAX_DOC_CHARS = 8000;

/**
 * Ask the local LLM to pull out checkable factual claims, returning each as a
 * verbatim substring of the document so we can locate its line afterwards.
 */
async function extractClaims(markdown: string): Promise<Array<{ claim: string; line: number }>> {
  // Strip code blocks so we don't fact-check code.
  const cleaned = markdown.replace(/```[\s\S]*?```/g, "");
  const doc = cleaned.slice(0, MAX_DOC_CHARS);

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You extract checkable factual claims from notes. A factual claim asserts something " +
        "verifiable (dates, statistics, historical events, scientific facts, attributions). " +
        "Ignore opinions, questions, todos, and headings. Respond ONLY with JSON.",
    },
    {
      role: "user",
      content:
        `Extract the factual claims from the following text. For each, return the claim text ` +
        `copied VERBATIM (exactly as written, same language) so it can be found in the document.\n\n` +
        `Return JSON: {"claims": ["<verbatim claim>", ...]}. Max 50 claims.\n\n---\n${doc}`,
    },
  ];

  const parsed = await chatJSON<{ claims?: string[] }>(messages);
  const rawClaims = Array.isArray(parsed.claims) ? parsed.claims : [];

  const lines = markdown.split("\n");
  const seen = new Set<string>();
  const out: Array<{ claim: string; line: number }> = [];

  for (const claim of rawClaims) {
    const c = (claim ?? "").trim();
    if (!c || seen.has(c)) continue;
    seen.add(c);
    // Locate the line containing this claim (fall back to 0 if not found verbatim).
    const idx = lines.findIndex((l) => l.includes(c));
    out.push({ claim: c, line: idx === -1 ? 0 : idx + 1 });
  }
  return out;
}

// ── Verification (LLM entailment over gathered sources) ─────────────────────────

interface Judgment {
  verdict: Verdict;
  confidence: number;
  reasoning: string;
  suggestion?: string;
}

async function judgeAgainstSources(claim: string, sources: Source[], context?: string): Promise<Judgment> {
  if (sources.length === 0) {
    return {
      verdict: "unverifiable",
      confidence: 0.2,
      reasoning: "No relevant sources found in Wikipedia or DuckDuckGo.",
    };
  }

  const evidence = sources
    .map((s, i) => `[${i + 1}] ${s.title}\nURL: ${s.url}\nExcerpt: ${s.excerpt}`)
    .join("\n\n");

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a careful fact-checker. Read the evidence and decide whether it supports, " +
        "contradicts, or is insufficient for the claim. Do not use prior knowledge beyond the " +
        "evidence. Be conservative: only say 'verified' if the evidence clearly supports it, and " +
        "'incorrect' only if the evidence clearly contradicts it. Write 'reasoning' and " +
        "'suggestion' in the SAME LANGUAGE as the claim. Respond ONLY with JSON.",
    },
    {
      role: "user",
      content:
        `Claim: "${claim}"${context ? `\nContext: ${context}` : ""}\n\nEvidence:\n${evidence}\n\n` +
        `Return JSON:\n` +
        `{\n` +
        `  "verdict": "verified" | "incorrect" | "needs_citation" | "unverifiable",\n` +
        `  "confidence": 0.0-1.0,\n` +
        `  "reasoning": "<one sentence>",\n` +
        `  "suggestion": "<corrected statement, only if verdict is incorrect>"\n` +
        `}\n` +
        `- verified: evidence clearly supports the claim.\n` +
        `- incorrect: evidence clearly contradicts it (provide a corrected suggestion).\n` +
        `- needs_citation: plausible and on-topic but evidence does not directly confirm it.\n` +
        `- unverifiable: evidence is unrelated or insufficient.`,
    },
  ];

  const j = await chatJSON<Partial<Judgment>>(messages);
  const verdict: Verdict =
    j.verdict === "verified" || j.verdict === "incorrect" || j.verdict === "needs_citation"
      ? j.verdict
      : "unverifiable";
  const confidence = typeof j.confidence === "number" ? Math.max(0, Math.min(1, j.confidence)) : 0.5;
  return {
    verdict,
    confidence,
    reasoning: j.reasoning ?? "",
    suggestion: verdict === "incorrect" ? j.suggestion : undefined,
  };
}

async function verifyClaim(claim: string, context?: string): Promise<FactCheckResult> {
  const sources = await gatherSources(claim);
  const judgment = await judgeAgainstSources(claim, sources, context);
  return {
    claim,
    verdict: judgment.verdict,
    confidence: judgment.confidence,
    reasoning: judgment.reasoning,
    sources: sources.slice(0, 3),
    suggestion: judgment.suggestion,
    originalLine: 0,
  };
}

// ── Document-level orchestration ────────────────────────────────────────────────

async function factCheckDocument(filePath: string, autoFix: boolean, checkLevel: string): Promise<DocumentAnalysis> {
  const content = await fs.readFile(filePath, "utf-8");
  const claims = await extractClaims(content);

  const maxClaims = ({ basic: 5, thorough: 15, academic: 50 } as Record<string, number>)[checkLevel] ?? 15;
  const claimsToCheck = claims.slice(0, maxClaims);

  const results: FactCheckResult[] = [];
  for (const { claim, line } of claimsToCheck) {
    const result = await verifyClaim(claim);
    result.originalLine = line;
    results.push(result);
  }

  const analysis: DocumentAnalysis = {
    filePath,
    totalClaims: claims.length,
    verified: results.filter((r) => r.verdict === "verified").length,
    needsCitation: results.filter((r) => r.verdict === "needs_citation").length,
    incorrect: results.filter((r) => r.verdict === "incorrect").length,
    unverifiable: results.filter((r) => r.verdict === "unverifiable").length,
    results,
  };

  if (autoFix) {
    await fs.writeFile(filePath, applyCorrections(content, results), "utf-8");
  }
  return analysis;
}

/** Insert footnote citations for needs_citation claims and apply corrections for incorrect ones. */
function applyCorrections(content: string, results: FactCheckResult[]): string {
  let corrected = content;
  const footnotes: string[] = [];
  let footnoteIndex = 1;

  for (const result of results) {
    if (result.verdict === "needs_citation" && result.sources.length > 0) {
      const source = result.sources[0];
      const citation = `[^${footnoteIndex}]`;
      if (corrected.includes(result.claim) && !corrected.includes(`${result.claim}${citation}`)) {
        corrected = corrected.replace(result.claim, `${result.claim}${citation}`);
        footnotes.push(`[^${footnoteIndex}]: ${source.title}. ${source.url}`);
        footnoteIndex++;
      }
    }
    if (result.verdict === "incorrect" && result.suggestion) {
      corrected = corrected.replace(result.claim, result.suggestion);
    }
  }

  if (footnotes.length > 0) {
    corrected += "\n\n---\n\n## 参考文献 / References\n\n" + footnotes.join("\n");
  }
  return corrected;
}

async function scanVault(vaultPath: string, excludePatterns: string[] = []): Promise<DocumentAnalysis[]> {
  const analyses: DocumentAnalysis[] = [];

  async function walkDir(dir: string) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(vaultPath, fullPath);
      const shouldExclude = excludePatterns.some((pattern) =>
        new RegExp(pattern.replace(/\*/g, ".*")).test(relativePath),
      );
      if (shouldExclude) continue;

      if (entry.isDirectory()) {
        await walkDir(fullPath);
      } else if (entry.name.endsWith(".md")) {
        try {
          const analysis = await factCheckDocument(fullPath, false, "basic");
          if (analysis.needsCitation > 0 || analysis.incorrect > 0) analyses.push(analysis);
        } catch (error) {
          console.error(`Error analyzing ${fullPath}:`, error);
        }
      }
    }
  }

  await walkDir(vaultPath);
  return analyses;
}

function gitCommit(filePaths: string[], message: string): { success: boolean; error?: string } {
  try {
    for (const filePath of filePaths) execSync(`git add "${filePath}"`, { stdio: "pipe" });
    execSync(`git commit -m "${message}"`, { stdio: "pipe" });
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ── Verdict rendering ──────────────────────────────────────────────────────────

const VERDICT_ICON: Record<Verdict, string> = {
  verified: "✅",
  needs_citation: "📝",
  incorrect: "❌",
  unverifiable: "❓",
};

// ── MCP server ──────────────────────────────────────────────────────────────────

const server = new Server(
  { name: "knowledge-curator-mcp", version: "2.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case "fact_check_document": {
        const { file_path, auto_fix = false, check_level = "thorough" } = args as {
          file_path: string;
          auto_fix?: boolean;
          check_level?: string;
        };
        const analysis = await factCheckDocument(file_path, auto_fix, check_level);

        const report = `# Fact Check Report

**File**: ${analysis.filePath}
**Model**: ${activeModel} (local via Ollama)
**Total Claims Found**: ${analysis.totalClaims}

## Summary
- ${VERDICT_ICON.verified} Verified: ${analysis.verified}
- ${VERDICT_ICON.needs_citation} Needs Citation: ${analysis.needsCitation}
- ${VERDICT_ICON.incorrect} Incorrect: ${analysis.incorrect}
- ${VERDICT_ICON.unverifiable} Unverifiable: ${analysis.unverifiable}

## Details
${analysis.results
  .map(
    (r, i) => `
### ${i + 1}. Line ${r.originalLine} ${VERDICT_ICON[r.verdict]}

**Claim**: "${r.claim}"
**Verdict**: ${r.verdict} (${Math.round(r.confidence * 100)}% confidence)
**Reasoning**: ${r.reasoning}

${r.sources.length > 0
        ? `**Sources**:\n${r.sources.map((s) => `- [${s.title}](${s.url})\n  > ${s.excerpt.slice(0, 120)}...`).join("\n")}`
        : "**No sources found**"}
${r.suggestion ? `\n**Suggested correction**: ${r.suggestion}` : ""}`,
  )
  .join("\n---\n")}

${auto_fix ? "\n✅ Auto-corrections have been applied to the document." : ""}`;

        return { content: [{ type: "text", text: report }] };
      }

      case "verify_claim": {
        const { claim, context } = args as { claim: string; context?: string };
        const result = await verifyClaim(claim, context);
        return {
          content: [
            {
              type: "text",
              text: `# Claim Verification

**Claim**: "${claim}"
${context ? `**Context**: ${context}\n` : ""}**Model**: ${activeModel} (local via Ollama)

## Result
**Verdict**: ${VERDICT_ICON[result.verdict]} ${result.verdict}
**Confidence**: ${Math.round(result.confidence * 100)}%
**Reasoning**: ${result.reasoning}

## Sources
${result.sources.length > 0
                ? result.sources.map((s, i) => `${i + 1}. **${s.title}**\n   URL: ${s.url}\n   > ${s.excerpt}`).join("\n\n")
                : "No reliable sources found for this claim."}
${result.suggestion ? `\n## Suggested correction\n${result.suggestion}` : ""}`,
            },
          ],
        };
      }

      case "add_citations": {
        const { file_path, citation_style = "footnote" } = args as { file_path: string; citation_style?: string };
        const analysis = await factCheckDocument(file_path, false, "thorough");
        const content = await fs.readFile(file_path, "utf-8");
        await fs.writeFile(file_path, applyCorrections(content, analysis.results), "utf-8");
        return {
          content: [
            {
              type: "text",
              text: `Citations added to ${file_path}\n\nAdded ${analysis.needsCitation} citations using ${citation_style} style.`,
            },
          ],
        };
      }

      case "scan_vault_for_issues": {
        const { vault_path, output_report, exclude_patterns = [] } = args as {
          vault_path: string;
          output_report?: string;
          exclude_patterns?: string[];
        };
        const analyses = await scanVault(vault_path, exclude_patterns);

        const report = `# Vault Fact-Check Report

**Vault**: ${vault_path}
**Model**: ${activeModel} (local via Ollama)
**Scanned**: ${new Date().toISOString()}
**Files with Issues**: ${analyses.length}

## Files Requiring Attention
${analyses
  .map(
    (a, i) => `
### ${i + 1}. ${path.basename(a.filePath)}
- Path: ${a.filePath}
- Claims: ${a.totalClaims}
- Needs Citation: ${a.needsCitation}
- Incorrect: ${a.incorrect}`,
  )
  .join("\n")}

## Recommendations
${analyses.length > 0
            ? `1. Run \`fact_check_document\` on each file for detailed analysis
2. Use \`add_citations\` to automatically add references
3. Review and commit changes with \`git_commit_corrections\``
            : "✅ No issues found! Your vault is well-documented."}`;

        if (output_report) await fs.writeFile(output_report, report, "utf-8");
        return { content: [{ type: "text", text: report }] };
      }

      case "git_commit_corrections": {
        const { file_paths, message } = args as { file_paths: string[]; message?: string };
        const commitMessage = message || `docs: fact-check & add citations (${file_paths.length} files)`;
        const result = gitCommit(file_paths, commitMessage);
        return {
          content: [
            {
              type: "text",
              text: result.success
                ? `✅ Successfully committed ${file_paths.length} files\n\nMessage: ${commitMessage}`
                : `❌ Failed to commit: ${result.error}`,
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Error: ${errorMessage}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Knowledge Curator MCP Server (local, model=${activeModel}) running on stdio`);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
