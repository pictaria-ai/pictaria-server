import assert from 'node:assert/strict';
import test from 'node:test';

import {
  configuredSecrets,
  sanitizeDiagnostic,
  structuredUpstreamDiagnostic,
} from '../src/diagnostics.mjs';

test('diagnostics redact exact, encoded, and echoed-header credentials', () => {
  const secret = 'test:key/+ value';
  const encoded = encodeURIComponent(secret);
  const formEncoded = new URLSearchParams({ value: secret }).toString().slice('value='.length);
  const base64 = Buffer.from(secret).toString('base64');
  const diagnostic = sanitizeDiagnostic(
    `exact=${secret} encoded=${encoded} form=${formEncoded} b64=${base64} Authorization: Bearer unknown-header-value`,
    { secrets: [secret] },
  );
  assert.doesNotMatch(diagnostic, /test:key|test%3Akey|dGVzdDprZXkvKyB2YWx1ZQ/i);
  assert.doesNotMatch(diagnostic, /unknown-header-value/);
  assert.match(diagnostic, /\[redacted\]/);
});

test('diagnostics redact a configured value whatever whitespace or control characters it holds', () => {
  for (const secret of [
    'first-part\nsecond-part',
    'first-part\r\nsecond-part',
    'first-part\tsecond-part',
    'first-part   second-part',
    'first-part \u0000\u0001\u007f second-part',
    'first-part\u00a0second-part',
    '  first-part second-part',
    'first-part second-part\n',
    '\t first-part\n\n second-part \r\n',
  ]) {
    const trimmed = secret.trim();
    for (const echoed of [
      secret,
      trimmed,
      `Bearer ${secret}`,
      encodeURIComponent(secret),
      encodeURIComponent(trimmed),
      new URLSearchParams({ value: trimmed }).toString().slice('value='.length),
      Buffer.from(secret).toString('base64'),
      Buffer.from(trimmed).toString('base64url'),
    ]) {
      const diagnostic = sanitizeDiagnostic(`"${echoed}" was refused`, { secrets: [secret] });
      assert.match(diagnostic, /^"(?:Bearer )? ?\[redacted\] ?" was refused$/, JSON.stringify({ secret, echoed }));
    }
    for (const header of ['Authorization: Bearer ', 'x-api-key: ', 'xi-api-key=']) {
      const diagnostic = sanitizeDiagnostic(`${header}${secret}, status 400`, { secrets: [secret] });
      assert.match(diagnostic, /^[\w-]+(?:: |= ?)\[redacted\] ?, status 400$/, JSON.stringify({ secret, header }));
    }
  }
});

test('diagnostics redact every part of configured values that overlap', () => {
  for (const [text, secrets] of [
    ['sent shared-start-and-more', ['shared-start', 'shared-start-and-more']],
    ['sent first-middle-last', ['first-middle', 'middle-last']],
    ['sent again again\nagain', ['again\nagain']],
  ]) {
    assert.equal(sanitizeDiagnostic(text, { secrets }), 'sent [redacted]');
  }
});

test('diagnostics redact an echoed header even when a configured value matches its name', () => {
  for (const [text, secret, expected] of [
    ['x-api-key: unknown-value', 'api-key', 'x-[redacted]: [redacted]'],
    ['api key=unknown-value', 'api key', '[redacted]=[redacted]'],
    ['Authorization: Bearer unknown-value, status 400', 'bearer', 'Authorization: [redacted], status 400'],
    ['Authorization: Bearer unknown-value', 'auth', '[redacted]orization: [redacted]'],
  ]) {
    assert.equal(sanitizeDiagnostic(text, { secrets: [secret] }), expected);
  }
});

