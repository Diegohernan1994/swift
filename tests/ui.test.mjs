import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { launchSite } from './site.mjs';

const sizes = [[240, 320], [280, 653], [320, 568], [390, 844], [568, 320], [844, 390], [768, 1024], [1440, 900], [3840, 2160]];

async function open(t, path) {
  const site = await launchSite();
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  t.after(async () => {
    await browser.close();
    await site.stop();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === site.origin ? route.continue() : route.abort());
  await page.goto(site.origin + path);
  await page.evaluate(() => document.fonts.ready);
  return { page, ...site };
}

async function fit(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

async function reachable(page, selector) {
  const bounds = await page.locator(selector).evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const atCenter = document.elementFromPoint(x + width / 2, y + height / 2);
    return { x, y, width, height, reachable: !!atCenter && el.contains(atCenter) };
  });
  assert.ok(bounds.reachable && bounds.width > 0 && bounds.height > 0, JSON.stringify({ selector, bounds, size: page.viewportSize() }));
}

test('The CRM signs in, saves once and shows leads, notes and tasks without reloads', async t => {
  const { page, d1 } = await open(t, '/crm/');
  const user = 'localadmin';
  const password = crypto.randomUUID() + 'sA1!';
  const login = async () => {
    await page.fill('#auth-username', user);
    await page.fill('#auth-password', password);
    await page.click('#auth-submit');
    await page.waitForSelector('#app-view');
    await page.waitForSelector('.kpi-card');
  };
  await page.fill('#auth-fullname', 'Swift QA');
  await login();
  await page.click('#logout-btn');
  await page.waitForSelector('#auth-form');
  await login();
  await page.click('#app-view [data-lang=es]');
  await page.click('.nav-item[data-tab=leads]');
  await page.click('#new-lead-btn');
  await page.fill('#new-lead-form [name=name]', 'Prueba Local');
  await page.fill('#new-lead-form [name=email]', 'local@example.com');
  await page.click('#new-lead-form button[type=submit]');
  await page.click('#leads-table-body tr.clickable');
  await page.fill('#drawer-note-form textarea', 'Nota local');
  await page.click('#drawer-note-form button');
  await page.getByText('Nota local', { exact: true }).waitFor();
  await page.click('#drawer-close');
  await page.click('.nav-item[data-tab=tasks]');
  await page.fill('#task-create-form [name=title]', 'Seguimiento');
  await page.click('#task-create-form button');
  await page.locator('#tasks-list').getByText('Seguimiento', { exact: true }).waitFor();
  for (const name of ['leads', 'lead_notes', 'tasks']) {
    assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM ' + name).first()).n, 1);
  }
  for (const [w, h] of sizes) {
    await fit(page, w, h);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), w, 'CRM width ' + w);
    await reachable(page, '#open-copilot-top');
    await page.click('#open-copilot-top');
    await reachable(page, '#copilot-input');
    await reachable(page, '#copilot-close');
    await page.click('#copilot-close');
  }
  await fit(page, 240, 320);
  for (const tab of ['overview', 'leads', 'pipeline', 'webhooks', 'crm-analytics', 'web-analytics']) {
    await page.click('#mobile-menu-btn');
    await page.click('.nav-item[data-tab=' + tab + ']');
    await page.locator('#tab-' + tab).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 240, tab + ' overflow');
  }
  await fit(page, 1440, 900);
  await d1.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<51) " +
    "INSERT INTO leads(id,tenant_id,name,created_at,updated_at) SELECT 'test'||i,'swift-main','Visit '||i,'2020','2020' FROM n").run();
  await page.click('.nav-item[data-tab=leads]');
  await page.click('#refresh-btn');
  await page.locator('#leads-page').getByText(/de 52 contactos/).waitFor();
  await page.click('#leads-next');
  await page.locator('#leads-table-body').getByText('Visit 1', { exact: true }).waitFor();
  await page.fill('#filter-search', 'Prueba Local');
  await page.locator('#leads-page').getByText(/de 1 contactos?/).waitFor();
  assert.equal(await page.locator('#leads-table-body tr.clickable').count(), 1);
});

