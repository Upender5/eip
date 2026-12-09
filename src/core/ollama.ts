import {
  CONTEXT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MAX_PROMPT_BYTES,
  type GenerationRequest,
  type GenerationResult,
  type ModelProvider,
} from './model-provider.js';

export const OLLAMA_TIMEOUT_MS = 2_000;

const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags';
const MAX_INVENTORY_BYTES = 256 * 1024;
const CHAT_URL = 'http://127.0.0.1:11434/api/chat';
const CHAT_TIMEOUT_MS = 90_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const LOCAL_MODEL = 'qwen3.5:2b';
export const LOCAL_DIGEST =
  '0689d44085e06d165161a8a9a1731344278cfb5aade63a3c3dbdb48ab54b130a';

export async function fetchOllamaInventory(
  signal?: AbortSignal,
): Promise<unknown> {
  const deadline = AbortSignal.timeout(OLLAMA_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  const response = await fetch(OLLAMA_TAGS_URL, {
    signal: requestSignal,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Local Ollama API returned HTTP ${response.status}.`);
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  const decode = (chunk?: Uint8Array): string => {
    try {
      return decoder.decode(chunk, { stream: chunk !== undefined });
    } catch (error) {
      throw new Error('Local Ollama API returned invalid UTF-8.', {
        cause: error,
      });
    }
  };
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_INVENTORY_BYTES) {
        throw new Error('Local Ollama model list exceeds 256 KiB.');
      }
      text += decode(chunk);
    }
  }
  text += decode();
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error('Local Ollama API returned invalid JSON.', {
      cause: error,
    });
  }
}

export function parseModelNames(inventory: unknown): string[] {
  if (
    typeof inventory !== 'object' ||
    inventory === null ||
    !('models' in inventory) ||
    !Array.isArray(inventory.models)
  ) {
    throw new Error('Local Ollama API returned an invalid model list.');
  }

  const names = new Set<string>();
  for (const model of inventory.models as unknown[]) {
    if (
      typeof model !== 'object' ||
      model === null ||
      !('name' in model) ||
      typeof model.name !== 'string' ||
      !model.name.trim()
    ) {
      throw new Error('Local Ollama API returned an invalid model entry.');
    }
    names.add(model.name);
  }
  return [...names].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCounter(record: Record<string, unknown>, name: string): number {
  const value = record[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Ollama returned invalid completion metrics.');
  }
  return value;
}

async function* readChatRecords(
  response: Response,
  stream: boolean,
): AsyncGenerator<string> {
  if (!response.body) throw new Error('Ollama returned an empty response.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let pending = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      throw new Error('Ollama response exceeds 256 KiB.');
    }
    pending += decoder.decode(chunk, { stream: true });
    if (!stream) continue;
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line) yield line;
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending.trim()) yield pending.trim();
}

async function parseChatResponse(
  response: Response,
  { model, maxTokens, onText }: GenerationRequest,
  signal: AbortSignal,
): Promise<GenerationResult> {
  let text = '';
  let finish: Pick<GenerationResult, 'finishReason' | 'usage'> | undefined;
  for await (const record of readChatRecords(response, Boolean(onText))) {
    signal.throwIfAborted();
    if (finish)
      throw new Error('Ollama sent data after the completion record.');
    let event: unknown;
    try {
      event = JSON.parse(record) as unknown;
    } catch {
      throw new Error('Ollama returned malformed response JSON.');
    }
    if (isRecord(event) && 'error' in event) {
      throw new Error('Ollama reported an error while generating.');
    }
    if (
      !isRecord(event) ||
      event.model !== model ||
      typeof event.done !== 'boolean' ||
      !isRecord(event.message) ||
      event.message.role !== 'assistant' ||
      typeof event.message.content !== 'string' ||
      'tool_calls' in event.message
    ) {
      throw new Error('Ollama returned an invalid chat record.');
    }
    if (event.done) {
      const reason = event.done_reason;
      if (reason !== 'stop' && reason !== 'length') {
        throw new Error('Ollama returned an invalid completion reason.');
      }
      const promptTokens = readCounter(event, 'prompt_eval_count');
      const outputTokens = readCounter(event, 'eval_count');
      if (
        outputTokens > maxTokens ||
        promptTokens + outputTokens > CONTEXT_TOKENS
      ) {
        throw new Error(
          'Ollama reported token usage over the configured limit.',
        );
      }
      finish = {
        finishReason: reason,
        usage: {
          promptTokens,
          outputTokens,
          loadMs: readCounter(event, 'load_duration') / 1e6,
          totalMs: readCounter(event, 'total_duration') / 1e6,
        },
      };
    }
    text += event.message.content;
    if (event.message.content) await onText?.(event.message.content, signal);
  }
  signal.throwIfAborted();
  if (!finish) throw new Error('Ollama response ended before completion.');
  if (!text.trim()) throw new Error('Ollama returned no answer text.');
  return { model, text, ...finish };
}

async function generate(request: GenerationRequest): Promise<GenerationResult> {
  const { model, prompt, maxTokens, onText, signal } = request;
  if (model !== LOCAL_MODEL) {
    throw new Error(
      'Generation supports only the verified local qwen3.5:2b model.',
    );
  }
  if (!prompt.trim() || Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error('Provide a nonblank prompt of at most 1,024 UTF-8 bytes.');
  }
  if (
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > MAX_OUTPUT_TOKENS
  ) {
    throw new Error('Output token limit must be an integer from 1 to 256.');
  }
  const deadline = AbortSignal.timeout(CHAT_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const inventory = await fetchOllamaInventory(requestSignal);
    if (!parseModelNames(inventory).includes(model)) {
      throw new Error(
        'Local model qwen3.5:2b is missing from the Ollama catalog.',
      );
    }
    if (
      !isRecord(inventory) ||
      !Array.isArray(inventory.models) ||
      !inventory.models.some(
        (entry: unknown) =>
          isRecord(entry) &&
          entry.name === model &&
          entry.digest === LOCAL_DIGEST,
      )
    ) {
      throw new Error(
        'The installed qwen3.5:2b digest differs from the verified local model.',
      );
    }
    requestSignal.throwIfAborted();
    const response = await fetch(CHAT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: requestSignal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: Boolean(onText),
        think: false,
        format: request.responseSchema,
        options: {
          num_ctx: CONTEXT_TOKENS,
          num_predict: maxTokens,
          temperature: 0,
        },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        'Local Ollama chat returned HTTP ' + response.status + '.',
      );
    }
    return await parseChatResponse(response, request, requestSignal);
  } catch (error) {
    signal?.throwIfAborted();
    if (
      deadline.aborted ||
      (error instanceof Error && error.name === 'TimeoutError')
    ) {
      throw new Error(
        'Ollama timed out. The catalog allows 2 seconds and generation allows 90 seconds.',
        { cause: error },
      );
    }
    if (
      error instanceof TypeError &&
      'code' in error &&
      error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
    ) {
      throw new Error('Ollama returned invalid response UTF-8.', {
        cause: error,
      });
    }
    if (error instanceof TypeError) {
      throw new Error(
        'Could not read the local Ollama API at 127.0.0.1:11434. Check that Ollama is running.',
        { cause: error },
      );
    }
    throw error;
  }
}

export const ollamaModelProvider: ModelProvider = {
  async listModels(signal) {
    return parseModelNames(await fetchOllamaInventory(signal));
  },
  generate,
};