test('diagnostics keep the text around a configured value', () => {
  for (const secret of ['made-up-value', 'made-up-value ', ' made-up-value\n']) {
    assert.equal(
      sanitizeDiagnostic('Authorization: Bearer made-up-value was refused', { secrets: [secret] }),
      'Authorization: [redacted] was refused',
    );
    assert.equal(
      sanitizeDiagnostic('key made-up-value was refused', { secrets: [secret] }),
      'key [redacted] was refused',
    );
  }
  // A value that would be too short once trimmed keeps its spaces.
  assert.equal(
    sanitizeDiagnostic('key "red " was refused', { secrets: ['red '] }),
    'key "[redacted]" was refused',
  );
  // Blank and very short values would match ordinary text.
  assert.equal(
    sanitizeDiagnostic('a b  c was refused', { secrets: ['', '    ', '\n\n\n\n', 'a\n\n\nb', undefined, null] }),
    'a b c was refused',
  );
});

test('diagnostics redact the encoded forms of a blank configured value', () => {
  for (const secret of ['    ', ' \t\n ']) {
    for (const echoed of [
      encodeURIComponent(secret),
      new URLSearchParams({ value: secret }).toString().slice('value='.length),
      Buffer.from(secret).toString('base64'),
      Buffer.from(secret).toString('base64url'),
    ]) {
      assert.equal(
        sanitizeDiagnostic(`value ${echoed} was refused`, { secrets: [secret] }),
        'value [redacted] was refused',
      );
    }
  }
});

test('diagnostics redact configured values from the fallback text', () => {
  for (const [secret, fallback, expected] of [
    ['first\nsecond', 'failed: first\nsecond', 'failed: [redacted]'],
    ['red\t', 'key "red\t" failed', 'key "[redacted]" failed'],
    ['  ab  ', '  ab  ', '[redacted]'],
    ['    ', '    ', '[redacted]'],
  ]) {
    assert.equal(sanitizeDiagnostic(' \n', { secrets: [secret], fallback }), expected);
    assert.equal(structuredUpstreamDiagnostic({}, { secrets: [secret], fallback }), expected);
  }
});

test('diagnostics redact configured values with special or accented characters in any case', () => {
  for (const secret of ['a.*+?^${}()|[]\\/b', 'Schlüssel-Größe', 'ключ-значение', 'key-😀-key']) {
    for (const echoed of [secret, secret.replace(/[a-zа-яü]/g, (letter) => letter.toUpperCase())]) {
      assert.equal(sanitizeDiagnostic(`value ${echoed} was refused`, { secrets: [secret] }), 'value [redacted] was refused');
    }
  }
});

test('diagnostics stay fast on long repetitive input', () => {
  const started = performance.now();
  assert.equal(sanitizeDiagnostic('a'.repeat(1_000_000), { secrets: ['a'.repeat(10_000)] }), '[redacted]');
  const separate = sanitizeDiagnostic('demo '.repeat(500_000), { secrets: ['demo'], maxBytes: 64 });
  assert.match(separate, /^(?:\[redacted\] )+/);
  // Normally far below a second, so the limit leaves room for a busy machine.
  assert.ok(performance.now() - started < 5_000);
});

test('configuredSecrets finds integration credentials without collecting ordinary settings', () => {
  assert.deepEqual(
    configuredSecrets({ immichApiKey: 'immich-test', providers: { p: { apiKey: 'provider-test', modelName: 'not-secret' } } }).sort(),
    ['immich-test', 'provider-test'],
  );
});

test('structured upstream diagnostics allowlist fields, redact, and stay byte bounded', () => {
  const diagnostic = structuredUpstreamDiagnostic({
    code: 'bad_auth',
    error: { message: `key echoed: ${'secret-value'} ${'x'.repeat(2000)}` },
    request: { headers: { Authorization: 'must-not-survive' } },
    stack: 'must-not-survive',
  }, { secrets: ['secret-value'], maxBytes: 160 });
  assert.match(diagnostic, /code: bad_auth/);
  assert.match(diagnostic, /\[redacted\]/);
  assert.doesNotMatch(diagnostic, /must-not-survive/);
  assert.ok(Buffer.byteLength(diagnostic, 'utf8') <= 160);
});
