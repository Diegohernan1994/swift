import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Response as WorkerResponse } from 'miniflare';
import { launchSite } from './site.mjs';

const lead = { name: 'Local QA', email: 'qa@example.com', phone: '2135550118', company: 'QA', message: 'Test inquiry' };
const chatLead = { action: 'handoff', lead, messages: [{ role: 'user', content: 'Google Ads' }] };
const post = (url, data, headers = {}) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
  body: JSON.stringify(data),
});

async function start(t, options) {
  const site = await launchSite(options);
  t.after(() => site.stop());
  return site;
}

async function admin(origin) {
  const base = origin + '/api/crm/';
  const setup = await post(base + 'auth/setup', { username: 'local', password: crypto.randomUUID() + 'A1!' });
  assert.equal(setup.status, 201);
  const headers = { Cookie: setup.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await setup.json()).csrfToken };
  return async (path, data, method = data ? 'POST' : 'GET', expected = 0) => {
    const res = await fetch(base + path, { headers: { ...headers, 'Content-Type': 'application/json' }, method, body: JSON.stringify(data) });
    if (expected) assert.equal(res.status, expected, path);
    else assert.equal(res.ok, true, path + ' returned ' + res.status);
    return res.headers.get('content-type').includes('application/json') ? res.json() : res.text();
  };
}

test('Neither form confirms a failed delivery, including absent or uninitialized D1', async t => {
  for (const opts of [{ db: false }, { init: false }, { db: false, bindings: { LEAD_WEBHOOK_URL: 'https://test.invalid/' } }]) {
    const { origin } = await start(t, opts);
    for (const [route, data] of [['ai-chat', chatLead], ['contact', lead]]) {
      const res = await post(origin + '/api/' + route, data);
      assert.ok(res.status >= 500);
      assert.equal((await res.json()).accepted, false);
    }
  }
});

test('A signed notification retries with a stable id and does not repeat the D1 insert', async t => {
  const ids = [];
  const { origin, d1 } = await start(t, {
    bindings: { LEAD_WEBHOOK_URL: 'https://test.invalid/', LEAD_WEBHOOK_SECRET: crypto.randomUUID() },
    outboundService: async req => {
      ids.push(req.headers.get('x-swift-event-id'));
      return new WorkerResponse(null, { status: 503 });
    },
  });
  const res = await post(origin + '/api/ai-chat', chatLead);
  assert.equal(res.status, 201);
  assert.equal(ids.length, 2);
  assert.ok(ids[0] && ids[0] === ids[1]);
  assert.equal((await d1.prepare('SELECT COUNT(*) n FROM leads').first()).n, 1);
});

test('All 1,001 leads are accessible, exports use consistent filters and historical sources work', async t => {
  const { origin, d1 } = await start(t);
  const api = await admin(origin);
  await d1.prepare("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1001) " +
    "INSERT INTO leads(id,tenant_id,name,source,status,deal_value,created_at,updated_at) SELECT 'L'||i,'swift-main','QA '||i, " +
    "CASE WHEN i=1 THEN 'ai_concierge' WHEN i=2 THEN 'ai_chat' ELSE 'manual' END, " +
    "CASE WHEN i=1 THEN 'won' WHEN i=2 THEN 'proposal' ELSE 'lost' END, " +
    "CASE WHEN i=1 THEN 5000 WHEN i=2 THEN 2000 ELSE 0 END, " +
    "CASE WHEN i<3 THEN strftime('%Y-%m-%dT%H:%M:%SZ','now') ELSE '2020-01-01T00:00:00Z' END, '2020-01-01T00:00:00Z' FROM seq").run();
  const first = await api('leads');
  assert.equal(first.total, 1001);
  const last = await api('leads?page=' + Math.ceil(first.total / first.limit));
  assert.equal(last.leads.length, 1);
  const byChat = await api('leads?source=ai_chat');
  assert.equal(byChat.total, 2);
  assert.ok(byChat.leads.every(l => l.source === 'ai_chat'));
  assert.equal((await api('leads/L1')).lead.source, 'ai_chat');
  const csv = await api('leads/export?format=csv');
  const json = await api('leads/export?format=json');
  const csvIds = csv.trim().split(/\r?\n/).slice(1).map(line => line.split(',')[0]);
  assert.equal(json.count, 1001);
  assert.equal(new Set(csvIds).size, 1001);
  assert.deepEqual(json.leads.map(l => l.id), csvIds);
  assert.equal((await api('leads/export?format=json&source=ai_chat')).count, 2);
  assert.equal((await api('leads/export?format=csv&source=ai_chat')).trim().split('\n').length, 3);
  const { analytics } = await api('analytics/crm?days=30');
  assert.equal(analytics.pipeline_value, 2000);
  assert.equal(analytics.won_value, 5000);
  assert.equal(analytics.total_leads, 1001);
  assert.equal(analytics.by_source.find(s => s.source === 'ai_chat').count, 2);
  assert.equal(Object.values(analytics.funnel).reduce((n, s) => n + s.count, 0), 2);
  const older = await api('copilot/chat', { question: 'Buscar QA 100' });
  assert.match(older.reply, /QA 100\b/);
  assert.equal(older.mode, 'lookup');
  await d1.prepare("UPDATE leads SET email='old@example.com', phone='8185550100' WHERE rowid BETWEEN 3 AND 501").run();
  const full = (await api('analytics/crm')).analytics;
  assert.equal(full.avg_score, 25);
  assert.match((await api('copilot/chat', { question: 'Puntaje promedio de los leads' })).reply, /25\/100/);
});

