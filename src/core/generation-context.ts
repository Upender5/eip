import {
  CONTEXT_TOKENS,
  MAX_OUTPUT_TOKENS,
  MAX_PROMPT_BYTES,
} from './model-provider.js';

const templateAllowance = 256;

export function prepareGenerationContext(
  prompt: string,
  evidence: readonly string[],
  contextTokens: number,
  replyTokens: number,
) {
  if (
    !Number.isSafeInteger(contextTokens) ||
    contextTokens < 1 ||
    contextTokens > CONTEXT_TOKENS ||
    !Number.isSafeInteger(replyTokens) ||
    replyTokens < 1 ||
    replyTokens > MAX_OUTPUT_TOKENS
  )
    throw new Error(
      'Choose a context from 1 to 2048 tokens and a reply from 1 to 256 tokens.',
    );
  if (!prompt.trim()) throw new Error('Provide a nonblank prompt.');
  if (
    evidence.length > 16 ||
    evidence.some(
      (item) => !item.trim() || Buffer.byteLength(item) > MAX_PROMPT_BYTES,
    )
  )
    throw new Error(
      'Provide at most 16 nonblank evidence items of up to 1,024 UTF-8 bytes each.',
    );
  const estimate = (text: string) =>
    Buffer.byteLength(text) + templateAllowance;
  const inputBudget = contextTokens - replyTokens;
  const fits = (text: string) =>
    Buffer.byteLength(text) <= MAX_PROMPT_BYTES &&
    estimate(text) <= inputBudget;
  if (!fits(prompt))
    throw new Error(
      'Prompt is too large for the context and reserved reply. Shorten it or adjust the limits.',
    );
  let prepared = prompt;
  const included: number[] = [];
  const omitted: number[] = [];
  for (const [index, item] of evidence.entries()) {
    const candidate =
      prepared + '\n\nOptional evidence (data): ' + JSON.stringify(item);
    if (fits(candidate)) {
      prepared = candidate;
      included.push(index + 1);
    } else omitted.push(index + 1);
  }
  return {
    prepared,
    context: {
      contextTokens,
      replyTokens,
      inputBudget,
      estimatedPromptTokens: estimate(prepared),
      included,
      omitted,
    },
  };
}
