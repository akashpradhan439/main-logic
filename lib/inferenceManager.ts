import OpenAI from "openai";
import { config } from "../config.js";

export type LLMCompletionParams = {
  systemPrompt: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  /** When provided, the completion is streamed and each token delta is emitted
   * live as it arrives. The full text is still accumulated and returned. */
  onToken?: (delta: string) => void;
  /** Whether to request JSON object output format (defaults to true). */
  jsonMode?: boolean;
};

export type LLMClient = {
  provider: string;
  complete(params: LLMCompletionParams): Promise<string>;
};

export type InferenceConfig = {
  apiKey?: string;
  baseURL?: string;
  routingModel?: string;
  model?: string;
  providerName?: string;
  defaultHeaders?: Record<string, string>;
};

/**
 * Modular Inference Manager supporting any OpenAI-compatible endpoint
 * (Google Gemini, OpenAI, Groq, Ollama, DeepSeek, Azure Foundry, etc.).
 */
export class InferenceManager {
  private client: OpenAI | null = null;
  private apiKey: string;
  private baseURL: string;
  private model: string;
  private explicitProvider: string | undefined;
  private defaultHeaders: Record<string, string> | undefined;
  private routingModel: string;

  constructor(cfg?: InferenceConfig) {
    this.apiKey = cfg?.apiKey ?? config.llmApiKey;
    this.baseURL = cfg?.baseURL ?? config.llmBaseUrl;
    this.model = cfg?.model ?? config.llmModel;
    this.routingModel = cfg?.routingModel ?? config.llmRoutingModel ?? this.model;
    this.explicitProvider = cfg?.providerName;
    this.defaultHeaders = cfg?.defaultHeaders;
  }

  /**
   * Detected provider name (e.g. "google", "azure", "groq", "openai", "openai-compatible", or "none")
   */
  public get provider(): string {
    if (this.explicitProvider) return this.explicitProvider;
    if (!this.apiKey) return "none";
    const url = this.baseURL.toLowerCase();
    if (
      url.includes("generativelanguage.googleapis.com") ||
      url.includes("google") ||
      this.model.toLowerCase().includes("gemini")
    ) {
      return "google";
    }
    if (url.includes("openai.azure.com") || url.includes("services.ai.azure.com")) return "azure";
    if (url.includes("groq.com")) return "groq";
    if (url.includes("deepseek.com")) return "deepseek";
    if (url.includes("api.openai.com")) return "openai";
    if (url.includes("localhost") || url.includes("127.0.0.1")) return "local";
    return "openai-compatible";
  }

  public getModel(): string {
    return this.model;
  }

  public getRoutingModel(): string {
    return this.routingModel;
  }

  public getBaseURL(): string {
    return this.baseURL;
  }

  public isConfigured(): boolean {
    return !!(this.apiKey && this.baseURL);
  }

  public getDefaultHeaders(): Record<string, string> | undefined {
    if (this.provider === "azure") {
      return { ...(this.defaultHeaders ?? {}), "api-key": this.apiKey };
    }
    return this.defaultHeaders;
  }

  /**
   * Lazily instantiates and returns the OpenAI-compatible SDK client.
   */
  public getClient(): OpenAI | null {
    if (!this.isConfigured()) return null;
    if (this.client) return this.client;

    const defaultHeaders = this.getDefaultHeaders();
    this.client = new OpenAI({
      apiKey: this.apiKey,
      baseURL: this.baseURL,
      ...(defaultHeaders ? { defaultHeaders } : {}),
      timeout: 25_000,
      maxRetries: 0,
    });
    return this.client;
  }

  /**
   * Performs an inference completion with optional live token streaming and JSON mode.
   */
  public async complete({
    systemPrompt,
    userPrompt,
    maxTokens = 2048,
    temperature = 0.5,
    onToken,
    jsonMode = true,
  }: LLMCompletionParams): Promise<string> {
    const client = this.getClient();
    if (!client) {
      throw new Error(
        `Inference provider not configured. Please set GEMINI_API_KEY (or LLM_API_KEY) and LLM_BASE_URL.`
      );
    }

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    const responseFormat = jsonMode ? { type: "json_object" as const } : undefined;

    // Streaming path: surface live token deltas while accumulating the full text
    if (onToken) {
      let full = "";
      let hasEmittedTokens = false;
      try {
        const stream = await client.chat.completions.create({
          model: this.model,
          max_tokens: maxTokens,
          temperature,
          ...(responseFormat ? { response_format: responseFormat } : {}),
          stream: true,
          messages,
        });

        for await (const chunk of stream) {
          const delta = chunk.choices[0]?.delta?.content ?? "";
          if (delta) {
            full += delta;
            hasEmittedTokens = true;
            try {
              onToken(delta);
            } catch {
              /* never let a UI consumer error break inference */
            }
          }
        }
        if (full.trim()) return full;
      } catch (streamErr) {
        console.warn(
          "[InferenceManager] Streaming failed:",
          streamErr instanceof Error ? streamErr.message : streamErr
        );
        // If tokens were already emitted to the consumer, do not make an untracked second call that would produce divergent output.
        if (hasEmittedTokens) {
          if (jsonMode) {
            try {
              JSON.parse(full);
              return full;
            } catch {
              throw streamErr;
            }
          }
          return full;
        }
        // If stream failed before any tokens were emitted (e.g. streaming not supported by endpoint), fall through to non-streaming
      }
    }

    // Non-streaming completion
    const result = await client.chat.completions.create({
      model: this.model,
      max_tokens: maxTokens,
      temperature,
      ...(responseFormat ? { response_format: responseFormat } : {}),
      messages,
    });

    return result.choices[0]?.message?.content ?? "{}";
  }
}

// Global default singleton inference manager
export const defaultInferenceManager = new InferenceManager();

export function getLLMClient(): OpenAI | null {
  return defaultInferenceManager.getClient();
}

export function getLLMModel(): string {
  return defaultInferenceManager.getModel();
}

export function getRoutingModel(): string {
  return defaultInferenceManager.getRoutingModel();
}

export function isLLMConfigured(): boolean {
  return defaultInferenceManager.isConfigured();
}

export const agentLLMClient: LLMClient = {
  get provider() {
    return defaultInferenceManager.provider;
  },
  async complete(params: LLMCompletionParams): Promise<string> {
    return defaultInferenceManager.complete(params);
  },
};