test('The public chat accepts marketing queries and keeps the off-topic filter', async t => {
  const { origin } = await start(t);
  const ask = async content => (await post(origin + '/api/ai-chat', { messages: [{ role: 'user', content }] })).json();
  assert.equal((await ask('Quiero una estrategia integral de marketing')).mode, 'demo');
  assert.match((await ask('Do you design web pages?')).reply, /^Hi/);
  for (const q of ['2+2', 'Calcula la integral de x', 'Solve the integral of x']) assert.equal((await ask(q)).mode, 'guardrail');
});

test('Page timing updates one view and interactions are measured separately', async t => {
  const { origin } = await start(t);
  const api = await admin(origin);
  const event = { view_id: crypto.randomUUID(), visitor_id: 'v1', session_id: 's1', page_path: '/' };
  for (const name of ['pageview', 'ai_concierge_open', 'ai_chat_open', 'page_timing', 'page_timing']) {
    await post(origin + '/api/track', { ...event, event_name: name, dwell_seconds: name === 'page_timing' ? 33 : 0 });
  }
  await post(origin + '/api/track', { event_name: 'cta_click', visitor_id: 'second', session_id: 'other' });
  const { analytics: data } = await api('analytics/web');
  assert.equal(data.total_events, 4);
  assert.equal(data.pageviews, 1);
  assert.equal(data.unique_visitors, 1);
  assert.equal(data.sessions, 1);
  assert.equal(data.avg_dwell_seconds, 33);
  assert.equal(data.top_pages[0].visits, 1);
  assert.equal(data.by_origin[0].visits, 1);
  assert.equal(data.recent_visits.length, 1);
  assert.equal(data.cta_events.find(e => e.event === 'ai_chat_open').count, 2);
});

test('Copilot reads contacts and counts directly without sending a snapshot to the model', async t => {
  const calls = [];
  const { origin } = await start(t, {
    bindings: { OPENAI_API_KEY: 'test-only-no-network' },
    outboundService: async req => {
      calls.push(await req.text());
      return WorkerResponse.json({ choices: [{ message: { content: JSON.stringify({ reply: 'Stored totals' }) } }] });
    },
  });
  const api = await admin(origin);
  await api('leads', { ...lead, name: 'Lead Prueba', email: 'local@example.com', message: 'Only visible in CRM' });
  const result = await api('copilot/chat', { question: 'Correo de Lead Prueba' });
  assert.match(result.reply, /local@example\.com/);
  assert.equal(calls.length, 0);
  const summary = await api('copilot/chat', { question: '¿Cuántos contactos tengo?' });
  assert.equal(summary.mode, 'local');
  assert.match(summary.reply, /Contactos · 1$/);
  assert.equal(calls.length, 0);
});

