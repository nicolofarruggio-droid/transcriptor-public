import { config, getKeys } from '../config.js';
import { SonioxClient } from './soniox.js';
import { DeepgramClient } from './deepgram.js';
import { SttError } from './base.js';

export { SttError };

export const PROVIDER_LABELS = { soniox: 'Soniox', deepgram: 'Deepgram' };

/**
 * Creates a client for the chosen provider.
 * @param {'soniox'|'deepgram'} provider
 * @param {{languages:string[], keyterms?:string[], sampleRate:number, strict?:boolean}} opts
 */
export function createSttClient(provider, { languages, keyterms = [], sampleRate, strict = true }) {
  const keys = getKeys();
  if (provider === 'soniox') {
    if (!keys.soniox) throw new SttError('The Soniox API key is missing.', { fatal: true });
    return new SonioxClient({
      apiKey: keys.soniox,
      url: config.sonioxUrl,
      model: config.sonioxModel,
      languages,
      keyterms,
      sampleRate,
      strict,
    });
  }
  if (provider === 'deepgram') {
    if (!keys.deepgram) throw new SttError('The Deepgram API key is missing.', { fatal: true });
    return new DeepgramClient({
      apiKey: keys.deepgram,
      url: config.deepgramUrl,
      model: config.deepgramModel,
      languages,
      keyterms,
      sampleRate,
    });
  }
  throw new SttError('No transcription service configured: add a Soniox or Deepgram API key.', {
    fatal: true,
  });
}
