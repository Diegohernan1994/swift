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
  return async (path, data) => {
    const res = data ? await post(base + path, data, headers) : await fetch(base + path, { headers });
    assert.equal(res.ok, true, path + ' returned ' + res.status);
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

test('Copilot finds old records locally and sends only aggregates for a general question', async t => {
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
  assert.equal((await api('copilot/chat', { question: '¿Cuántos contactos tengo?' })).mode, 'gpt');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /Lead Prueba|local@example|2135550118|Only visible in CRM|recent_leads/);
});
