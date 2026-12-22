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
    await page.waitForSelector('#tab-agent.active');
    await page.waitForSelector('.kpi-card', { state: 'attached' });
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
    await reachable(page, '#copilot-form button[type=submit]');
    await reachable(page, '#copilot-mic-btn');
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
  // The CRM scores an email (15), AI chat (18), details (10) and attribution (5).
  const handoff = (await d1.prepare('SELECT source, priority, ai_qualification_json, utm_source, utm_campaign FROM leads').all()).results;
  assert.equal(handoff.length, 1);
  const { ai_qualification_json, ...row } = handoff[0];
  assert.equal(JSON.parse(ai_qualification_json).score, 48);
  assert.deepEqual(row, { source: 'ai_chat', priority: 'warm', utm_source: 'qa', utm_campaign: 'test' });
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

test('Agent separates questions from fields and saves only a reviewed change on the chosen record', async t => {
  const { page, d1 } = await open(t, '/crm/');
  await page.fill('#auth-fullname', 'Equipo QA');
  await page.fill('#auth-username', 'localadmin');
  await page.fill('#auth-password', crypto.randomUUID() + 'sA1!');
  await page.click('#auth-submit');
  await page.waitForSelector('#tab-agent.active');
  await page.click('#app-view [data-lang=es]');
  await page.uncheck('#copilot-autospeak');
  const messages = page.locator('#copilot-messages .c-msg.assistant > div:first-child');
  const send = async (input, click = false) => {
    const before = await messages.count();
    if (click) await page.click(input);
    else {
      await page.fill('#copilot-input', input);
      await page.press('#copilot-input', 'Enter');
    }
    await messages.nth(before).waitFor({ state: 'attached' });
    await page.waitForSelector('#copilot-form[aria-busy=false]');
    return (await messages.allTextContents()).slice(before).join('\n');
  };
  const confirm = () => send('[data-flow=confirm]', true);
  const skip = () => send('[data-flow=skip]', true);
  const cancel = () => send('[data-flow=cancel]', true);
  const count = async table => (await d1.prepare('SELECT COUNT(*) AS c FROM ' + table).first()).c;
  await page.waitForSelector('#team-grid .rep-card', { state: 'attached' });
  const teamSize = await count('sales_reps');
  await send('[data-i18n=copilot_chip_1]', true);
  const interrupted = await send('[data-i18n=copilot_chip_4]', true);
  assert.match(interrupted, /turno.*(California|PT)/);
  assert.doesNotMatch(interrupted, /teléfono simulado/);
  assert.equal(await count('sales_reps'), teamSize);
  assert.match(await send('¿Cuántos leads tengo?'), /Contactos · 0/);
  assert.match(await send('Luz Vera'), /teléfono.*Luz Vera/);
  assert.match(await send('123'), /Revisá el dato/);
  await skip();
  await send('tarde');
  assert.match(await send('incorrecto@'), /Revisá el dato/);
  assert.match(await send('luz@example.com'), /Revisá antes de guardar/);
  assert.equal(await count('sales_reps'), teamSize);
  await confirm();
  assert.equal(await count('sales_reps'), teamSize + 1);
  const rep = await d1.prepare("SELECT * FROM sales_reps WHERE name='Luz Vera'").first();
  assert.equal(rep.shift, 'afternoon');
  await send('Editar vendedor');
  await send('Luz Vera');
  await send('turno');
  await send('mañana');
  await cancel();
  assert.equal((await d1.prepare('SELECT shift FROM sales_reps WHERE id=?').bind(rep.id).first()).shift, 'afternoon');
  await send('Nuevo lead');
  await send('Ana Ruiz');
  await skip();
  await send('ana@example.com');
  await skip();
  await skip();
  assert.match(await send('-500'), /número válido/);
  assert.match(await send('1250,50'), /USD 1250.5/);
  assert.equal(await count('leads'), 0);
  await confirm();
  const ana = await d1.prepare("SELECT * FROM leads WHERE name='Ana Ruiz'").first();
  assert.equal(ana.deal_value, 1250.5);
  await d1.prepare("INSERT INTO leads(id,tenant_id,name,created_at,updated_at) VALUES ('second','swift-main','Ana Torres','2020','2020')").run();
  await send('Editar lead');
  assert.match(await send('Ana'), /varias coincidencias/);
  await send('ana@example.com');
  await send('vendedor');
  await send('Luz Vera');
  await confirm();
  assert.equal((await d1.prepare("SELECT assigned_to FROM leads WHERE id=?").bind(ana.id).first()).assigned_to, 'Luz Vera');
  await send('Mover Ana Ruiz a ganado');
  await cancel();
  assert.equal((await d1.prepare('SELECT status FROM leads WHERE id=?').bind(ana.id).first()).status, 'new');
  await send('Mover Ana Ruiz a ganado');
  await confirm();
  assert.equal((await d1.prepare('SELECT status FROM leads WHERE id=?').bind(ana.id).first()).status, 'won');
  assert.equal((await d1.prepare("SELECT status FROM leads WHERE id='second'").first()).status, 'new');
  await send('Nueva tarea');
  await send('Hacer seguimiento');
  await send('Ana Ruiz');
  assert.match(await send('2026-02-30'), /YYYY-MM-DD/);
  await send('mañana');
  await confirm();
  await send('Agregar nota');
  await send('Ana Torres');
  assert.match(await send('¿Quién está de turno ahora?'), /turno/);
  await send('Confirmó la reunión');
  await confirm();
  assert.equal((await d1.prepare('SELECT lead_id FROM tasks').first()).lead_id, ana.id);
  assert.equal((await d1.prepare('SELECT lead_id FROM lead_notes').first()).lead_id, 'second');
  assert.equal((await d1.prepare('SELECT body FROM lead_notes').first()).body, 'Confirmó la reunión');
  await send('Buscar Ana Ruiz');
  assert.match(await send('¿Y su correo?'), /ana@example.com/);
  await send('Buscar Alguien Inexistente');
  assert.doesNotMatch(await send('¿Y su correo?'), /ana@example.com/);

  await page.click('.nav-item[data-tab=leads]');
  const row = name => page.locator('#leads-table-body tr.clickable').filter({ hasText: name });
  let releaseDraft;
  const gate = new Promise(resolve => { releaseDraft = resolve; });
  await page.route('**/api/crm/leads/*/draft', async route => {
    await gate;
    await route.fulfill({ json: { ok: true, subject: 'Ruiz', body: 'Borrador exclusivo de Ruiz', mode: 'local' } });
  });
  await row('Ana Ruiz').click();
  await page.fill('#drawer-note-form textarea', 'Nota sin guardar');
  const draft = page.waitForRequest(req => req.url().endsWith('/draft'));
  await page.click('#draft-email-btn');
  await draft;
  await page.click('#drawer-close');
  await row('Ana Torres').click();
  await page.waitForSelector('#lead-drawer');
  const response = page.waitForResponse(r => r.url().endsWith('/draft'));
  releaseDraft();
  await response;
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.equal(await page.inputValue('#drawer-note-form textarea'), '');
  assert.equal(await page.inputValue('#drawer-draft-body'), '');
  assert.equal(await page.isVisible('#drawer-draft-box'), false);
  await page.selectOption('#drawer-edit-form [name=assigned_to]', 'Noah Brooks');
  await page.click('#drawer-edit-form button[type=submit]');
  await page.waitForSelector('#drawer-edit-form button[type=submit]:enabled');
  assert.equal((await d1.prepare("SELECT assigned_to FROM leads WHERE id='second'").first()).assigned_to, 'Noah Brooks');
  assert.equal((await d1.prepare('SELECT assigned_to FROM leads WHERE id=?').bind(ana.id).first()).assigned_to, 'Luz Vera');
});

