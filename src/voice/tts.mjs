import { fetchWithTimeout, RequestTimeoutError } from '../fetchWithTimeout.mjs';
import { configuredSecrets, sanitizeDiagnostic, structuredUpstreamDiagnostic } from '../diagnostics.mjs';
import { OpenAiSpeechError, resolveOpenAiSpeech, speakWithOpenAi } from './openAiSpeech.mjs';

const SUPPORTED_PROVIDERS = new Set(['openai', 'elevenlabs']);
const MAX_SPOKEN_LENGTH = 500;

// Pictaria Frame stops waiting for speech after 30 seconds. Answering earlier
// lets it show why speech failed.
const OPENAI_SPEECH_MAX_WAIT_MS = 25000;

export class TtsProviderError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'TtsProviderError';
    this.status = status;
  }
}

export async function synthesizeSpeech({ config, text, provider, model, voice, format }) {
  const { provider: selectedProvider } = resolveTtsIdentity(config, { provider, model });

  if (!selectedProvider) {
    throw new TtsProviderError('TTS provider is not configured.', 501);
  }

  if (selectedProvider === 'openai') {
    return synthesizeWithOpenAi({ config, text, model, voice });
  }

  if (selectedProvider === 'elevenlabs') {
    return synthesizeWithElevenLabs({ config, text, model, voice, format });
  }

  throw new TtsProviderError(`Unsupported TTS provider: ${selectedProvider}`, 400);
}

// Resolves only the non-secret provider/model identity used by diagnostics.
// The spoken text, voice, credentials, and provider request never cross this
// boundary.
export function resolveTtsIdentity(config, { provider, model } = {}) {
  const selectedProvider = normalizeProvider(provider || config.ttsProvider);
  const selectedModel = selectedProvider === 'openai'
    ? resolveOpenAiSpeech(config, { model }).model
    : selectedProvider === 'elevenlabs'
      ? model || config.elevenLabsTtsModel
      : null;
  return {
    provider: selectedProvider || null,
    model: selectedModel || null,
  };
}

export function normalizeProvider(value) {
  const provider = String(value || '').trim().toLowerCase();
  return SUPPORTED_PROVIDERS.has(provider) ? provider : '';
}

export function validateTtsRequest(body) {
  const text = typeof body?.text === 'string' ? body.text.trim() : '';

  if (!text) {
    return { error: 'Text is required.' };
  }

  const shortened = text.length > MAX_SPOKEN_LENGTH;
  return {
    shortened,
    value: {
      text: shortened ? shortenSpeech(text) : text,
      provider: typeof body.provider === 'string' ? body.provider : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      voice: typeof body.voice === 'string' ? body.voice : undefined,
      format: typeof body.format === 'string' ? body.format : undefined,
    },
  };
}

