import assert from "node:assert/strict";
import test from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { createScoutAgent, runScoutOnce, SCOUT_AGENT_NAME } from "../src/agents/scout.js";
import {
  createOllamaProvider,
  OLLAMA_DEFAULT_PROVIDER_ID,
} from "../src/omega/provider.js";

test("createOllamaProvider configures local Ollama endpoint without an API key", () => {
  const provider = createOllamaProvider();
  assert.equal(provider.id, OLLAMA_DEFAULT_PROVIDER_ID);
});

test("RepoNightmare Scout has no write, shell, GitHub, or filesystem tools", () => {
  const scout = createScoutAgent();
  assert.equal(scout.spec.name, SCOUT_AGENT_NAME);
  assert.deepEqual(scout.tools, []);
  assert.deepEqual(scout.spec.tools, []);
  assert.equal(scout.spec.sandbox?.mode, "none");
});

test("Omega runs RepoNightmare Scout deterministically with scriptedModel", async () => {
  const mockProvider = scriptedModel({
    id: "scripted-scout",
    turns: ["Scout ready: zero issues reported in dry-run."],
  });

  const result = await runScoutOnce({
    input: "Report readiness status in one sentence.",
    provider: mockProvider,
  });

  assert.equal(result.content, "Scout ready: zero issues reported in dry-run.");
  assert.equal(mockProvider.calls, 1);
  assert.equal(result.toolResults.length, 0);
});
