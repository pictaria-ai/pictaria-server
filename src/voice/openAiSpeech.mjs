// OpenAI reads answers aloud only through its Realtime API: a WebSocket that
// returns raw audio in pieces. Each answer gets its own connection.

export const OPENAI_SPEECH_MODEL = 'gpt-realtime-2.1-mini';

const REALTIME_URL = 'wss://api.openai.com/v1/realtime';
const READ_ALOUD = 'Read the supplied text aloud exactly as written.';

// Saved settings can still name these. OpenAI shuts the models down on
// January 6, 2027, and the Realtime API does not have the voices.
const RETIRED_MODELS = new Set([
  'gpt-4o-mini-tts',
  'gpt-4o-mini-tts-2025-03-20',
  'gpt-4o-mini-tts-2025-12-15',
  'tts-1',
  'tts-1-1106',
  'tts-1-hd',
  'tts-1-hd-1106',
]);
const RETIRED_VOICES = new Set(['fable', 'nova', 'onyx']);
const DEFAULT_VOICE = 'coral';
const MIN_SPEED = 0.25;
const MAX_SPEED = 1.5;

const SAMPLE_RATE = 24000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const WAV_HEADER_BYTES = 44;
// Pictaria Frame refuses audio above 5 MiB. This leaves room and is about 98
// seconds, far longer than a 500-character answer.
const MAX_AUDIO_BYTES = 4.5 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 2 * 1024 * 1024;

// The values really used, which are also the ones diagnostics show. What the
// user saved stays as it is.
export function resolveOpenAiSpeech(config, { model, voice } = {}) {
  const wantedModel = model || config.openAiTtsModel || OPENAI_SPEECH_MODEL;
  const wantedVoice = voice || config.openAiTtsVoice || DEFAULT_VOICE;
  const speed = Number(config.openAiTtsSpeed);
  return {
    model: RETIRED_MODELS.has(wantedModel) ? OPENAI_SPEECH_MODEL : wantedModel,
    voice: RETIRED_VOICES.has(wantedVoice) ? DEFAULT_VOICE : wantedVoice,
    speed: Number.isFinite(speed) ? Math.min(MAX_SPEED, Math.max(MIN_SPEED, speed)) : 1,
  };
}

// `reason` is 'connection', 'timeout' or 'failed'. `code` is OpenAI's own
// error code, if it sent one. OpenAI's message stays out: it can repeat parts
// of the key, the account or the answer.
export class OpenAiSpeechError extends Error {
  constructor(reason, code = null) {
    super(`OpenAI speech: ${reason}`);
    this.name = 'OpenAiSpeechError';
    this.reason = reason;
    this.code = code;
  }
}

// Returns one complete WAV file, or throws. Never partial audio, and no retry.
export function speakWithOpenAi({
  apiKey,
  text,
  model,
  voice,
  speed,
  instructions = '',
  timeoutMs,
  WebSocketImpl = WebSocket,
}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let audioBytes = 0;
    let opened = false;
    let socket = null;
    const timer = setTimeout(() => finish(new OpenAiSpeechError('timeout')), timeoutMs);

    // The only way out, so the connection is closed on every path. Later
    // events find no handlers.
    function finish(error) {
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(wavFile(chunks, audioBytes));
      }
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        try {
          socket.close();
        } catch {
          // The answer is settled either way.
        }
      }
    }

    // An exception that leaves a handler would stop Server, so it costs only
    // this answer.
    function guarded(handle) {
      return (event) => {
        try {
          handle(event);
        } catch {
          fail();
        }
      };
    }

    function fail(code) {
      finish(new OpenAiSpeechError('failed', code));
    }

    // A refused connection carries no status or reason. OpenAI reports a wrong
    // key differently: it accepts the connection and sends an error event.
    // Node's client may itself repeat a handshake once after a 401. The text
    // has not been sent by then.
    function disconnected() {
      finish(new OpenAiSpeechError(opened ? 'failed' : 'connection'));
    }

    function send(event) {
      socket.send(JSON.stringify(event));
    }

    function receive(data) {
      if (typeof data !== 'string' || data.length > MAX_MESSAGE_CHARS) {
        fail();
        return;
      }
      const event = JSON.parse(data);
      if (event.type === 'session.updated') {
        send(readAloudRequest(text, instructions));
      } else if (event.type === 'response.output_audio.delta') {
        const chunk = decodeAudio(event.delta);
        audioBytes += chunk.length;
        if (audioBytes > MAX_AUDIO_BYTES) {
          fail();
          return;
        }
        chunks.push(chunk);
      } else if (event.type === 'error') {
        fail(errorCode(event.error));
      } else if (event.type === 'response.done') {
        const { status, status_details: details } = event.response;
        if (status !== 'completed') {
          fail(errorCode(details?.error) || details?.reason);
        } else if (audioBytes === 0 || audioBytes % 2 !== 0) {
          fail();
        } else {
          finish();
        }
      }
    }

    try {
      socket = new WebSocketImpl(`${REALTIME_URL}?model=${encodeURIComponent(model)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
    } catch {
      disconnected();
      return;
    }
    socket.onopen = guarded(() => {
      opened = true;
      // Speed can only be set for the session, so this goes first and the
      // text waits for its confirmation.
      send(sessionSettings(voice, speed));
    });
    socket.onmessage = guarded(({ data }) => receive(data));
    socket.onerror = disconnected;
    socket.onclose = disconnected;
  });
}

// Buffer.from skips what it can't decode, which would leave a gap in the
// answer. Encoding the result again shows whether anything was lost.
function decodeAudio(delta) {
  const withoutPadding = (encoded) => encoded.replace(/={1,2}$/, '');
  if (typeof delta === 'string') {
    const chunk = Buffer.from(delta, 'base64');
    if (withoutPadding(chunk.toString('base64')) === withoutPadding(delta)) {
      return chunk;
    }
  }
  throw new Error('damaged audio data');
}

// OpenAI leaves the code empty for some errors and then names only the type.
function errorCode(error) {
  return error?.code || error?.type;
}

function sessionSettings(voice, speed) {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      output_modalities: ['audio'],
      audio: { output: { format: { type: 'audio/pcm', rate: SAMPLE_RATE }, voice, speed } },
    },
  };
}

function readAloudRequest(text, style) {
  return {
    type: 'response.create',
    response: {
      output_modalities: ['audio'],
      max_output_tokens: 4096,
      instructions: style ? `${READ_ALOUD}\nVoice style: ${style}` : READ_ALOUD,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
    },
  };
}

// OpenAI sends bare 16-bit mono samples. Players need the header in front.
function wavFile(chunks, audioBytes) {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + audioBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); // length of the format block
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32); // bytes per sample
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(audioBytes, 40);
  return Buffer.concat([header, ...chunks]);
}