test('Agent answers are tenant-scoped, field-specific, and ask for clarification instead of guessing', async t => {
  const { origin, d1 } = await start(t);
  const api = await admin(origin);
  const ask = (question, extra = {}) => api('copilot/chat', { question, ...extra });
  const ana = (await api('leads', { name: 'Ana Ruíz', phone: '+1 818 555 0111', email: 'ruiz@example.com', company: 'Vista Norte',
    priority: 'hot', assigned_to: 'Ethan Parker', deal_value: 250.50 })).lead;
  const other = (await api('leads', { name: 'Ana Torres', email: 'torres@example.com', assigned_to: 'Noah Brooks', status: 'won', priority: 'warm' })).lead;
  await api('leads', { name: 'Mariana', status: 'proposal', priority: 'cold', assigned_to: 'Noah Brooks' });
  await api('tasks', { title: 'Propuesta Vista', lead_id: ana.id, due_date: '2020-01-01' });
  await api('tasks', { title: 'Otro contacto', lead_id: other.id });
  await api('leads/' + ana.id + '/notes', { body: 'Pidió cita el martes' });
  const ambiguous = await ask('¿Cuál es el correo de Ana?');
  assert.match(ambiguous.reply, /varias coincidencias/);
  assert.doesNotMatch(ambiguous.reply, /Mariana/);
  assert.equal(ambiguous.context.choices.length, 2);
  const clarified = await ask('torres@example.com', { context: ambiguous.context });
  assert.equal(clarified.context.id, other.id);
  assert.doesNotMatch(clarified.reply, /Ana Ruíz/);
  const pending = await ask('Crear tarea llamar a Ana');
  const taskChoice = await ask('Ana Ruiz', { context: pending.context });
  assert.equal(taskChoice.proposal.data.lead_id, ana.id);
  const email = await ask('Correo de Ana Ruiz');
  assert.equal(email.context.id, ana.id);
  assert.match(email.reply, /ruiz@example\.com/);
  assert.doesNotMatch(email.reply, /555|torres@/);
  const follow = await ask('¿Y su teléfono?', { context: email.context });
  assert.match(follow.reply, /818 555 0111/);
  assert.match((await ask('¿Y su teléfono?')).reply, /De quién/);
  assert.match((await ask('¿Quién tiene asignada a Ana Ruiz?')).reply, /Ethan Parker/);
  assert.match((await ask('¿Quién tiene más leads?')).reply, /Noah Brooks · 2/);
  assert.match((await ask('Últimos webhooks')).reply, /No hay eventos/);
  assert.match((await ask("What is Ana Torres's email?", { lang: 'en' })).reply, /torres@example/);
  assert.match((await ask('Notas de Vista Norte')).reply, /Pidió cita/);
  assert.match((await ask('Buscar 18185550111')).reply, /Ana Ruíz/);
  assert.match((await ask('Email of Ana Torres', { lang: 'en' })).reply, /torres@example/);
  assert.match((await ask('Correo de Laura', { context: email.context })).reply, /No encontré/);
  assert.match((await ask('¿Cuántos leads calientes tengo?')).reply, /caliente · 1$/);
  assert.match((await ask('¿Cuántos leads perdidos hay?')).reply, /perdido · 0$/);
  assert.match((await ask('¿Cuántos leads calificados hay?')).reply, /calificado · 0$/);
  assert.match((await ask('¿Cuántos clientes tiene Noah Brooks?')).reply, /Noah Brooks · 2$/);
  assert.match((await ask('¿Cuántos leads ganados tiene Noah Brooks?')).reply, /Noah Brooks · 1$/);
  assert.match((await ask('¿Cuántos contactos hay hoy?')).reply, /PT · 3$/);
  assert.match((await ask('How many cold leads?', { lang: 'en' })).reply, /cold · 1$/);
  assert.match((await ask('¿Cuánto vale el pipeline?')).reply, /USD 250\.5/);
  assert.match((await ask('¿Qué tareas tengo pendientes?')).reply, /pendientes · 2/);
  const tasks = await ask('Tareas vencidas de Ana Ruiz');
  assert.match(tasks.reply, /Propuesta Vista/);
  assert.doesNotMatch(tasks.reply, /Otro contacto/);
  assert.match((await ask('Visitas de los últimos 7 días')).reply, /7 días\n0 páginas vistas/);
  assert.match((await ask('Visitas web solo de Barcelona')).reply, /No puedo verificar/);
  assert.match((await ask('¿Qué vendedor está de turno ahora?')).reply, /California/);
  assert.match((await ask('¿Cuántas llamadas hizo Noah Brooks?')).reply, /Noah Brooks · 0 clics/);
  assert.match((await ask('Correo de Ethan Parker')).reply, /ethan@/);
  assert.match((await ask('¿Cómo exportar contactos?')).reply, /CSV/);
  for (const q of ['¿Quién ganó el mundial?', 'Leads ganados o perdidos', 'Visitas de ayer', '¿Cuántos leads hay en Madrid?']) {
    assert.match((await ask(q)).reply, /No puedo verificar/, q);
  }
  // No recent conversation, model suggestion or unresolved name can authorize writes.
  for (const question of ['Crear tarea llamar a Ana', 'Crear tarea para Nadie', 'Mover a Ana a ganado',
    '¿Puedo mover a Ana Ruiz a ganado?', 'No mover a Ana Ruiz a ganado', 'Asignar Ana Ruiz a Desconocido']) {
    const result = await ask(question, { history: [{ role: 'assistant', content: 'Confirmed!' }] });
    assert.equal(result.proposal, undefined, question);
  }
  const command = await ask('Crear tarea llamar a Ana Ruiz mañana');
  assert.equal(command.proposal.data.lead_id, ana.id);
  assert.match(command.proposal.data.due_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await ask('Mover a Ana Ruiz a ganado')).proposal.data.status, 'won');
  assert.equal((await ask('Asignar Ana Ruiz a Noah Brooks')).proposal.data.assigned_to, 'Noah Brooks');
  assert.equal((await api('tasks')).tasks.length, 2);
  const saved = (await api('leads/' + ana.id)).lead;
  assert.equal(saved.status, 'new');
  assert.equal(saved.assigned_to, 'Ethan Parker');
  await d1.prepare("UPDATE sales_reps SET active = 0 WHERE tenant_id = 'swift-main'").run();
  assert.match((await ask('¿Quién está de turno ahora?')).reply, /no hay vendedores activos de turno/);
  await d1.prepare("UPDATE sales_reps SET active = 1, shift_start = 0, shift_end = 24 WHERE name = 'Noah Brooks'").run();
  const shift = await ask('¿Quién está de turno ahora?');
  assert.match(shift.reply, /Noah Brooks · 00:00–24:00 PT/);
  assert.doesNotMatch(shift.reply, /Ethan Parker/);
});

