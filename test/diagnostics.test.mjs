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
      assert.match(diagnostic, /^[\w-]+: \[redacted\] ?, status 400$/, JSON.stringify({ secret, header }));
    }
  }
});

test('diagnostics redact the longer of two configured values that share a beginning', () => {
  assert.equal(
    sanitizeDiagnostic('sent shared-start-and-more', { secrets: ['shared-start', 'shared-start-and-more'] }),
    'sent [redacted]',
  );
});

test('diagnostics leave ordinary text alone when a configured value is blank or very short', () => {
  assert.equal(
    sanitizeDiagnostic('a b  c was refused', { secrets: ['', '    ', '\n\n\n\n', 'a\n\n\nb', undefined, null] }),
    'a b c was refused',
  );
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
