const DEFAULT_MAX_BYTES = 512;
const REDACTED = '[redacted]';
const MIN_SECRET_LENGTH = 4;
// The value of a credential-shaped header, removed even if a caller forgot to
// pass the corresponding secret.
const HEADER_VALUE = /\b(?:authorization|proxy-authorization|x-api-key|xi-api-key|api[-_ ]?key)\s*[:=]\s*((?:bearer\s+)?[^\s,;)}\]]+)/gi;
const SECRET_KEY = /(?:api.?key|authorization|password|secret|token)$/i;

export function configuredSecrets(...sources) {
  const secrets = new Set();
  const seen = new WeakSet();
  const visit = (value, key = '') => {
    if (typeof value === 'string') {
      if (SECRET_KEY.test(key) && value.length >= MIN_SECRET_LENGTH) secrets.add(value);
      return;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  for (const source of sources) visit(source);
  return [...secrets];
}

export function sanitizeDiagnostic(value, { secrets = [], maxBytes = DEFAULT_MAX_BYTES, fallback = '' } = {}) {
  const collapsed = collapseWhitespace(value).trim();
  const text = collapsed || fallback;

  // Find configured values, their common encodings and header values in the
  // same unchanged text, then remove them together. Removing one kind first
  // could break up the text that another match depends on.
  const ranges = [];
  for (const match of text.matchAll(HEADER_VALUE)) {
    const end = match.index + match[0].length;
    ranges.push([end - match[1].length, end]);
  }
  const variants = secretVariants(secrets);
  if (!collapsed) {
    // The fallback is used as given, so also look for values as configured.
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH) variants.add(secret);
    }
  }
  const foldedText = foldCase(text);
  for (const variant of variants) {
    for (const range of findRanges(foldedText, foldCase(variant))) ranges.push(range);
  }
  return truncateUtf8(redactRanges(text, ranges), maxBytes);
}

// Provider error bodies are untrusted. Retain only a small stable diagnostic
// vocabulary; debug dumps, reflected headers, request objects, and stacks are
// deliberately ignored even when present in otherwise valid JSON.
export function structuredUpstreamDiagnostic(value, options = {}) {
  if (!isPlainObject(value)) return sanitizeDiagnostic('', options);
  const fields = [];
  addField(fields, 'code', value.code);
  addField(fields, 'type', value.type);
  addField(fields, 'message', value.message);
  if (typeof value.error === 'string') {
    addField(fields, 'message', value.error);
  } else if (isPlainObject(value.error)) {
    addField(fields, 'code', value.error.code);
    addField(fields, 'type', value.error.type);
    addField(fields, 'message', value.error.message);
  }
  if (typeof value.detail === 'string') {
    addField(fields, 'message', value.detail);
  } else if (isPlainObject(value.detail)) {
    addField(fields, 'code', value.detail.code);
    addField(fields, 'type', value.detail.type);
    addField(fields, 'message', value.detail.message);
  }
  return sanitizeDiagnostic(fields.join('; '), options);
}

function addField(fields, label, value) {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    if (text) fields.push(label === 'message' ? text : `${label}: ${text}`);
  }
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ');
}

// Upper case, but always as long as the text, so that positions stay valid.
function foldCase(text) {
  return text.replace(/[\u0000-\u007f]+|[^]/g, (part) => {
    const upper = part.toUpperCase();
    return upper.length === part.length ? upper : part;
  });
}

// Every occurrence, also one that starts inside the previous one, with
// overlapping and touching ones merged. This is the Knuth-Morris-Pratt search:
// its time grows with the length of the text, however repetitive the input is.
function findRanges(text, value) {
  const ranges = [];
  if (!text.includes(value)) return ranges;
  // For each position in the value: how much of its start also ends there.
  const borders = [0];
  for (let index = 1, matched = 0; index < value.length; index += 1) {
    while (matched && value[index] !== value[matched]) matched = borders[matched - 1];
    if (value[index] === value[matched]) matched += 1;
    borders.push(matched);
  }
  for (let index = 0, matched = 0; index < text.length; index += 1) {
    while (matched && text[index] !== value[matched]) matched = borders[matched - 1];
    if (text[index] === value[matched]) matched += 1;
    if (matched < value.length) continue;
    const end = index + 1;
    const previous = ranges.at(-1);
    if (previous && end - value.length <= previous[1]) previous[1] = end;
    else ranges.push([end - value.length, end]);
    matched = borders[matched - 1];
  }
  return ranges;
}

// Overlapping and touching ranges become one, so no part of any match is left.
function redactRanges(text, ranges) {
  let output = '';
  let position = 0;
  let redactedTo = -1;
  for (const [start, end] of ranges.sort((left, right) => left[0] - right[0])) {
    if (start > redactedTo) output += text.slice(position, start) + REDACTED;
    redactedTo = Math.max(redactedTo, end);
    position = redactedTo;
  }
  return output + text.slice(position);
}

// The searched text is collapsed, so a plain value is collapsed too. It is
// also trimmed, unless that makes it too short to be searched for. An encoded
// value keeps its whitespace and control characters, and HTTP trims header
// values, so every form is encoded.
function secretVariants(secrets) {
  const variants = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string') continue;
    const collapsed = collapseWhitespace(secret);
    const trimmed = collapsed.trim();
    const plain = trimmed.length >= MIN_SECRET_LENGTH ? trimmed : collapsed;
    if (plain.length >= MIN_SECRET_LENGTH) variants.add(plain);
    for (const form of new Set([secret, secret.trim(), trimmed])) {
      if (form.length < MIN_SECRET_LENGTH) continue;
      const bytes = Buffer.from(form, 'utf8');
      variants.add(encodeURIComponent(form));
      variants.add(new URLSearchParams({ value: form }).toString().slice('value='.length));
      variants.add(bytes.toString('base64'));
      variants.add(bytes.toString('base64url'));
    }
  }
  return variants;
}

function truncateUtf8(value, maxBytes) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
  if (Buffer.byteLength(value, 'utf8') <= limit) return value;
  const suffix = '…';
  let output = '';
  for (const character of value) {
    if (Buffer.byteLength(output + character + suffix, 'utf8') > limit) break;
    output += character;
  }
  return `${output}${suffix}`;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
