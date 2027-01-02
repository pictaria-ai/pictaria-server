import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import { loadConfig } from '../../src/config.mjs';
import { createVoiceRoutes } from '../../src/routes/voice.mjs';
import { resolveOpenAiSpeech } from '../../src/voice/openAiSpeech.mjs';
import { resolveTtsIdentity, synthesizeSpeech } from '../../src/voice/tts.mjs';

// A made-up OpenAI on loopback, reached by Node's real WebSocket client. The
// address Pictaria asks for is recorded, and the connection always goes to
// loopback instead.

const KEY = 'made-up-key';
const ANSWER = 'This photo was taken near Lake Tahoe.';
const COULD_NOT_SPEAK = 'OpenAI could not speak this answer.';
const COULD_NOT_CONNECT =
  'Could not connect to OpenAI speech. Check the server’s internet connection, then your OpenAI key and account.';
const KEY_REJECTED = 'OpenAI rejected the API key. Check it in Pictaria Server under Settings → AI Providers.';

const audio = (...bytes) => ({ type: 'response.output_audio.delta', delta: Buffer.from(bytes).toString('base64') });
const done = (status = 'completed', details = null) => ({
  type: 'response.done',
  response: { status, status_details: details },
});

// `onRequest(api)` runs when the text arrives. `api.say` sends messages back.
async function fakeOpenAi(t, onRequest, { onUpgrade, onSettings = (api) => api.say({ type: 'session.updated' }) } = {}) {
  const seen = { addresses: [], options: [], requests: [], events: [], closed: 0, disconnected: 0 };
  const sockets = new Set();
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('end', () => socket.end());
    socket.on('close', () => { seen.disconnected += 1; });
    seen.requests.push({ url: request.url, headers: request.headers });
    if (onUpgrade) {
      onUpgrade(socket);
      return;
    }
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const api = {
      socket,
      say: (...messages) => {
        for (const message of messages) {
          const raw = typeof message === 'string' || Buffer.isBuffer(message);
          socket.write(frame(raw ? message : JSON.stringify(message)));
        }
      },
    };
    api.say({ type: 'session.created' });
    let pending = Buffer.alloc(0);
    socket.on('data', (data) => {
      pending = Buffer.concat([pending, data]);
      for (let next = readFrame(pending); next; next = readFrame(pending)) {
        pending = next.rest;
        if (next.opcode === 8) {
          seen.closed += 1;
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        const event = JSON.parse(next.payload);
        seen.events.push(event);
        if (event.type === 'session.update') {
          onSettings(api);
        } else {
          onRequest(api);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });
  const { port } = server.address();
  const webSocketImpl = class extends WebSocket {
    constructor(address, options) {
      seen.addresses.push(address);
      seen.options.push(options);
      const { pathname, search } = new URL(address);
      super(`ws://127.0.0.1:${port}${pathname}${search}`, options);
    }
  };
  return { seen, webSocketImpl };
}

// A Buffer goes out as a binary message, a string as a text message.
function frame(content) {
  const payload = Buffer.from(content);
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10);
  header[0] = Buffer.isBuffer(content) ? 0x82 : 0x81;
  if (payload.length < 126) {
    header[1] = payload.length;
  } else if (payload.length < 65536) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

// Messages from a client are masked. The ones sent here are under 64 KiB.
function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const short = buffer[1] & 0x7f;
  const maskAt = short === 126 ? 4 : 2;
  if (buffer.length < maskAt + 4) return null;
  const length = short === 126 ? buffer.readUInt16BE(2) : short;
  const end = maskAt + 4 + length;
  if (buffer.length < end) return null;
  const mask = buffer.subarray(maskAt, maskAt + 4);
  const payload = Buffer.from(buffer.subarray(maskAt + 4, end)).map((byte, index) => byte ^ mask[index % 4]);
  return { opcode: buffer[0] & 0x0f, payload: payload.toString(), rest: buffer.subarray(end) };
}

function voiceConfig(overrides) {
  return {
    ttsProvider: 'openai',
    openAiApiKey: KEY,
    openAiTtsModel: 'gpt-realtime-2.1-mini',
    openAiTtsVoice: 'coral',
    openAiTtsSpeed: 1.17,
    openAiTtsInstructions: '',
    openAiRequestTimeoutMs: 5000,
    fetchImpl: () => assert.fail('OpenAI speech no longer uses the speech endpoint'),
    ...overrides,
  };
}

async function assertFails(config, status, message) {
  await assert.rejects(synthesizeSpeech({ config, text: ANSWER }), (error) => {
    assert.equal(error.name, 'TtsProviderError');
    assert.equal(error.status, status);
    assert.equal(error.message, message);
    return true;
  });
}

async function eventually(check) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `still waiting for ${check}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('OpenAI speech collects the pieces into one WAV file', async (t) => {
  const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => {
    // A piece can end in the middle of a sample.
    api.say(
      audio(1, 2, 3),
      audio(4),
      { type: 'response.output_audio_transcript.delta', delta: 'This' },
      audio(5, 6),
      done(),
    );
  });
  const result = await synthesizeSpeech({
    config: voiceConfig({ webSocketImpl }),
    text: ANSWER,
    format: 'mp3',
  });

  assert.equal(result.contentType, 'audio/wav');
  assert.equal(result.provider, 'openai');
  assert.equal(result.model, 'gpt-realtime-2.1-mini');
  assert.equal(result.voice, 'coral');
  const wav = result.audio;
  assert.equal(wav.length, 50);
  assert.equal(wav.toString('latin1', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 42);
  assert.equal(wav.toString('latin1', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1, 'PCM');
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('latin1', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 6);
  assert.deepEqual([...wav.subarray(44)], [1, 2, 3, 4, 5, 6]);

  // The exact requests the live check sends to OpenAI.
  assert.deepEqual(seen.events, [
    {
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        audio: { output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'coral', speed: 1.17 } },
      },
    },
    {
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        max_output_tokens: 4096,
        instructions: 'Read the supplied text aloud exactly as written.',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: ANSWER }] }],
      },
    },
  ]);
  await eventually(() => seen.closed === 1);
});

test('audio pieces without padding are complete too', async (t) => {
  const { webSocketImpl } = await fakeOpenAi(t, (api) => api.say(
    ...['AQ', 'AgM', 'BAUG'].map((delta) => ({ type: 'response.output_audio.delta', delta })),
    done(),
  ));
  const { audio: wav } = await synthesizeSpeech({ config: voiceConfig({ webSocketImpl }), text: ANSWER });
  assert.deepEqual([...wav.subarray(44)], [1, 2, 3, 4, 5, 6]);
});

test('the OpenAI key goes only to OpenAI, and only in the Authorization header', async (t) => {
  const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => api.say(audio(1, 2), done()));
  await synthesizeSpeech({ config: voiceConfig({ webSocketImpl }), text: ANSWER, model: 'other&key=1' });

  assert.deepEqual(seen.addresses, ['wss://api.openai.com/v1/realtime?model=other%26key%3D1']);
  assert.deepEqual(seen.options, [{ headers: { Authorization: `Bearer ${KEY}` } }]);
  const [{ url, headers }] = seen.requests;
  assert.equal(headers.authorization, `Bearer ${KEY}`);
  const { authorization, ...otherHeaders } = headers;
  assert.ok(!JSON.stringify([url, otherHeaders, seen.events]).includes(KEY));
});

test('retired models and voices and high speeds are replaced when used', async (t) => {
  for (const model of [
    'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15',
    'tts-1', 'tts-1-1106', 'tts-1-hd', 'tts-1-hd-1106', '',
  ]) {
    assert.equal(resolveOpenAiSpeech({ openAiTtsModel: model }).model, 'gpt-realtime-2.1-mini');
  }
  assert.equal(resolveOpenAiSpeech({ openAiTtsModel: 'gpt-realtime-2.1' }).model, 'gpt-realtime-2.1');
  assert.equal(resolveOpenAiSpeech({ openAiTtsModel: 'gpt-realtime-2.1' }, { model: 'tts-1' }).model, 'gpt-realtime-2.1-mini');
  assert.deepEqual(resolveTtsIdentity({ ttsProvider: 'openai', openAiTtsModel: 'tts-1' }), {
    provider: 'openai',
    model: 'gpt-realtime-2.1-mini',
  });
  for (const voice of ['fable', 'nova', 'onyx', '']) {
    assert.equal(resolveOpenAiSpeech({ openAiTtsVoice: voice }).voice, 'coral');
  }
  assert.equal(resolveOpenAiSpeech({ openAiTtsVoice: 'marin' }).voice, 'marin');
  for (const [saved, used] of [[0.1, 0.25], [0.5, 0.5], [1.5, 1.5], [2, 1.5], [undefined, 1]]) {
    assert.equal(resolveOpenAiSpeech({ openAiTtsSpeed: saved }).speed, used);
  }

  const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => api.say(audio(1, 2), done()));
  const config = voiceConfig({
    webSocketImpl,
    openAiTtsModel: 'gpt-4o-mini-tts',
    openAiTtsVoice: 'nova',
    openAiTtsSpeed: 2,
    openAiTtsInstructions: 'Warm and unhurried.',
  });
  const result = await synthesizeSpeech({ config, text: ANSWER });
  assert.equal(result.model, 'gpt-realtime-2.1-mini');
  assert.equal(result.voice, 'coral');
  assert.match(seen.requests[0].url, /model=gpt-realtime-2\.1-mini$/);
  const [{ session }, { response }] = seen.events;
  assert.equal(session.audio.output.voice, 'coral');
  assert.equal(session.audio.output.speed, 1.5);
  assert.equal(
    response.instructions,
    'Read the supplied text aloud exactly as written.\nVoice style: Warm and unhurried.',
  );
  assert.equal(config.openAiTtsModel, 'gpt-4o-mini-tts', 'what the user saved is not changed');
});

test('a fresh install uses the current OpenAI speech model', () => {
  const { voice } = loadConfig({});
  assert.equal(voice.openAiTtsModel, 'gpt-realtime-2.1-mini');
  assert.deepEqual(resolveOpenAiSpeech(voice), { model: 'gpt-realtime-2.1-mini', voice: 'coral', speed: 1.17 });
});

test('an answer OpenAI does not finish is an error, never partial audio', async (t) => {
  const privateDetail = `org-made-up ${KEY} ${ANSWER}`;
  const cases = {
    'error event': [
      [audio(1, 2), { type: 'error', error: { code: 'rate_limit_exceeded', message: privateDetail } }],
      'OpenAI could not speak this answer (rate_limit_exceeded).',
    ],
    'no credit left': [
      [{ type: 'error', error: { code: 'insufficient_quota', message: privateDetail } }],
      'OpenAI could not speak this answer (insufficient_quota).',
    ],
    'error event without a code': [
      [{ type: 'error', error: { type: 'invalid_request_error', code: null, message: privateDetail } }],
      'OpenAI could not speak this answer (invalid_request_error).',
    ],
    'error code that is not a code': [[{ type: 'error', error: { code: privateDetail } }], COULD_NOT_SPEAK],
    failed: [
      [audio(1, 2), done('failed', { error: { code: 'server_error', message: privateDetail } })],
      'OpenAI could not speak this answer (server_error).',
    ],
    'failed without a code': [
      [done('failed', { error: { type: 'server_error', code: null, message: privateDetail } })],
      'OpenAI could not speak this answer (server_error).',
    ],
    incomplete: [
      [audio(1, 2), done('incomplete', { reason: 'max_output_tokens' })],
      'OpenAI could not speak this answer (max_output_tokens).',
    ],
    cancelled: [[audio(1, 2), done('cancelled')], COULD_NOT_SPEAK],
    'no audio': [[done()], COULD_NOT_SPEAK],
    'half a sample': [[audio(1, 2, 3), done()], COULD_NOT_SPEAK],
    'not JSON': [[audio(1, 2), 'made up'], COULD_NOT_SPEAK],
    'binary message': [[audio(1, 2), Buffer.from(JSON.stringify(done())), done()], COULD_NOT_SPEAK],
    'no audio data': [[audio(1, 2), { type: 'response.output_audio.delta' }, done()], COULD_NOT_SPEAK],
    'audio data that is not text': [[{ type: 'response.output_audio.delta', delta: { length: 6 } }, done()], COULD_NOT_SPEAK],
    ...Object.fromEntries(['!!!!', 'A', 'A==', 'AQIDB', 'AQIDBAUGZ', 'AQ==AQ=='].map((delta) => [
      `damaged audio data ${delta}`,
      [[audio(1, 2), { type: 'response.output_audio.delta', delta }, done()], COULD_NOT_SPEAK],
    ])),
    'no result': [[audio(1, 2), { type: 'response.done' }], COULD_NOT_SPEAK],
  };
  for (const [name, [messages, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => api.say(...messages));
      await assertFails(voiceConfig({ webSocketImpl }), 502, expected);
      await eventually(() => seen.closed === 1);
      assert.equal(seen.requests.length, 1, 'no retry');
    });
  }

  await t.test('connection lost', async (t) => {
    const { webSocketImpl } = await fakeOpenAi(t, (api) => {
      api.say(audio(1, 2));
      api.socket.end();
    });
    await assertFails(voiceConfig({ webSocketImpl }), 502, COULD_NOT_SPEAK);
  });
});

// OpenAI accepts the connection even with a wrong key, and then says so.
test('a key OpenAI rejects has its own explanation, and the answer is not sent', async (t) => {
  const { seen, webSocketImpl } = await fakeOpenAi(t, null, {
    onSettings: (api) => {
      api.say({ type: 'error', error: { code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}` } });
      api.socket.end(Buffer.from([0x88, 0x00]));
    },
  });
  await assertFails(voiceConfig({ webSocketImpl }), 502, KEY_REJECTED);
  await eventually(() => seen.disconnected === 1);
  assert.equal(seen.requests.length, 1, 'no retry');
  assert.deepEqual(seen.events.map(({ type }) => type), ['session.update']);
});

