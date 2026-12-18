import Anthropic from '@anthropic-ai/sdk';
import { getKeys } from '../config.js';

let cached = { key: undefined, client: null };

/** Anthropic client using the key from the environment or the one saved in the UI. */
export function getAnthropic() {
  const key = getKeys().anthropic || null;
  if (!cached.client || cached.key !== key) {
    try {
      cached = { key, client: key ? new Anthropic({ apiKey: key }) : new Anthropic() };
    } catch {
      throw new Error('Anthropic API key missing: add it in Settings.');
    }
  }
  return cached.client;
}

/**
 * Server-side refusal fallback: on these models a declined request is re-run on
 * the fallback model Anthropic recommends for the refusal category.
 */
export function fallbackParams(model) {
  if (/^claude-(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(model)) {
    return { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
  }
  return {};
}

/** Converts SDK errors into short messages for the UI. */
export function describeAiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Invalid Anthropic API key.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'The Anthropic API key has no access to this model or feature.';
  if (err instanceof Anthropic.NotFoundError) return `Model not found: ${err.message}`;
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic rate limit reached: try again in a few seconds.';
  if (err instanceof Anthropic.BadRequestError) return `Invalid request: ${err.message}`;
  if (err instanceof Anthropic.InternalServerError) return 'The Anthropic service is temporarily overloaded: try again.';
  if (err instanceof Anthropic.APIConnectionError) return 'Cannot reach the Anthropic API: check your connection.';
  if (err instanceof Anthropic.APIError) return `Anthropic API error (${err.status ?? '?'}): ${err.message}`;
  return err?.message || String(err);
}

/**
 * The web search tool for a model. The version with dynamic filtering (the
 * results are filtered before the model reads them) exists only on the larger
 * models; the others, Claude Haiku 5.5 among them, use the basic version.
 */
export function webSearchTool(model, maxUses) {
  const filtering = /^claude-(opus-5|opus-4-[678]|fable-5|mythos-5|sonnet-5|sonnet-4-6)/.test(model);
  return { type: filtering ? 'web_search_20260209' : 'web_search_20250305', name: 'web_search', max_uses: maxUses };
}

export const EFFORT_BY_MODE = { fast: 'low', balanced: 'medium', deep: 'high' };
export const WEB_SEARCHES_BY_MODE = { fast: 3, balanced: 5, deep: 8 };

export const LANGUAGE_NAMES = {
  it: 'Italian',
  en: 'English',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
};