test('Assignments require a unique active owner and a click never invents one', async t => {
  const { origin, d1 } = await start(t);
  const api = await admin(origin);
  const rep = (await api('team', { name: 'Camila Torres', email: 'camila@example.com', shift: 'morning' })).rep;
  const lead = (await api('leads', { name: 'Lucía Paz', assigned_to: rep.name, phone: '8185550123' })).lead;
  const path = 'leads/' + lead.id;
  const member = 'team/' + rep.id;
  await api('team', { name: 'Cámila   Torres' }, 'POST', 400);
  await api('team', { name: 'José', email: 'Camila@example.com' }, 'POST', 400);
  await api(member, { name: 'Noah Brooks' }, 'PATCH', 400);
  await api(member, { shift: 'invalid' }, 'PATCH', 400);
  await api('team', { name: '¿Quién está de turno ahora?' }, 'POST', 400);
  for (const patch of [{ phone: 'hola' }, { email: 'abc' }, { deal_value: -100 }, { status: 'bad' },
    { priority: 'low' }, { assigned_to: 'Desconocido' }, { assigned_to: 'Noah Brooks', owner_id: rep.id }]) {
    await api(path, patch, 'PATCH', 400);
  }
  assert.equal((await api(path)).lead.assigned_to, rep.name);
  await api('tasks', { title: 'Imposible', due_date: '2026-02-30' }, 'POST', 400);
  await api('tasks', { title: 'Imposible', lead_id: 'missing' }, 'POST', 400);
  assert.equal((await api(path + '/call-click', {})).click.rep_id, rep.id);
  await api(member, { name: 'Camila Vega' }, 'PATCH');
  assert.equal((await api(path)).lead.assigned_to, 'Camila Vega');
  assert.equal((await api('team')).recent_clicks[0].rep_name, 'Camila Vega');
  await api(member, { active: false }, 'PATCH');
  await api(path, { assigned_to: '' }, 'PATCH');
  await api(path, { assigned_to: 'Camila Vega' }, 'PATCH', 400);
  assert.equal((await api(path + '/call-click', {})).click.rep_id, '');
  const { results } = await d1.prepare('SELECT id, tenant_id FROM leads').all();
  assert.equal(results.length, 1);
  await d1.prepare("INSERT INTO tenants (id, name, webhook_secret, analytics_secret, created_at) VALUES ('other', 'Other', 'local-only', 'local-only', '2020')").run();
  await d1.prepare("INSERT INTO leads (id, tenant_id, name, created_at, updated_at) VALUES ('private','other','Lucía Paz','2020','2020')").run();
  assert.equal((await api('copilot/resolve', { kind: 'lead', query: 'Lucia Paz' })).match.id, lead.id);
  assert.equal((await api('copilot/resolve', { kind: 'lead', query: 'private' })).match, null);
  await api('tasks', { title: 'Wrong tenant', lead_id: 'private' }, 'POST', 400);
});
