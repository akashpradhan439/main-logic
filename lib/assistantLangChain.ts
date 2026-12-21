import { ChatOpenAI } from "@langchain/openai";
import { config } from "../config.js";
import {
    defaultInferenceManager,
    getLLMModel,
    getRoutingModel,
    getToolModel,
} from "./inferenceManager.js";

// Match the existing penalty constants from lib / aiClient.ts
const REPLY_FREQUENCY_PENALTY = 0.5;
const REPLY_PRESENCE_PENALTY = 0.3;

export function getLangChainPenaltyParams(): {
    frequencyPenalty?: number;
    presencePenalty?: number;
} {
      // Google Gemini's OpenAI-compatible endpoint rejects penalty params with HTTP 400
    if (defaultInferenceManager.provider === "google") {
        return {};
    }
    return {
        frequencyPenalty: REPLY_FREQUENCY_PENALTY,
        presencePenalty: REPLY_PRESENCE_PENALTY,
    };
}

export type AssistantChatModelOptions = {
    model: string;
    temperature: number;
    maxTokens: number;
    usePenalties?: boolean;
};

/**
 * Builds a ChatOpenAI instance configured for
 the active OpenAI-compatible
 * active OpenAI-compatible inference provider.
 */
export function createAssistantChatModel({
    model,
    temperature,
    maxTokens,
    usePenalties = false,
}: AssistantChatModelOptions): ChatOpenAI {
    const defaultHeaders = defaultInferenceManager.getDefaultHeaders();
    return new ChatOpenAI({
        apiKey: config.llmApiKey,
        model,
        temperature,
        maxTokens,
        timeout: 25_000,
        maxRetries: 0,
        configuration: {
            baseURL:
                defaultInferenceManager.getBaseURL(),
            ...(defaultHeaders ? { defaultHeaders } : {}),
        },
        ...(usePenalties ?
            getLangChainPenaltyParams() : {}),
    });
}

// Convenience helpers for the three assistantcall roles:

/** Fast, deterministic model for classifyTurn JSON intent routing. */
export function createRoutingModel(): ChatOpenAI {
    return createAssistantChatModel({
        model: getRoutingModel(),
        temperature: 0,
        maxTokens: 120,
        usePenalties: false,
    });
}

/** Main model for pass-1 tool calling (deterministic, no repetition penalties). */
export function createToolCallingModel():
    ChatOpenAI {
    return createAssistantChatModel({
        model: getToolModel(),
        temperature: 0,
        maxTokens: 1024,
        usePenalties: false,
    });
}

/** Main model for final user-facing replies (with conditional penalties). */
export function createReplyModel(): ChatOpenAI {
    return createAssistantChatModel({
        model: getLLMModel(),
        temperature: 0.6,
        maxTokens: 1024,
        usePenalties: true,
    });
}

/** Deterministic model for compacting older conversation turns into a summary. */
export function createCompactionModel(): ChatOpenAI {
    return createAssistantChatModel({
        model: getLLMModel(),
        temperature: 0.2,
        maxTokens: 512,
        usePenalties: false,
    });
}