test('Swifty on small phones, landscape and 4K, text import, long conversation and contact retry', async t => {
  const { page, d1 } = await open(t, '/?utm_source=qa&utm_campaign=test');
  const sizesSeen = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/ai-chat')) sizesSeen.push(Buffer.byteLength(req.postData()));
  });
  await page.click('#swift-ai-toggle');
  for (const [w, h] of sizes) {
    await fit(page, w, h);
    await reachable(page, '#swift-ai-input');
    await reachable(page, '#swift-ai-close');
  }
  await fit(page, 320, 568);
  const area = page.locator('#swift-ai-input');
  const send = async () => {
    const response = page.waitForResponse(r => r.url().endsWith('/api/ai-chat'));
    await area.press('Enter');
    assert.equal((await response).status(), 200);
    await page.locator('.askb__ai[data-live]').waitFor({ state: 'detached' });
    return (await response).request().postDataJSON();
  };
  const text = 'Quiero una estrategia integral de marketing';
  await page.locator('#askb-file-in').setInputFiles({ name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.waitForFunction(s => document.querySelector('#swift-ai-input').value === s, text);
  assert.equal(sizesSeen.length, 0);
  assert.equal((await send()).messages[0].content, text);
  await page.getByText(/Swifty · Demo/, { exact: true }).first().waitFor();
  for (let i = 0; i < 13; i++) {
    await area.fill('Quiero agendar una llamada. ' + 'á'.repeat(760));
    const data = await send();
    assert.ok(data.messages.length <= 10);
  }
  for (const [w, h] of sizes) {
    await fit(page, w, h);
    await reachable(page, '.handoff-submit');
    await reachable(page, '#swift-ai-close');
    if (w >= 320 || h >= 510) await reachable(page, '#swift-ai-input');
    assert.ok((await page.locator('#swift-ai-messages').boundingBox()).height >= 40, 'chat height at ' + w);
  }
  await fit(page, 240, 320);
  await page.click('#handoff-hide-btn');
  await reachable(page, '#swift-ai-input');
  await page.click('#handoff-open-btn');
  await reachable(page, '.handoff-submit');
  await fit(page, 320, 568);
  await page.fill('#swift-ai-handoff [name=name]', 'Equipo QA');
  await page.fill('#swift-ai-handoff [name=email]', 'qa@example.com');
  await page.route('**/api/ai-chat', r => r.fulfill({ status: 503, json: { ok: false, accepted: false } }), { times: 1 });
  await page.click('.handoff-submit');
  await page.getByText(/No pudimos guardar la consulta/).waitFor();
  assert.equal(await page.inputValue('#swift-ai-handoff [name=email]'), 'qa@example.com');
  await page.click('.handoff-submit');
  await page.getByText(/Recibimos tu consulta/).waitFor();
  assert.ok(sizesSeen.every(bytes => bytes < 24576));
  assert.deepEqual((await d1.prepare('SELECT source, priority, utm_source, utm_campaign FROM leads').all()).results,
    [{ source: 'ai_chat', priority: 'hot', utm_source: 'qa', utm_campaign: 'test' }]);
});

test('An AI audit and the next ordinary form submission retain distinct sources', async t => {
  const { page, d1 } = await open(t, '/');
  await page.fill('#audit-business', 'Roofing');
  await page.fill('#audit-city', 'Los Angeles');
  await page.click('.audit-submit');
  await page.click('#audit-to-contact');
  for (const source of ['ai_audit', 'contact_form']) {
    const form = page.locator('#form form');
    assert.equal(await form.locator('[name=source]').inputValue(), source);
    for (const [key, value] of Object.entries({ name: 'QA', email: 'local@example.com', phone: '5555550117', company: 'Test' })) {
      await form.locator('[name=' + key + ']').fill(value);
    }
    if (source === 'contact_form') await form.locator('textarea').fill('Ordinary contact');
    const response = page.waitForResponse(r => r.url().endsWith('/api/contact'));
    await form.locator('button').click();
    assert.equal((await response).status(), 201);
    await page.waitForFunction(() => document.querySelector('#form [name=name]').value === '');
  }
  const rows = await d1.prepare('SELECT source, priority, length(ai_summary) AS n FROM leads ORDER BY rowid').all();
  assert.equal(rows.results[0].source, 'ai_audit');
  assert.equal(rows.results[0].priority, 'hot');
  assert.ok(rows.results[0].n > 0);
  assert.deepEqual(rows.results[1], { source: 'contact_form', priority: 'warm', n: 0 });
});
