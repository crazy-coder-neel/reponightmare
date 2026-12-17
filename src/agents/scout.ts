import { agent, runAgent } from "@future-agi/omega-core";
import type { ModelProvider, OmegaAgent, RunOutput } from "@future-agi/omega-core";
import { OLLAMA_DEFAULT_PROVIDER_ID } from "../omega/provider.js";

export const SCOUT_AGENT_ID = "reponightmare-scout";
export const SCOUT_AGENT_NAME = "RepoNightmare Scout";

export const SCOUT_INSTRUCTIONS = [
  "You are RepoNightmare Scout, a strictly read-only repository analysis agent.",
  "You have no write, shell execution, GitHub mutation, or filesystem modification tools.",
  "Summarize observations concisely and accurately based only on the provided input.",
].join(" ");

export function createScoutAgent(
  modelId: string = OLLAMA_DEFAULT_PROVIDER_ID
): OmegaAgent {
  return agent({
    id: SCOUT_AGENT_ID,
    name: SCOUT_AGENT_NAME,
    instructions: SCOUT_INSTRUCTIONS,
    model: modelId,
    tools: [],
    memory: "off",
    learning: "off",
    sandbox: "none",
  });
}

export async function runScoutOnce(params: {
  input: string;
  provider: ModelProvider;
  timeoutMs?: number;
}): Promise<RunOutput> {
  const scout = createScoutAgent(params.provider.id);
  return runAgent(scout, params.input, {
    providers: [params.provider],
    maxTurns: 2,
    run: {
      signal: AbortSignal.timeout(params.timeoutMs ?? 30_000),
    },
  });
}
