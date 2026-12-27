import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootServer, findChrome, launchChrome, startFakeImmich } from './harness.mjs';

test('Curate settings expose only the current referee and preserve its paused choices', { timeout: 60000 }, async t => {
  if (!findChrome()) return t.skip('Chrome required');
  const dir = mkdtempSync(join(tmpdir(), 'curate-ai-browser-'));
  let server, browser, immich;
  t.after(async () => {
    await Promise.allSettled([browser?.stop(), server?.stop(), immich?.stop()]);
    rmSync(dir, { recursive: true, force: true });
  });
  immich = await startFakeImmich({ assets: [] });
  server = await bootServer(dir, { env: { IMMICH_BASE_URL: immich.base, IMMICH_API_KEY: 'synthetic',
    ENRICH_ENABLED: 'false', CURATE_REFEREE_ENABLED: 'false',
    DEFAULT_PROVIDER: 'venice', VENICE_API_KEY: 'synthetic', VENICE_MODEL: 'qwen3-vl-235b-a22b',
    OPENAI_API_KEY: 'synthetic', OPENAI_MODEL: 'gpt-4.1-mini',
    CURATE_STACK_REFEREE_ENABLED: 'true', CURATE_KEEPER_REFEREE_ENABLED: 'true' } });
  browser = await launchChrome(); const page = await browser.newPage();
  const input = key => `document.getElementById('f2-curate-${key}')`;
  const click = key => page.evaluate(`${input(key)}.click()`);
  await page.navigate(`${server.base}/settings.html#sec-curate`);
  await page.waitFor('document.querySelector(".gate-backdrop input")');
  await page.evaluate('document.querySelector(".gate-backdrop input").value="smoke-secret";document.querySelector(".gate-backdrop button").click()');
  await page.waitFor(`${input('refereeEnabled')} && document.querySelector('#sec-curate').open`);
  assert.doesNotMatch(await page.evaluate('document.querySelector("#sec-curate").textContent'), /Stack Referee|Photo Referee|Preview|embedding/i);
  assert.equal(await page.evaluate(`${input('refereeEnabled')}.disabled`), true);
  await click('burstGrouping');
  assert.equal(await page.evaluate(`${input('refereeProvider')}.disabled`), true);
  await click('burstGrouping');
  await page.evaluate(`${input('refereeProvider')}.value='cloud_anthropic';document.querySelector("#save-curate").click()`);
  await page.waitFor('document.querySelector("#note-curate").textContent.includes("Saved")');
  assert.equal(await page.evaluate("fetch('/api/settings').then(r => r.json()).then(s => s.curate.refereeProvider.value)"), 'cloud_anthropic');
});
