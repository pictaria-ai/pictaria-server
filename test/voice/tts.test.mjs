import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeProvider, synthesizeSpeech, validateTtsRequest } from '../../src/voice/tts.mjs';

test('validates brief tts requests', () => {
  assert.deepEqual(validateTtsRequest({ text: '  Hello there. ', provider: 'openai' }), {
    value: {
      text: 'Hello there.',
      provider: 'openai',
      model: undefined,
      voice: undefined,
      format: undefined,
    },
  });
});

test('rejects missing tts text', () => {
  assert.deepEqual(validateTtsRequest({ text: '' }), {
    error: 'Text is required.',
  });
});

test('rejects long tts text', () => {
  assert.deepEqual(validateTtsRequest({ text: 'x'.repeat(501) }), {
    error: 'Text is too long for a brief photo-frame response.',
  });
});

test('normalizes provider names', () => {
  assert.equal(normalizeProvider(' OpenAI '), 'openai');
  assert.equal(normalizeProvider('ElevenLabs'), 'elevenlabs');
  assert.equal(normalizeProvider('openia'), '');
});

test('treats unsupported configured tts provider as not configured', async () => {
  await assert.rejects(
    synthesizeSpeech({
      config: {
        ttsProvider: 'openia',
      },
      text: 'Hello there.',
    }),
    (error) => {
      assert.equal(error.name, 'TtsProviderError');
      assert.equal(error.status, 501);
      assert.equal(error.message, 'TTS provider is not configured.');
      return true;
    },
  );
});

test('ElevenLabs errors expose only bounded allowlisted detail with credentials redacted', async () => {
  const secret = 'tts:test/+ key';
  await assert.rejects(
    synthesizeSpeech({
      config: {
        ttsProvider: 'elevenlabs',
        elevenLabsApiKey: secret,
        elevenLabsTtsModel: 'test-model',
        elevenLabsVoiceId: 'test-voice',
        elevenLabsOutputFormat: 'mp3_44100_128',
        elevenLabsRequestTimeoutMs: 1000,
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          body: null,
          json: async () => ({
            error: {
              code: 'bad_key',
              message: `exact ${secret}; encoded ${encodeURIComponent(secret)}; Authorization: Bearer reflected-value`,
            },
            headers: { authorization: secret },
          }),
        }),
      },
      text: 'Hello there.',
    }),
    (error) => {
      assert.equal(error.status, 401, 'ElevenLabs keeps its own status');
      assert.match(error.message, /code: bad_key/);
      assert.doesNotMatch(error.message, /tts:test|tts%3Atest|reflected-value|headers/i);
      assert.ok(Buffer.byteLength(error.message, 'utf8') <= 512);
      return true;
    },
  );
});

function openAiConfig(overrides = {}) {
  return {
    ttsProvider: 'openai',
    openAiApiKey: 'made-up-key',
    openAiTtsModel: 'gpt-4o-mini-tts',
    openAiTtsVoice: 'coral',
    openAiTtsFormat: 'mp3',
    openAiTtsSpeed: 1,
    openAiRequestTimeoutMs: 1000,
    ...overrides,
  };
}

function refusal(status, error) {
  return async () => ({ ok: false, status, body: null, json: async () => ({ error }) });
}

test('OpenAI refusals become 502 with a short reason and without the message from OpenAI', async () => {
  for (const [status, code, expected, type] of [
    [429, null, 'OpenAI could not speak this answer (insufficient_quota).', 'insufficient_quota'],
    [401, 'invalid_api_key', 'OpenAI could not speak this answer (invalid_api_key).'],
    [404, 'model_not_found', 'OpenAI could not speak this answer (model_not_found).'],
    [400, null, 'OpenAI could not speak this answer.'],
    [500, 'Echoed answer: made-up-key', 'OpenAI could not speak this answer.'],
  ]) {
    await assert.rejects(
      synthesizeSpeech({
        config: openAiConfig({ fetchImpl: refusal(status, { code, type, message: 'made-up-key and the answer' }) }),
        text: 'Hello there.',
      }),
      (error) => {
        assert.equal(error.name, 'TtsProviderError');
        assert.equal(error.status, 502);
        assert.equal(error.message, expected);
        return true;
      },
    );
  }
});

test('OpenAI connection failures and timeouts are explained without technical detail', async () => {
  await assert.rejects(
    synthesizeSpeech({
      config: openAiConfig({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED made-up-key'); } }),
      text: 'Hello there.',
    }),
    { status: 502, message: /^Could not connect to OpenAI speech\. Check your OpenAI key/ },
  );
  await assert.rejects(
    synthesizeSpeech({
      config: openAiConfig({
        openAiRequestTimeoutMs: 20,
        fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
      }),
      text: 'Hello there.',
    }),
    { status: 504, message: 'OpenAI speech took too long.' },
  );
});

test('Server stops waiting for OpenAI speech before Frame does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const openAiRequestTimeoutMs of [30000, 120000, 0, Number.NaN]) {
    const pending = synthesizeSpeech({
      config: openAiConfig({
        openAiRequestTimeoutMs,
        fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
      }),
      text: 'Hello there.',
    });
    const outcome = pending.then(() => 'answered', (error) => error.status);
    t.mock.timers.tick(25000);
    assert.equal(await outcome, 504);
  }
});
