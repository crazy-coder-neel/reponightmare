import assert from "node:assert/strict";
import { runScoutOnce } from "../src/agents/scout.js";
import {
  createOllamaProvider,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_DEFAULT_MODEL,
} from "../src/omega/provider.js";

async function main(): Promise<void> {
  const tagsUrl = OLLAMA_DEFAULT_BASE_URL.replace(/\/v1$/, "/api/tags");

  try {
    const res = await fetch(tagsUrl, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) {
      console.log(`SKIP: Ollama responded with HTTP ${res.status} at ${tagsUrl}`);
      return;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`SKIP: Ollama not reachable at ${tagsUrl} (${msg})`);
    return;
  }

  const provider = createOllamaProvider();
  const result = await runScoutOnce({
    input: "Reply with exactly: OMEGA_OLLAMA_OK",
    provider,
  });

  const text =
    typeof result.content === "string"
      ? result.content.trim()
      : JSON.stringify(result.content);
  assert.ok(text.length > 0, "Expected non-empty response from Ollama");
  console.log(`PASS (${OLLAMA_DEFAULT_MODEL}): ${text}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