test('a connection OpenAI refuses gives one explanation, and the answer is never sent', async (t) => {
  for (const [status, mostRequests] of [
    // Some Node versions repeat the handshake themselves after a 401.
    ['401 Unauthorized', 2],
    ['404 Not Found', 1],
    ['302 Found\r\nLocation: /elsewhere', 1],
  ]) {
    const { seen, webSocketImpl } = await fakeOpenAi(t, null, {
      onUpgrade: (socket) => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`),
    });
    await assertFails(voiceConfig({ webSocketImpl }), 502, COULD_NOT_CONNECT);
    assert.equal(seen.addresses.length, 1, 'no retry by Pictaria');
    assert.ok(seen.requests.length <= mostRequests);
    assert.deepEqual(seen.events, []);
  }
  // A key that cannot be sent at all must not show up in the error either.
  const { seen, webSocketImpl } = await fakeOpenAi(t, null);
  await assertFails(voiceConfig({ webSocketImpl, openAiApiKey: 'made\nup' }), 502, COULD_NOT_CONNECT);
  assert.equal(seen.requests.length, 0);
});

// Stands in for the connection where a test needs the exact stage and time.
function scriptedConnection({ sendThrows = false, closeThrows = false } = {}) {
  const connection = { sent: [], closed: 0, socket: null };
  connection.webSocketImpl = class {
    constructor() { connection.socket = this; }
    send(message) {
      if (sendThrows) throw new Error(`made-up send failure ${KEY}`);
      connection.sent.push(JSON.parse(message).type);
    }
    close() {
      connection.closed += 1;
      if (closeThrows) throw new Error('made-up close failure');
    }
  };
  connection.say = (message) => connection.socket.onmessage({ data: JSON.stringify(message) });
  return connection;
}

test('the time limit covers every stage of an answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steps = [
    ({ socket }) => socket.onopen(),
    ({ say }) => say({ type: 'session.updated' }),
    ({ say }) => say(audio(1, 2)),
    ({ say }) => say(audio(3, 4)),
  ];
  for (let stage = 0; stage <= steps.length; stage += 1) {
    const connection = scriptedConnection();
    const failure = assertFails(
      voiceConfig({ webSocketImpl: connection.webSocketImpl, openAiRequestTimeoutMs: 5000 }),
      504,
      'OpenAI speech took too long.',
    );
    // Each step comes a second later, and none of them buys more time.
    steps.slice(0, stage).forEach((step) => {
      t.mock.timers.tick(1000);
      step(connection);
    });
    assert.deepEqual(connection.sent, ['session.update', 'response.create'].slice(0, stage));
    t.mock.timers.tick(4999 - stage * 1000);
    assert.equal(connection.closed, 0);
    t.mock.timers.tick(1);
    await failure;
    assert.equal(connection.closed, 1);
  }
});

test('Server stops waiting for OpenAI speech before Frame does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const openAiRequestTimeoutMs of [30000, 120000, 0, Number.NaN]) {
    const connection = scriptedConnection();
    const failure = assertFails(
      voiceConfig({ webSocketImpl: connection.webSocketImpl, openAiRequestTimeoutMs }),
      504,
      'OpenAI speech took too long.',
    );
    t.mock.timers.tick(24999);
    assert.equal(connection.closed, 0);
    t.mock.timers.tick(1);
    await failure;
    assert.equal(connection.closed, 1);
  }
});

// An exception that leaves a handler or the timer would stop Server.
test('a connection that throws costs one answer and nothing else', async (t) => {
  const start = (options) => {
    const connection = scriptedConnection(options);
    const answer = synthesizeSpeech({ config: voiceConfig({ webSocketImpl: connection.webSocketImpl }), text: ANSWER })
      .then(({ audio: wav }) => wav.length, ({ status, message }) => `${status} ${message}`);
    return { connection, answer };
  };

  await t.test('when it sends the settings', async () => {
    const { connection, answer } = start({ sendThrows: true });
    connection.socket.onopen();
    assert.equal(await answer, `502 ${COULD_NOT_SPEAK}`);
    assert.equal(connection.closed, 1);
  });
  await t.test('when it closes after a full answer', async () => {
    const { connection, answer } = start({ closeThrows: true });
    connection.socket.onopen();
    [{ type: 'session.updated' }, audio(1, 2), done()].forEach((message) => connection.say(message));
    assert.equal(await answer, 46);
    assert.equal(connection.closed, 1);
  });
  await t.test('when it closes after an error', async () => {
    const { connection, answer } = start({ closeThrows: true });
    connection.socket.onopen();
    connection.say({ type: 'error', error: { code: 'server_error' } });
    assert.equal(await answer, '502 OpenAI could not speak this answer (server_error).');
    assert.equal(connection.closed, 1);
  });
  await t.test('when it closes after a refusal', async () => {
    const { connection, answer } = start({ closeThrows: true });
    connection.socket.onerror();
    assert.equal(await answer, `502 ${COULD_NOT_CONNECT}`);
    assert.equal(connection.closed, 1);
  });
  await t.test('when it closes at the time limit', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { connection, answer } = start({ closeThrows: true });
    t.mock.timers.tick(5000);
    assert.equal(await answer, '504 OpenAI speech took too long.');
    assert.equal(connection.closed, 1);
  });
});

test('the time limit ends the real connection too', async (t) => {
  const silent = {
    'before it opens': [null, { onUpgrade: (socket) => socket.resume() }],
    'before the settings are confirmed': [null, { onSettings: () => {} }],
    'in the middle of an answer': [(api) => api.say(audio(1, 2)), {}],
  };
  for (const [name, [onRequest, fixture]] of Object.entries(silent)) {
    await t.test(name, async (t) => {
      const { seen, webSocketImpl } = await fakeOpenAi(t, onRequest, fixture);
      await assertFails(
        voiceConfig({ webSocketImpl, openAiRequestTimeoutMs: 100 }),
        504,
        'OpenAI speech took too long.',
      );
      // True at any speed: whatever was connected by then is gone.
      await eventually(() => seen.disconnected === seen.requests.length);
    });
  }
});

test('OpenAI speech stays within what Frame accepts', async (t) => {
  const quarter = Buffer.alloc(1024 * 1024 * 1.125).toString('base64');
  const piece = { type: 'response.output_audio.delta', delta: quarter };

  await t.test('the largest accepted answer', async (t) => {
    const { webSocketImpl } = await fakeOpenAi(t, (api) => api.say(piece, piece, piece, piece, done()));
    const { audio: wav } = await synthesizeSpeech({ config: voiceConfig({ webSocketImpl }), text: ANSWER });
    assert.equal(wav.length, 4.5 * 1024 * 1024 + 44);
    assert.ok(wav.length < 5 * 1024 * 1024);
  });
  await t.test('too much audio', async (t) => {
    const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => api.say(piece, piece, piece, piece, audio(1, 2)));
    await assertFails(voiceConfig({ webSocketImpl }), 502, COULD_NOT_SPEAK);
    await eventually(() => seen.closed === 1);
  });
  await t.test('one message that is too large', async (t) => {
    const { seen, webSocketImpl } = await fakeOpenAi(t, (api) => {
      api.say({ type: 'made.up', filler: 'x'.repeat(2 * 1024 * 1024) });
    });
    await assertFails(voiceConfig({ webSocketImpl }), 502, COULD_NOT_SPEAK);
    await eventually(() => seen.closed === 1);
  });
});

test('a missing OpenAI key is reported without opening a connection', async () => {
  const webSocketImpl = class {
    constructor() { assert.fail('no connection without a key'); }
  };
  await assertFails(voiceConfig({ webSocketImpl, openAiApiKey: '' }), 503, 'OPENAI_API_KEY is not configured.');
});

test('the speech route sends WAV, and keeps the answer and the key out of activity and errors', async (t) => {
  const speak = async (onRequest, text = ANSWER) => {
    const { seen, webSocketImpl } = await fakeOpenAi(t, onRequest);
    const activity = [];
    const handler = createVoiceRoutes({
      activityLog: { voiceTts: (event) => activity.push(event) },
      config: {
        voice: voiceConfig({ webSocketImpl, openAiTtsModel: 'tts-1', openAiTtsVoice: 'onyx' }),
        providers: {},
        ambient: {},
        prompts: {},
      },
      immich: {},
      requireImmich: () => true,
    });
    const request = Readable.from([Buffer.from(JSON.stringify({ text }))]);
    request.method = 'POST';
    request.headers = { 'content-type': 'application/json' };
    const sent = {};
    await handler(request, {
      writeHead(status, headers) { Object.assign(sent, { status, headers }); },
      end(body) { sent.body = body; },
    }, new URL('http://x/api/voice/tts'));
    return { ...sent, activity, input: seen.events[1].response.input[0].content[0].text };
  };

  const spoken = await speak((api) => api.say(audio(1, 2), done()));
  assert.equal(spoken.status, 200);
  assert.equal(spoken.headers['Content-Type'], 'audio/wav');
  assert.equal(spoken.headers['X-TTS-Model'], 'gpt-realtime-2.1-mini');
  assert.equal(spoken.headers['X-TTS-Voice'], 'coral');
  assert.equal(spoken.body.length, 46);
  assert.equal(spoken.input, ANSWER);
  assert.deepEqual(spoken.activity, [
    { provider: 'openai', model: 'gpt-realtime-2.1-mini', outcome: 'succeeded', shortened: false },
  ]);

  const long = `${ANSWER} ${'PRIVATE TAIL '.repeat(50)}`;
  const shortened = await speak((api) => api.say(audio(1, 2), done()), long);
  assert.equal(shortened.status, 200);
  assert.equal(shortened.headers['Content-Type'], 'audio/wav');
  assert.equal(shortened.input, ANSWER);
  assert.deepEqual(shortened.activity, [
    { provider: 'openai', model: 'gpt-realtime-2.1-mini', outcome: 'succeeded', shortened: true },
  ]);

  const failed = await speak((api) => api.say({
    type: 'error',
    error: { code: 'invalid_api_key', message: `Incorrect key ${KEY} for: ${ANSWER}` },
  }), long);
  assert.equal(failed.status, 502);
  assert.deepEqual(JSON.parse(failed.body), {
    error: { code: 'tts_provider_error', message: KEY_REJECTED },
  });
  assert.deepEqual(failed.activity, [
    { provider: 'openai', model: 'gpt-realtime-2.1-mini', outcome: 'failed', shortened: false },
  ]);
  for (const { headers, body, activity } of [spoken, shortened, failed]) {
    const visible = JSON.stringify([headers, body.toString('latin1'), activity]);
    assert.ok(!visible.includes(KEY) && !visible.includes(ANSWER) && !visible.includes('PRIVATE TAIL'));
  }
});
