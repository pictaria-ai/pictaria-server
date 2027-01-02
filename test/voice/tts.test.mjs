import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeProvider, synthesizeSpeech, validateTtsRequest } from '../../src/voice/tts.mjs';

test('validates brief tts requests', () => {
  assert.deepEqual(validateTtsRequest({ text: '  Hello there. ', provider: 'openai' }), {
    shortened: false,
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

test('speech keeps the entire trimmed answer through 500 characters', () => {
  for (const length of [300, 500]) {
    const text = 'First. '.padEnd(length, 'x');
    const result = validateTtsRequest({ text: `  ${text}\n` });
    assert.equal(result.shortened, false);
    assert.equal(result.value.text, text);
  }
});

function assertShortened(text, expected) {
  const request = { text };
  const result = validateTtsRequest(request);
  assert.equal(result.shortened, true);
  assert.equal(result.value.text, expected);
  assert.equal(request.text, text);
}

test('long speech stops at the last complete sentence, even a short one', () => {
  assertShortened('Yes. '.padEnd(501, 'x'), 'Yes.');
  assertShortened(`Yes. ${'x'.repeat(599)}.`, 'Yes.');
  const four = 'One. Two! Three? '.padEnd(459, 'x') + '.';
  const five = `${four} `.padEnd(609, 'y') + '.';
  assertShortened(`${five} `.padEnd(700, 'z'), four);
});

test('a sentence must fit with its closing marks and have a real boundary', () => {
  for (const end of ['.', '!', '?', '…', '．', '！', '？', '。', '."', '?”', '!)', '…»]', '。」']) {
    const sentence = 'First. In 1998'.padStart(500 - end.length, 'x') + end;
    assertShortened(`${sentence}\nNext.`, sentence);
  }
  const atLimit = 'First. '.padEnd(498, 'x') + '3.';
  assertShortened(`${atLimit}5 km away.`, 'First.');
  assertShortened(`${atLimit}" Next.`, 'First.');
  assertShortened('He said "in 1998." She '.padEnd(600, 'x'), 'He said "in 1998."');
});

test('speech keeps closing quotes used in German at the limit', () => {
  for (const [open, close] of [['„', '“'], ['‚', '‘'], ['»', '«'], ['›', '‹']]) {
    const sentence = `Ja. ${open}`.padEnd(498, 'x') + `.${close}`;
    assertShortened(`${sentence} Weiter.`, sentence);
  }
});

test('without a complete sentence speech stops at whitespace or a whole character', () => {
  const words = 'word '.repeat(99).trimEnd();
  assertShortened(`${words} \t\nlongerword`, words);
  assertShortened('x'.repeat(501), 'x'.repeat(500));
  assertShortened(`${'x'.repeat(499)}🌕`, 'x'.repeat(499));
  assertShortened(`${'x'.repeat(498)}🌕x`, `${'x'.repeat(498)}🌕`);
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
