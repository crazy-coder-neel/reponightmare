import { chatCompletionsModel } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";

export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
export const OLLAMA_DEFAULT_MODEL = "qwen2.5:3b";
export const OLLAMA_DEFAULT_PROVIDER_ID = "ollama-qwen";

export interface OllamaProviderOptions {
  readonly id?: string;
  readonly baseUrl?: string;
  readonly model?: string;
}

export function createOllamaProvider(
  options: OllamaProviderOptions = {}
): ModelProvider {
  return chatCompletionsModel({
    id: options.id ?? OLLAMA_DEFAULT_PROVIDER_ID,
    baseUrl: options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL,
    model: options.model ?? OLLAMA_DEFAULT_MODEL,
  });
}
