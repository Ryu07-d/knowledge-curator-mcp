/**
 * Ollama client — local LLM access with no API cost.
 *
 * Talks to a locally running Ollama server (default http://localhost:11434).
 * Configure via env:
 *   OLLAMA_HOST   default "http://localhost:11434"
 *   OLLAMA_MODEL  default "qwen2.5:3b"  (strong instruction-following, ~1.9GB, fits a 5GB budget)
 *
 * Why qwen2.5:3b by default: fact-checking needs neutral, accurate reading and
 * reliable JSON output — a general instruct model beats a persona/style fine-tune here.
 * Swap to qwen3.5:4b or qwen2.5:7b for higher quality if you have the memory.
 */

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "qwen2.5:3b";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatOptions {
  /** Force the model to emit valid JSON (Ollama "format": "json"). */
  json?: boolean;
  /** Lower = more deterministic. Defaults to 0 for analytical tasks. */
  temperature?: number;
}

/**
 * Send a chat completion request to Ollama and return the assistant text.
 * Throws a descriptive error if the server is unreachable so the MCP host can
 * surface "is Ollama running?" instead of a cryptic fetch failure.
 */
export async function chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
  const body = {
    model: OLLAMA_MODEL,
    messages,
    stream: false as const,
    format: opts.json ? "json" : undefined,
    options: { temperature: opts.temperature ?? 0 },
  };

  let res: Response;
  try {
    res = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(
      `Cannot reach Ollama at ${OLLAMA_HOST}. Is it running? (\`ollama serve\`). ` +
        `Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 404) {
      throw new Error(
        `Ollama model "${OLLAMA_MODEL}" not found. Pull it with \`ollama pull ${OLLAMA_MODEL}\` ` +
          `or set OLLAMA_MODEL to an installed model.`,
      );
    }
    throw new Error(`Ollama request failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as { message?: { content?: string } };
  return data.message?.content ?? "";
}

/**
 * Chat with guaranteed JSON output, parsed into T.
 * Tolerates models that wrap JSON in prose or code fences.
 */
export async function chatJSON<T>(messages: ChatMessage[], temperature = 0): Promise<T> {
  const raw = await chat(messages, { json: true, temperature });
  return parseJSONLoose<T>(raw);
}

/** Extract a JSON value from model output that may include fences or stray text. */
export function parseJSONLoose<T>(raw: string): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Fall back to the first {...} or [...] block in the text.
    const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
    const candidate = match ? match[1] : trimmed;
    const start = candidate.search(/[[{]/);
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1)) as T;
    }
    throw new Error(`Failed to parse JSON from model output: ${raw.slice(0, 200)}`);
  }
}

/** The model id currently in use, for reporting in tool output. */
export const activeModel = OLLAMA_MODEL;