test('Swift AskBar responds with verified metrics, identifies the CRM source and keeps changes pending', async t => {
  const { page, d1 } = await open(t, '/crm/');
  await page.fill('#auth-fullname', 'Agente QA');
  await page.fill('#auth-username', 'swiftqa');
  await page.fill('#auth-password', crypto.randomUUID() + 'sA1!');
  await page.click('#auth-submit');
  await page.waitForSelector('#tab-agent.active');
  await page.click('#app-view [data-lang=es]');
  await d1.prepare("INSERT INTO leads(id,tenant_id,name,status,priority,created_at,updated_at) VALUES " +
    "('a','swift-main','Prueba A','won','hot','2026-01-01','2026-01-01')," +
    "('b','swift-main','Prueba B','new','hot','2026-01-01','2026-01-01')," +
    "('c','swift-main','Prueba C','lost','cold','2026-01-01','2026-01-01')").run();
  const input = page.locator('#copilot-input');
  const submit = async question => {
    const count = await page.locator('.c-msg.assistant').count();
    await input.fill(question);
    await input.press('Enter');
    const message = page.locator('.c-msg.assistant').nth(count);
    await message.waitFor();
    await page.waitForSelector('#copilot-form[aria-busy=false]');
    return message;
  };
  assert.ok(await page.locator('#copilot-welcome-msg').isVisible());
  await input.fill('Prueba');
  const height = (await input.boundingBox()).height;
  await input.press('Shift+Enter');
  await input.pressSequentially('Segunda línea');
  assert.ok((await input.boundingBox()).height > height);
  assert.equal(await page.locator('.c-msg.user').count(), 0);
  await page.click('#agent-mode');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.match(await page.innerText('#agent-mode'), /Deep/);
  assert.match(await input.inputValue(), /Prueba\nSegunda línea/);
  const deep = await submit('¿Cuántos leads calientes hay?');
  assert.match(await deep.innerText(), /caliente · 2[\s\S]+Por etapa[\s\S]+nuevo · 1[\s\S]+ganado · 1/);
  assert.doesNotMatch(await deep.innerText(), /perdido/);
  await page.click('#agent-mode');
  await page.click('[data-mode=scholar]');
  const scholar = await submit('¿Cuántos leads calientes hay?');
  assert.match(await scholar.innerText(), /Fuente · Leads y Contactos · .*PT/);
  await scholar.locator('.agent-jump').click();
  await page.waitForSelector('#tab-leads.active');
  await page.click('#open-copilot-top');
  assert.equal(await page.locator('.c-msg.assistant').count(), 2);
  await page.click('#agent-mode');
  await page.click('[data-mode=swift]');
  const quick = await submit('¿Cuántos leads calientes hay?');
  assert.doesNotMatch(await quick.innerText(), /Por etapa|Fuente/);
  await page.click('#open-copilot-top');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.c-msg.assistant').count(), 3);
  await page.click('#open-copilot-top');
  await page.click('#agent-reset [value=reset]');
  await page.waitForSelector('.agent-intro');
  assert.equal(await page.locator('.c-msg.user').count(), 0);

  for (const [w, h] of [[240, 320], [320, 568], [390, 844], [844, 390], [1440, 900], [3840, 2160]]) {
    await fit(page, w, h);
    for (const trigger of ['#agent-add', '#agent-mode']) {
      await reachable(page, trigger);
      await page.click(trigger);
      const popup = page.locator('.agent-popover:visible');
      const rect = await popup.boundingBox();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= w && rect.y + rect.height <= h, JSON.stringify({ w, h, rect }));
      await page.keyboard.press('Escape');
      assert.equal(await page.locator(trigger).getAttribute('aria-expanded'), 'false');
    }
  }
  await fit(page, 390, 844);
  await page.click('#agent-add');
  await page.click('[data-start=create_task]');
  assert.match(await page.innerText('#copilot-messages'), /título de la tarea/);
  await page.click('[data-flow=cancel]');
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM tasks').first()).n, 0);
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM leads').first()).n, 3);
  await page.click('#app-view [data-lang=en]');
  await page.click('#agent-mode');
  assert.match(await page.innerText('#agent-modes'), /Answer mode/);
});
