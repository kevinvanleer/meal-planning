import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { GenerateContentConfig } from '@google/genai';
import { z } from 'zod';
import { ImportError } from './errors.ts';
import type { ModelUsage } from './types.ts';

export type ModelRequest = {
  tier: 'lite' | 'flash';
  prompt: string;
  jsonSchema?: unknown;
  file?: { data: string; mimeType: string };
  search?: boolean;
  thinking?: 'low';
  signal?: AbortSignal;
  onUsage?: (usage: ModelUsage) => void;
};

export type ModelResponse = { text: string; sourceUrls: string[]; usage?: ModelUsage };

export type ModelCaller = (request: ModelRequest) => Promise<ModelResponse>;

let client: GoogleGenAI | null = null;

export function generationConfig({ jsonSchema, search, thinking, signal }: ModelRequest): GenerateContentConfig {
  return {
    abortSignal: signal ?? AbortSignal.timeout(90_000),
    ...(jsonSchema ? { responseMimeType: 'application/json', responseJsonSchema: jsonSchema } : {}),
    ...(search ? { tools: [{ googleSearch: {} }] } : {}),
    ...(thinking ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
  };
}

const vertexCaller: ModelCaller = async (request) => {
  const { tier, prompt, file } = request;
  client ??= new GoogleGenAI({
    enterprise: true,
    project: process.env.GOOGLE_CLOUD_PROJECT,
    location: process.env.VERTEX_LOCATION || 'global',
  });
  const model =
    tier === 'lite'
      ? process.env.GEMINI_MODEL_LITE || 'gemini-3.5-flash-lite'
      : process.env.GEMINI_MODEL_FLASH || 'gemini-3.8-flash';
  const response = await client.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [...(file ? [{ inlineData: file }] : []), { text: prompt }] }],
    config: generationConfig(request),
  });
  const usage = response.usageMetadata;
  const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  return {
    text: response.text ?? '',
    sourceUrls: chunks.flatMap((chunk) => (chunk.web?.uri ? [chunk.web.uri] : [])),
    usage: {
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    },
  };
};

let caller = vertexCaller;

export function setModelCaller(replacement: ModelCaller | null): void {
  caller = replacement ?? vertexCaller;
}

export async function callModel(request: ModelRequest): Promise<ModelResponse> {
  try {
    const response = await caller(request);
    if (response.usage) request.onUsage?.(response.usage);
    return response;
  } catch (cause) {
    throw new ImportError('model_failed', 'The AI model call failed', { cause });
  }
}

export async function askStructured<T>(
  schema: z.ZodType<T>,
  request: Omit<ModelRequest, 'tier' | 'jsonSchema'>,
  tiers: ModelRequest['tier'][] = ['lite', 'flash'],
): Promise<T> {
  const jsonSchema = z.toJSONSchema(schema);
  let failure: unknown;
  for (const tier of tiers) {
    const { text } = await callModel({ ...request, tier, jsonSchema });
    try {
      return schema.parse(JSON.parse(text));
    } catch (error) {
      failure = error;
    }
  }
  throw new ImportError('invalid_model_response', 'The AI model returned an invalid response', { cause: failure });
}
