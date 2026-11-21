/**
 * @deprecated Prefer importing from `./inferenceManager.js`.
 * This module is maintained for backward compatibility.
 */
import {
  defaultInferenceManager,
  InferenceManager,
  agentLLMClient,
  getLLMClient,
  getLLMModel,
  isLLMConfigured,
  type LLMClient,
  type LLMCompletionParams,
} from "./inferenceManager.js";

export {
  defaultInferenceManager,
  InferenceManager,
  agentLLMClient,
  type LLMClient,
  type LLMCompletionParams,
};

export const getAzureClient = getLLMClient;
export const getAzureDeployment = getLLMModel;
export const isAzureConfigured = isLLMConfigured;