function shortenSpeech(text) {
  // Look one character past the limit. A mark at 500 can end a sentence,
  // but it can also be the dot in a decimal or precede a closing quote.
  const window = text.slice(0, MAX_SPOKEN_LENGTH + 1);
  // Both Unicode quote categories can close a sentence, as in German „…“.
  const ends = window.matchAll(/[.!?…．！？。]["'＂＇\p{Pi}\p{Pf}\p{Pe}]*(?=\s)/gu);
  const last = [...ends].at(-1);
  if (last) return text.slice(0, last.index + last[0].length);

  const prefix = text.slice(0, MAX_SPOKEN_LENGTH);
  const lastSpace = prefix.search(/\s+\S*$/u);
  if (lastSpace >= 0) return prefix.slice(0, lastSpace);

  // The limit counts UTF-16 code units. Keep a surrogate pair together.
  return text.codePointAt(MAX_SPOKEN_LENGTH - 1) > 0xffff ? prefix.slice(0, -1) : prefix;
}

// OpenAI speech is always WAV, so a requested format has no effect here.
async function synthesizeWithOpenAi({ config, text, model, voice }) {
  if (!config.openAiApiKey) {
    throw new TtsProviderError('OPENAI_API_KEY is not configured.', 503);
  }

  const selected = resolveOpenAiSpeech(config, { model, voice });
  let audio;

  try {
    audio = await speakWithOpenAi({
      ...selected,
      apiKey: config.openAiApiKey,
      text,
      instructions: config.openAiTtsInstructions,
      timeoutMs: openAiSpeechWaitMs(config),
      ...(config.webSocketImpl ? { WebSocketImpl: config.webSocketImpl } : {}),
    });
  } catch (error) {
    if (!(error instanceof OpenAiSpeechError)) {
      throw error;
    }
    if (error.reason === 'timeout') {
      throw openAiSpeechTimeout();
    }
    throw error.reason === 'connection' ? openAiConnectionError() : openAiSpeechError(error.code);
  }

  return {
    audio,
    contentType: 'audio/wav',
    model: selected.model,
    provider: 'openai',
    voice: selected.voice,
  };
}

function openAiSpeechWaitMs(config) {
  const configured = Number(config.openAiRequestTimeoutMs);
  return configured > 0 ? Math.min(configured, OPENAI_SPEECH_MAX_WAIT_MS) : OPENAI_SPEECH_MAX_WAIT_MS;
}

// Frame shows these sentences in place of the answer. They always go out as
// 502 or 504: Settings reads a 401 as a wrong Pictaria password, and Frame
// reads a 404 as an outdated Pictaria Server. OpenAI's short error code is
// kept, its message is not. A rejected key gets its own sentence.
function openAiSpeechError(code) {
  if (code === 'invalid_api_key') {
    return new TtsProviderError(
      'OpenAI rejected the API key. Check it in Pictaria Server under Settings → AI Providers.',
    );
  }
  const detail = typeof code === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(code) ? ` (${code})` : '';
  return new TtsProviderError(`OpenAI could not speak this answer${detail}.`);
}

function openAiConnectionError() {
  return new TtsProviderError(
    'Could not connect to OpenAI speech. Check the server’s internet connection, then your OpenAI key and account.',
  );
}

function openAiSpeechTimeout() {
  return new TtsProviderError('OpenAI speech took too long.', 504);
}

async function synthesizeWithElevenLabs({ config, text, model, voice, format }) {
  if (!config.elevenLabsApiKey) {
    throw new TtsProviderError('ELEVENLABS_API_KEY is not configured.', 503);
  }

  const selectedVoice = voice || config.elevenLabsVoiceId;
  if (!selectedVoice) {
    throw new TtsProviderError('ELEVENLABS_VOICE_ID is not configured.', 503);
  }

  const selectedModel = model || config.elevenLabsTtsModel;
  const selectedFormat = format || config.elevenLabsOutputFormat;
  const url = new URL(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(selectedVoice)}`);
  url.searchParams.set('output_format', selectedFormat);

  let response;

  try {
    response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': config.elevenLabsApiKey,
        },
        body: JSON.stringify({
          text,
          model_id: selectedModel,
        }),
      },
      config.elevenLabsRequestTimeoutMs,
      'ElevenLabs TTS request',
    );
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      throw new TtsProviderError(error.message, 504);
    }
    throw new TtsProviderError(sanitizeDiagnostic(error instanceof Error ? error.message : error, {
      secrets: configuredSecrets(config),
      fallback: 'ElevenLabs TTS request failed.',
    }));
  }

  if (!response.ok) {
    throw new TtsProviderError(
      await readProviderError(response, 'ElevenLabs TTS request failed.', configuredSecrets(config)),
      response.status,
    );
  }

  return {
    audio: Buffer.from(await response.arrayBuffer()),
    contentType: contentTypeForElevenLabsFormat(selectedFormat),
    model: selectedModel,
    provider: 'elevenlabs',
    voice: selectedVoice,
  };
}

async function readProviderError(response, fallback, secrets) {
  try {
    const body = await response.json();
    return structuredUpstreamDiagnostic(body, { secrets, fallback });
  } catch {
    return fallback;
  }
}

function contentTypeForElevenLabsFormat(format) {
  return String(format).startsWith('pcm_') ? 'audio/pcm' : 'audio/mpeg';
}
