import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../../src/enrich/repository.mjs';
import { sampleOutput } from '../enrich/helpers.mjs';
import { bootServer, findChrome, launchChrome } from './harness.mjs';

const shot = async (page, name) => {
  if (!process.env.PICTARIA_TEST_SCREENSHOTS) return;
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(process.env.PICTARIA_TEST_SCREENSHOTS, `${name}.png`), Buffer.from(data, 'base64'));
};
const sizes = [['desktop', 1280, 900], ['phone', 390, 844]];
const signIn = async page => {
  await page.waitFor('document.querySelector(".gate-backdrop input")');
  await page.evaluate('document.querySelector(".gate-backdrop input").value="smoke-secret"; document.querySelector(".gate-backdrop button").click()');
  await page.waitFor('!document.querySelector(".gate-backdrop")');
};

// Real server and pages with a made-up library and a made-up provider that
// holds its answers. Only the rare states of the Enrich page are filled in.
test('AI requests at once: set per provider in Settings, shown on the Enrich page', { timeout: 60000 }, async t => {
  if (!findChrome()) return t.skip('Chrome required');
  const dir = mkdtempSync(join(tmpdir(), 'request-limit-browser-'));
  const ids = Array.from({ length: 12 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  const held = [];
  let server, browser, hold = true;
  const fake = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fake').pathname;
    for await (const _ of request);
    const json = value => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (path.endsWith('/chat/completions')) {
      const answer = (refuse = false) => {
        if (refuse) { response.writeHead(429); return response.end('rate limit'); }
        json({ choices: [{ message: { content: JSON.stringify(sampleOutput()) } }] });
      };
      return hold ? held.push(answer) : answer();
    }
    if (path.includes('/thumbnail')) { response.writeHead(200, { 'Content-Type': 'image/jpeg' }); return response.end(Buffer.from('synthetic photo')); }
    const id = ids.find(value => path === `/api/assets/${value}`);
    if (id) return json({ id, type: 'IMAGE', isArchived: false, isTrashed: false, tags: [] });
    if (path === '/api/server/version') return json({ major: 4, minor: 0, patch: 0 });
    if (path === '/api/server/ping') return json({ res: 'pong' });
    return json([]);
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await Promise.allSettled([browser?.stop(), server?.stop()]);
    fake.closeAllConnections(); await new Promise(resolve => fake.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${fake.address().port}`;
  const repo = new Repository(join(dir, 'enrichment.sqlite'));
  try {
    repo.initSchema();
    repo.recordJobRun({ title: 'Older run', provider: 'local_lmstudio', model: 'synthetic-model',
      promptVersion: 'v1', taxonomyVersion: 'v1', status: 'failed', error: 'Connection failed',
      startedAt: '2026-01-01T12:00:00Z', finishedAt: '2026-01-01T12:01:00Z', counters: null, log: [] });
  } finally { repo.close(); }
  server = await bootServer(dir, { env: { ENRICH_ENABLED: 'true', IMMICH_BASE_URL: base, IMMICH_API_KEY: 'synthetic',
    DEFAULT_PROVIDER: 'local_lmstudio', LMSTUDIO_BASE_URL: `${base}/v1`, LMSTUDIO_MODEL: 'synthetic-model' } });
  browser = await launchChrome(); const page = await browser.newPage();

  // --- Settings → AI Providers ---
  await page.navigate(`${server.base}/settings.html#sec-providers`);
  await signIn(page);
  const field = key => `document.querySelector("#f2-providers-${key}RequestLimit")`;
  const type = async (key, value) => page.evaluate(`(()=>{const i=${field(key)};i.value="${value}";i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const message = key => page.evaluate(`(()=>{const m=document.querySelector("#f2-providers-${key}RequestLimit-message");return m.hidden?'':m.textContent})()`);
  const save = () => page.evaluate('document.querySelector("#save-providers").click()');
  const note = () => page.evaluate('document.querySelector("#note-providers").textContent');
  const stored = () => JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).enrich;
  await page.waitFor(`${field('lmStudio')}?.value === "1"`);
  const cards = await page.evaluate(`[...document.querySelectorAll('#fields-providers [data-type=requests]')].map(input=>{
    let head=input.closest('.field');while(head&&!head.classList.contains('sub-head'))head=head.previousElementSibling;
    const box=input.closest('.field');const link=box.querySelector('a');
    return {card:head.textContent,label:box.querySelector('label').firstChild.textContent.trim(),value:input.value,text:box.querySelector('.setting-desc').firstChild.textContent,link:link.textContent,href:link.href};})`);
  assert.deepEqual(cards.map(card => card.card), ['LM Studio', 'OpenAI-compatible', 'Ollama', 'Ollama Cloud', 'OpenAI', 'OpenRouter', 'Venice', 'Claude (Anthropic)']);
  for (const card of cards) {
    assert.equal(card.label, 'AI requests at once');
    assert.equal(card.value, '1');
    assert.match(card.text, /^How many photos Enrich may send at once, from 1 to 16\. The default is 1\. \S/);
    assert.match(card.link, /’s (docs|plans) ↗$/);
    assert.match(card.href, /^https:/);
  }
  assert.equal(await message('lmStudio'), '');
  await type('lmStudio', '4'); await type('openAi', '4');
  assert.equal(await message('lmStudio'), 'Applies to Enrich only. More requests at once need more memory on your model server. With very large images, fewer are sent. If runs time out or keep stopping, lower this number.');
  assert.equal(await message('openAi'), 'Applies to Enrich only. More requests at once reach your provider’s rate limits sooner, and the run then stops. The price per photo stays the same. With very large images, fewer are sent. If runs keep stopping, lower this number.');
  for (const [name, width, height] of sizes) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.evaluate(`${field('lmStudio')}.scrollIntoView({block:"center"})`);
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, name);
    await shot(page, `request-limit-settings-${name}`);
  }
  for (const value of ['0', '17', '20', '2.5', '-1']) {
    await type('openAi', value);
    assert.equal(await message('openAi'), 'Enter a whole number from 1 to 16.');
    assert.equal(await page.evaluate(`${field('openAi')}.getAttribute('aria-invalid')`), 'true');
    await save();
    assert.equal(await note(), 'Not saved. Check the number above.');
    assert.equal(await page.evaluate(`document.activeElement === ${field('openAi')}`), true);
    assert.deepEqual(stored(), {}, 'nothing is saved');
  }
  await shot(page, 'request-limit-invalid');
  await type('openAi', '16'); await save();
  await page.waitFor('document.querySelector("#note-providers").textContent.startsWith("Saved")');
  assert.deepEqual(stored(), { lmStudioRequestLimit: 4, openAiRequestLimit: 16 });
  // An empty field goes back to 1 and leaves no saved number.
  await type('openAi', ''); await save();
  await page.waitFor(`${field('openAi')}.value === "1"`);
  assert.deepEqual(stored(), { lmStudioRequestLimit: 4 });

  // A rejected key together with a wait says when it can be verified.
  const shown = status => page.evaluate(`aiConnectionMessage(${JSON.stringify({ state: 'paused', message: 'The key was rejected.', ...status })})`);
  const retryAt = Date.now() + 60 * 60_000;
  assert.match(await shown({ reason: 'auth', retryAt }), /^The key was rejected\. You can verify this key after .+\. A different key can be verified right away\.$/);
  assert.match(await shown({ reason: 'configuration', retryAt }), /^The key was rejected\. AI connection is cooling down until .+\.$/);
  assert.equal(await shown({ reason: 'auth' }), 'The key was rejected.');

  // --- Enrich page: a run with four requests open ---
  await page.navigate(`${server.base}/enrich.html`);
  await page.waitFor('document.querySelector("#enrichStatusLine")?.textContent.startsWith("Idle")');
  await page.waitFor('document.querySelector("#runsList .detail")?.textContent.includes("Counts unavailable")');
  const start = photos => page.evaluate(`fetch('/api/enrich/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider:'local_lmstudio',assetIds:${JSON.stringify(photos)},sendToCurate:false})}).then(r=>r.status)`);
  assert.equal(await start(ids), 202);
  const waitHeld = async count => { for (let i = 0; i < 200 && held.length < count; i++) await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(held.length, count); };
  await waitHeld(1);
  await page.evaluate('refresh()');
  await page.waitFor('document.querySelector("#enrichStatusLine2").textContent.endsWith("· 1 AI request in progress")');
  held.shift()();
  await waitHeld(4);
  await page.evaluate('refresh()');
  await page.waitFor('document.querySelector("#enrichStatusLine2").textContent.endsWith("ok 1 · failed 0 · 4 AI requests in progress")');
  assert.equal(await page.evaluate('document.querySelector("#enrichBarText").textContent'), '1 / 12');
  assert.match(await page.evaluate('document.querySelector("#enrichCancel").title'), /^Stops the active model requests\. Interrupted photos retry next time/);
  await page.evaluate('document.querySelector("#viewConfigurationBtn").click()');
  await page.waitFor('!document.querySelector("#logPopup").hidden');
  assert.match(await page.evaluate('document.querySelector("#logPopupMeta").textContent'), /AI requests at once: 4/);
  await page.evaluate('document.querySelector("#logPopupClose").click()');

  // --- The rare states, filled into the real page ---
  const show = (changes, name) => page.evaluate(`(async()=>{const real=window.fetch;window.fetch=async(url,...rest)=>{const answer=await real(url,...rest);
    if(!String(url).endsWith('/api/enrich/status'))return answer;const body=await answer.json();Object.assign(body,${JSON.stringify(changes)});return Response.json(body);};
    await refresh();window.fetch=real;})()`).then(async () => { for (const [size, width, height] of sizes) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.evaluate('document.querySelector("#statusPanel").scrollIntoView({block:"start"})');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `${name} ${size}`);
    await shot(page, `request-limit-${name}-${size}`);
  } });
  const stop = 'Rate limit reached with 4 AI requests at once. If this repeats, lower that number for LM Studio in Settings → AI Providers.';
  const deadline = Date.now() + 30_000;
  await show({ running: false, finishedAt: new Date().toISOString(), error: stop, aiRequests: { limit: 4, open: 0 },
    counters: { succeeded: 10, failed: 2, stopped: { failed: 1, refused: 1, interrupted: 0, notStarted: 8 } },
    aiConnection: { state: 'cooldown', reason: 'unavailable', retryAt: deadline, message: 'x' } }, 'stopped');
  assert.ok((await page.evaluate('document.querySelector("#enrichStatusLine").textContent')).startsWith(`Last run: failed: ${stop}`));
  const localTime = await page.evaluate(`new Date(${deadline}).toLocaleString(undefined, {dateStyle:'medium',timeStyle:'medium'})`);
  assert.equal(await page.evaluate('document.querySelector("#aiConnectionNote").textContent'),
    `AI connection is cooling down until ${localTime}. Eligible work can try again afterward. AI Providers settings`);
  assert.equal(await page.evaluate('document.querySelector("#enrichStatusLine2").textContent'),
    '10 enriched and saved · 1 failed · 1 refused (can retry) · 8 not started');
  assert.equal(await page.evaluate("enrichFormat.photoOutcomes({succeeded:11,failed:1}, 'finished')"), '11 enriched · 1 failed');
  assert.equal(await page.evaluate("enrichFormat.photoOutcomes({succeeded:1,failed:6,stopped:{failed:0,interrupted:6}}, 'cancelled')"),
    '1 enriched and saved · 6 interrupted (can retry)');
  for (const [state, message] of [
    ['paused', 'AI connection paused: check the API key, then verify the connection in Settings → AI Providers.'],
    ['busy', 'AI request in progress.'],
  ]) {
    await show({ running: false, finishedAt: new Date().toISOString(), title: 'Library sweep', error: message,
      aiConnection: { state, message } }, state);
    assert.equal(await page.evaluate('document.querySelector("#aiConnectionNote").hidden'), state === 'busy');
    assert.equal(await page.evaluate('document.querySelector("#enrichStatusLine").textContent'),
      state === 'busy' ? `Last run: failed: ${message} · Library sweep` : 'Last run: failed · Library sweep');
  }

  // --- The run ends; its details name the number ---
  hold = false; for (const answer of held.splice(0)) answer();
  await page.waitFor('(async()=>{await refresh();return document.querySelector("#enrichStatusLine").textContent.startsWith("Last run: finished")})()');
  const run = await page.evaluate("fetch('/api/enrich/runs').then(r=>r.json()).then(body=>body.runs[0])");
  assert.equal(run.requestLimit, 4);
  await page.navigate(`${server.base}/enrich-performance.html#run=${run.id}`);
  await page.waitFor('document.querySelector(".run-metrics")?.textContent.includes("AI requests at once4")');

  // A real stop against the fixture provider, from Last run through View details.
  await page.navigate(`${server.base}/enrich.html`);
  await page.waitFor('document.querySelector("#enrichStatusLine")?.textContent.startsWith("Last run: finished")');
  hold = true;
  const more = ids.map(id => id.replace(/^0/, '1'));
  ids.push(...more);
  assert.equal(await start(more), 202);
  await waitHeld(1); held.shift()();
  await waitHeld(4);
  for (const answer of held.splice(0)) answer(true);
  await page.waitFor('(async()=>{await refresh();return document.querySelector("#enrichStatusLine").textContent.startsWith("Last run: failed: Rate limit")})()');
  const counts = '1 enriched and saved · 4 refused (can retry) · 7 not started';
  assert.equal(await page.evaluate('document.querySelector("#enrichStatusLine2").textContent'), counts);
  await page.waitFor('document.querySelector("#runsList .run-retry")?.textContent === "Retry 4 photos"');
  assert.equal(await page.evaluate('document.querySelector("#runsList .run-counts").textContent'), counts);
  const href = await page.evaluate('document.querySelector("#runsList .qitem a").href');
  await page.navigate(href);
  await page.waitFor('document.querySelector(".run-metrics")');
  assert.equal(await page.evaluate('document.querySelector(".run-metrics dd:nth-of-type(2)").textContent'), counts);
  assert.equal(await page.evaluate('document.querySelector("#performanceRuns .run-status + div").textContent'), counts);
});
