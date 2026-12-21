(() => {
  const STAGES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'];
  const TAB_TITLE_KEYS = {
    overview: 'nav_overview',
    leads: 'nav_leads',
    pipeline: 'nav_pipeline',
    'crm-analytics': 'nav_crm_analytics',
    'web-analytics': 'nav_web_analytics',
    webhooks: 'nav_webhooks',
    tasks: 'nav_tasks',
  };

  const t = (key, vars) => (window.SwiftI18n ? window.SwiftI18n.t(key, vars) : key);
  const stageLabel = (st) => t(`st_${st}`);
  const priorityLabel = (pr) => t(`pr_${pr}`);
  const sourceLabel = (src) => t(`src_${src}`);

  const state = {
    authenticated: false,
    setupAllowed: false,
    csrfToken: '',
    voiceMode: 'browser',
    activeTab: 'overview',
    leads: [],
    selectedLeadId: null,
    copilotHistory: [],
    recording: false,
    mediaRecorder: null,
    audioChunks: [],
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function el(tag, attrs = {}, text = '') {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    if (text) node.textContent = text;
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtMoney(v) {
    const num = Number(v || 0);
    return '$' + num.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }

  function fmtDwell(sec) {
    const s = Math.round(Number(sec || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${rem}s`;
  }

  function updateDynamicLabels() {
    $('#page-title').textContent = t(TAB_TITLE_KEYS[state.activeTab] || 'nav_overview');
    $('#copilot-voice-label').textContent =
      state.voiceMode === 'hybrid_openai' ? t('copilot_sub_hybrid') : t('copilot_sub_browser');

    if (!state.authenticated) {
      if (state.setupAllowed) {
        $('#auth-mode-pill').textContent = t('auth_pill_setup');
        $('#auth-title').textContent = t('auth_title_setup');
        $('#auth-subtitle').textContent = t('auth_sub_setup');
        $('#auth-fullname-wrap').hidden = false;
        $('#auth-submit').textContent = t('auth_btn_setup');
      } else {
        $('#auth-mode-pill').textContent = t('auth_pill_login');
        $('#auth-title').textContent = t('auth_title_login');
        $('#auth-subtitle').textContent = t('auth_sub_login');
        $('#auth-fullname-wrap').hidden = true;
        $('#auth-submit').textContent = t('auth_btn_login');
      }
    }
  }

  async function api(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.method && !['GET', 'HEAD'].includes(options.method.toUpperCase()) && state.csrfToken) {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    const res = await fetch(path, { credentials: 'same-origin', ...options, headers });
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('application/json')) {
      const data = await res.json();
      return { res, data };
    }
    return { res, data: null };
  }

  // ---------- Language Switcher ----------

  $$('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      window.SwiftI18n?.setLang(btn.dataset.lang);
    });
  });

  window.addEventListener('swift-crm-lang-change', async () => {
    updateDynamicLabels();
    if (state.authenticated) {
      renderLeadsTable();
      renderKanban();
      renderOverviewLeads();
      populateTaskLeadSelect();
      await Promise.all([loadAnalytics(), loadWebhooks(), loadTasks()]);
      if (state.selectedLeadId) await openLeadDrawer(state.selectedLeadId);
    }
  });

  // ---------- Auth ----------

  async function checkAuth() {
    const { data } = await api('/api/crm/auth/me');
    if (!data) return;
    state.authenticated = Boolean(data.authenticated);
    state.setupAllowed = Boolean(data.setupAllowed);
    state.csrfToken = data.csrfToken || '';
    state.voiceMode = data.voiceMode || 'browser';

    window.SwiftI18n?.applyStaticTranslations();

    if (state.authenticated) {
      $('#auth-view').hidden = true;
      $('#app-view').hidden = false;
      $('#user-name').textContent = data.user?.full_name || data.user?.username || 'Admin';
      $('#tenant-label').textContent = data.tenant?.name || 'Swift Ad Solutions';
      updateDynamicLabels();
      await refreshAll();
    } else {
      $('#app-view').hidden = true;
      $('#auth-view').hidden = false;
      updateDynamicLabels();
    }
  }

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const endpoint = state.setupAllowed ? '/api/crm/auth/setup' : '/api/crm/auth/login';
    $('#auth-error').textContent = '';
    const { res, data } = await api(endpoint, {
      method: 'POST',
      body: JSON.stringify({
        full_name: String(fd.get('full_name') || ''),
        username: String(fd.get('username') || ''),
        password: String(fd.get('password') || ''),
      }),
    });
    if (res.ok && data?.ok) {
      e.currentTarget.reset();
      await checkAuth();
    } else {
      $('#auth-error').textContent = data?.error || t('auth_failed');
    }
  });

  $('#logout-btn').addEventListener('click', async () => {
    await api('/api/crm/auth/logout', { method: 'POST' });
    state.authenticated = false;
    state.csrfToken = '';
    await checkAuth();
  });

  // ---------- Tabs ----------

  function switchTab(tab) {
    if (!TAB_TITLE_KEYS[tab]) return;
    state.activeTab = tab;
    $('#page-title').textContent = t(TAB_TITLE_KEYS[tab]);
    $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
    $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${tab}`));
    $('#sidebar').classList.remove('open');
  }

  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  $$('[data-jump-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab)));
  $('#mobile-menu-btn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#refresh-btn').addEventListener('click', refreshAll);

  // ---------- Render Helpers ----------

  function renderKpis(container, items) {
    clear(container);
    for (const item of items) {
      const card = el('div', { class: 'kpi-card' });
      card.append(el('span', {}, item.label), el('strong', {}, String(item.value)));
      if (item.sub) card.append(el('small', {}, item.sub));
      container.appendChild(card);
    }
  }

  function renderBars(container, rows, emptyKey = 'no_data') {
    clear(container);
    if (!rows || rows.length === 0) {
      container.appendChild(el('p', { class: 'muted' }, t(emptyKey)));
      return;
    }
    const max = Math.max(...rows.map((r) => Number(r.value || 0)), 1);
    for (const r of rows) {
      const row = el('div', { class: 'bar-row' });
      const meta = el('div', { class: 'bar-meta' });
      meta.append(el('span', {}, r.label), el('span', {}, r.display ?? String(r.value)));
      const track = el('div', { class: 'bar-track' });
      const fill = el('div', { class: 'bar-fill' });
      fill.style.width = `${Math.max(4, Math.round((Number(r.value || 0) / max) * 100))}%`;
      track.appendChild(fill);
      row.append(meta, track);
      container.appendChild(row);
    }
  }

  function buildLeadFiltersQuery() {
    const params = new URLSearchParams();
    const s = $('#filter-search').value.trim();
    const st = $('#filter-status').value;
    const src = $('#filter-source').value;
    const pr = $('#filter-priority').value;
    if (s) params.set('search', s);
    if (st) params.set('status', st);
    if (src) params.set('source', src);
    if (pr) params.set('priority', pr);
    return params.toString();
  }

  async function loadLeads() {
    const qs = buildLeadFiltersQuery();
    const { data } = await api('/api/crm/leads' + (qs ? `?${qs}` : ''));
    if (!data?.ok) return;
    state.leads = data.leads || [];
    renderLeadsTable();
    renderKanban();
    renderOverviewLeads();
    populateTaskLeadSelect();
  }

  function renderOverviewLeads() {
    const tbody = $('#overview-leads-body');
    clear(tbody);
    for (const lead of state.leads.slice(0, 6)) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));
      tr.append(
        el('td', {}, lead.name),
        el('td', {}, lead.company || '—'),
        el('td', {}, sourceLabel(lead.source)),
        el('td', {}, lead.interest || '—'),
        (() => {
          const td = el('td');
          td.appendChild(el('span', { class: `badge ${lead.status}` }, stageLabel(lead.status)));
          return td;
        })(),
        el('td', {}, fmtMoney(lead.deal_value)),
        el('td', {}, (lead.created_at || '').slice(0, 10))
      );
      tbody.appendChild(tr);
    }
    if (state.leads.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '7', class: 'muted' }, t('no_leads_yet')));
      tbody.appendChild(tr);
    }
  }

  function renderLeadsTable() {
    const tbody = $('#leads-table-body');
    clear(tbody);
    for (const lead of state.leads) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));

      const nameTd = el('td');
      nameTd.append(
        el('strong', {}, lead.name),
        el('div', { class: 'muted' }, [lead.email, lead.phone].filter(Boolean).join(' · ') || t('no_contact_info'))
      );

      const srcTd = el('td');
      srcTd.append(
        el('div', {}, sourceLabel(lead.source)),
        el('div', { class: 'muted' }, [lead.utm_source, lead.utm_campaign].filter(Boolean).join(' / ') || t('direct'))
      );

      const priTd = el('td');
      priTd.appendChild(el('span', { class: `badge ${lead.priority}` }, priorityLabel(lead.priority)));

      const stTd = el('td');
      stTd.appendChild(el('span', { class: `badge ${lead.status}` }, stageLabel(lead.status)));

      tr.append(
        nameTd,
        el('td', {}, lead.company || '—'),
        el('td', {}, lead.interest || '—'),
        srcTd,
        priTd,
        stTd,
        el('td', {}, fmtMoney(lead.deal_value)),
        el('td', {}, (lead.created_at || '').replace('T', ' ').slice(0, 16))
      );
      tbody.appendChild(tr);
    }
    if (state.leads.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '8', class: 'muted' }, t('no_leads_filter')));
      tbody.appendChild(tr);
    }
  }

  function renderKanban() {
    const board = $('#kanban-board');
    clear(board);
    for (const stage of STAGES) {
      const items = state.leads.filter((l) => l.status === stage);
      const totalVal = items.reduce((acc, l) => acc + Number(l.deal_value || 0), 0);
      const col = el('div', { class: 'kanban-col' });
      const head = el('div', { class: 'kanban-head' });
      head.append(el('strong', {}, `${stageLabel(stage)} (${items.length})`), el('span', {}, fmtMoney(totalVal)));
      const list = el('div', { class: 'kanban-items' });

      for (const lead of items) {
        const card = el('div', { class: 'kanban-card' });
        card.addEventListener('click', () => openLeadDrawer(lead.id));
        card.append(
          el('strong', {}, lead.name),
          el('span', { class: 'muted' }, lead.company || lead.interest || sourceLabel(lead.source)),
          el('div', {}, `${fmtMoney(lead.deal_value)} · ${priorityLabel(lead.priority).toUpperCase()}`)
        );
        const actions = el('div', { class: 'kanban-card-actions' });
        const idx = STAGES.indexOf(stage);
        if (idx > 0) {
          const prevBtn = el('button', { type: 'button', class: 'btn ghost small' }, '←');
          prevBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: STAGES[idx - 1] }) });
            await refreshAll();
          });
          actions.appendChild(prevBtn);
        } else {
          actions.appendChild(el('span'));
        }
        if (idx < STAGES.length - 1) {
          const nextBtn = el('button', { type: 'button', class: 'btn primary small' }, '→');
          nextBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: STAGES[idx + 1] }) });
            await refreshAll();
          });
          actions.appendChild(nextBtn);
        }
        card.appendChild(actions);
        list.appendChild(card);
      }

      col.append(head, list);
      board.appendChild(col);
    }
  }

  // ---------- Lead Detail Drawer ----------

  async function openLeadDrawer(leadId) {
    const { data } = await api(`/api/crm/leads/${leadId}`);
    if (!data?.ok || !data.lead) return;
    const lead = data.lead;
    state.selectedLeadId = lead.id;

    $('#drawer-source-badge').textContent = sourceLabel(lead.source);
    $('#drawer-name').textContent = lead.name;
    $('#drawer-company').textContent = [lead.company, lead.city].filter(Boolean).join(' · ') || t('no_company');

    const form = $('#drawer-edit-form');
    form.elements.status.value = lead.status;
    form.elements.priority.value = lead.priority;
    form.elements.deal_value.value = lead.deal_value || 0;
    form.elements.assigned_to.value = lead.assigned_to || '';

    const meta = $('#drawer-meta');
    clear(meta);
    const metaPairs = [
      [t('label_email'), lead.email || '—'],
      [t('label_phone'), lead.phone || '—'],
      [t('th_interest'), lead.interest || '—'],
      ['Website', lead.website || '—'],
      [t('th_received'), lead.submission_date_time || lead.created_at],
      ['First Contact', lead.first_contacted_at || t('not_yet')],
    ];
    for (const [k, v] of metaPairs) {
      meta.append(el('dt', {}, k), el('dd', {}, v));
    }

    $('#drawer-message').textContent = lead.message || t('no_message');
    $('#drawer-ai-summary').textContent = lead.ai_summary
      ? `${t('ai_summary_prefix')}\n${lead.ai_summary}`
      : t('no_ai_summary');

    const attr = $('#drawer-attribution');
    clear(attr);
    const attrPairs = [
      ['Page URL', lead.page_url || '—'],
      ['Page Title', lead.page_title || '—'],
      ['UTM Source', lead.utm_source || '—'],
      ['UTM Medium', lead.utm_medium || '—'],
      ['UTM Campaign', lead.utm_campaign || '—'],
      ['UTM Content / Term', [lead.utm_content, lead.utm_term].filter(Boolean).join(' / ') || '—'],
      ['Client IP', lead.client_ip || '—'],
      ['User Agent', lead.user_agent || '—'],
    ];
    for (const [k, v] of attrPairs) {
      attr.append(el('dt', {}, k), el('dd', {}, v));
    }

    const notesList = $('#drawer-notes-list');
    clear(notesList);
    for (const n of lead.notes || []) {
      const item = el('div', { class: 'note-item' });
      item.append(el('small', {}, `${n.author} · ${n.created_at.replace('T', ' ').slice(0, 16)}`), el('div', {}, n.body));
      notesList.appendChild(item);
    }
    if (!lead.notes || lead.notes.length === 0) {
      notesList.appendChild(el('p', { class: 'muted' }, t('no_notes')));
    }

    $('#lead-drawer').hidden = false;
  }

  $('#drawer-close').addEventListener('click', () => {
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
  });

  $('#drawer-edit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedLeadId) return;
    const fd = new FormData(e.currentTarget);
    await api(`/api/crm/leads/${state.selectedLeadId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: fd.get('status'),
        priority: fd.get('priority'),
        deal_value: Number(fd.get('deal_value') || 0),
        assigned_to: fd.get('assigned_to'),
      }),
    });
    await refreshAll();
    await openLeadDrawer(state.selectedLeadId);
  });

  $('#drawer-note-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.selectedLeadId) return;
    const fd = new FormData(e.currentTarget);
    const body = String(fd.get('body') || '').trim();
    if (!body) return;
    await api(`/api/crm/leads/${state.selectedLeadId}/notes`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    e.currentTarget.reset();
    await openLeadDrawer(state.selectedLeadId);
  });

  $('#drawer-delete-btn').addEventListener('click', async () => {
    if (!state.selectedLeadId) return;
    await api(`/api/crm/leads/${state.selectedLeadId}`, { method: 'DELETE' });
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
    await refreshAll();
  });

  // ---------- Filters, Export & New Lead ----------

  ['#filter-search', '#filter-status', '#filter-source', '#filter-priority'].forEach((sel) => {
    $(sel).addEventListener('input', loadLeads);
    $(sel).addEventListener('change', loadLeads);
  });

  $('#export-csv-btn').addEventListener('click', () => {
    const qs = buildLeadFiltersQuery();
    window.location.href = `/api/crm/leads/export?format=csv${qs ? `&${qs}` : ''}`;
  });
  $('#export-json-btn').addEventListener('click', () => {
    const qs = buildLeadFiltersQuery();
    window.location.href = `/api/crm/leads/export?format=json${qs ? `&${qs}` : ''}`;
  });

  $('#new-lead-btn').addEventListener('click', () => $('#new-lead-modal').showModal());
  $('#new-lead-close').addEventListener('click', () => $('#new-lead-modal').close());
  $('#new-lead-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const payload = Object.fromEntries(fd.entries());
    payload.deal_value = Number(payload.deal_value || 0);
    const { res } = await api('/api/crm/leads', { method: 'POST', body: JSON.stringify(payload) });
    if (res.ok) {
      e.currentTarget.reset();
      $('#new-lead-modal').close();
      await refreshAll();
    }
  });

  // ---------- Analytics (CRM + Web) ----------

  async function loadAnalytics() {
    const [crmRes, webRes] = await Promise.all([
      api('/api/crm/analytics/crm?days=30'),
      api('/api/crm/analytics/web?days=30'),
    ]);
    const crm = crmRes.data?.analytics;
    const web = webRes.data?.analytics;
    if (!crm || !web) return;

    $('#seed-banner').hidden = crm.total_leads > 0 || web.total_events > 0;

    renderKpis($('#overview-kpis'), [
      { label: t('kpi_total_leads'), value: crm.total_leads, sub: t('kpi_new_sub', { n: crm.new_leads }) },
      { label: t('kpi_qual_won'), value: crm.qualified_leads, sub: t('kpi_qual_sub', { n: crm.qualification_rate }) },
      { label: t('kpi_conv_rate'), value: `${crm.conversion_rate}%`, sub: t('kpi_won_sub', { n: crm.won_leads }) },
      { label: t('kpi_active_pipe'), value: fmtMoney(crm.pipeline_value), sub: t('kpi_won_val_sub', { v: fmtMoney(crm.won_value) }) },
      { label: t('kpi_site_visits'), value: web.pageviews, sub: t('kpi_unique_sub', { n: web.unique_visitors }) },
      { label: t('kpi_avg_dwell'), value: fmtDwell(web.avg_dwell_seconds), sub: t('kpi_avg_scroll_sub', { n: web.avg_scroll_depth }) },
    ]);

    renderBars(
      $('#overview-funnel'),
      STAGES.map((st) => ({
        label: stageLabel(st),
        value: crm.by_status?.[st]?.count || 0,
        display: `${crm.by_status?.[st]?.count || 0} (${fmtMoney(crm.by_status?.[st]?.value || 0)})`,
      }))
    );

    renderBars(
      $('#overview-origins'),
      (web.by_origin || []).map((o) => ({
        label: o.origin,
        value: o.visits,
        display: `${o.visits} · ${fmtDwell(o.avg_dwell)}`,
      })),
      'no_visits_yet'
    );

    renderKpis($('#crm-analytics-kpis'), [
      { label: t('kpi_total_leads'), value: crm.total_leads },
      { label: t('kpi_qual_rate'), value: `${crm.qualification_rate}%` },
      { label: t('kpi_close_rate'), value: `${crm.conversion_rate}%` },
      { label: t('kpi_open_pipe'), value: fmtMoney(crm.pipeline_value) },
      { label: t('kpi_won_rev'), value: fmtMoney(crm.won_value) },
      { label: t('kpi_open_tasks'), value: crm.open_tasks },
    ]);

    renderBars($('#crm-by-source'), (crm.by_source || []).map((s) => ({ label: sourceLabel(s.source), value: s.count })));
    renderBars($('#crm-by-interest'), (crm.by_interest || []).map((i) => ({ label: i.interest, value: i.count })));

    const trendBox = $('#crm-daily-trend');
    clear(trendBox);
    const maxDay = Math.max(...(crm.daily_trend || []).map((d) => d.count), 1);
    for (const d of crm.daily_trend || []) {
      const col = el('div', { class: 'trend-col' });
      const bar = el('div', { class: 'trend-bar', title: `${d.day}: ${d.count}` });
      bar.style.height = `${Math.max(8, Math.round((d.count / maxDay) * 100))}%`;
      col.append(bar, el('span', {}, d.day.slice(5)));
      trendBox.appendChild(col);
    }
    if (!crm.daily_trend?.length) trendBox.appendChild(el('p', { class: 'muted' }, t('no_lead_activity')));

    const campBody = $('#crm-campaigns-body');
    clear(campBody);
    for (const c of crm.by_campaign || []) {
      const tr = el('tr');
      tr.append(el('td', {}, c.utm_source), el('td', {}, c.utm_campaign), el('td', {}, String(c.count)));
      campBody.appendChild(tr);
    }

    renderKpis($('#web-analytics-kpis'), [
      { label: t('kpi_pageviews'), value: web.pageviews },
      { label: t('kpi_unique_visitors'), value: web.unique_visitors },
      { label: t('kpi_sessions'), value: web.sessions },
      { label: t('kpi_avg_dwell'), value: fmtDwell(web.avg_dwell_seconds) },
      { label: t('kpi_avg_scroll'), value: `${web.avg_scroll_depth}%` },
      { label: t('kpi_total_events'), value: web.total_events },
    ]);

    renderBars(
      $('#web-by-origin'),
      (web.by_origin || []).map((o) => ({
        label: o.origin,
        value: o.visits,
        display: `${o.visits} · ${fmtDwell(o.avg_dwell)}`,
      })),
      'waiting_traffic'
    );
    renderBars($('#web-by-device'), (web.by_device || []).map((d) => ({ label: d.device, value: d.count })), 'no_devices');
    renderBars($('#web-by-location'), (web.by_location || []).map((l) => ({ label: l.location, value: l.count })), 'no_locations');
    renderBars(
      $('#web-top-pages'),
      (web.top_pages || []).map((p) => ({ label: p.path, value: p.visits, display: `${p.visits} · ${fmtDwell(p.avg_dwell)}` })),
      'no_pages'
    );
    renderBars(
      $('#web-cta-events'),
      (web.cta_events || []).map((e) => ({ label: `${e.event} (${e.label})`, value: e.count })),
      'no_ctas'
    );

    const recentBody = $('#web-recent-body');
    clear(recentBody);
    for (const v of web.recent_visits || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, v.page_path),
        el('td', {}, v.cta_label ? `${v.event_name}: ${v.cta_label}` : v.event_name),
        el('td', {}, [v.utm_source || v.referrer_domain, v.utm_campaign].filter(Boolean).join(' / ')),
        el('td', {}, fmtDwell(v.dwell_seconds)),
        el('td', {}, `${v.scroll_depth}%`),
        el('td', {}, `${v.device_type} · ${v.browser}/${v.os}`),
        el('td', {}, [v.city, v.country].filter(Boolean).join(', ') || '—'),
        el('td', {}, (v.created_at || '').replace('T', ' ').slice(0, 16))
      );
      recentBody.appendChild(tr);
    }
    if (!web.recent_visits?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '8', class: 'muted' }, t('no_visits_yet')));
      recentBody.appendChild(tr);
    }
  }

  // ---------- Webhooks ----------

  async function loadWebhooks() {
    const { data } = await api('/api/crm/webhooks/config');
    if (!data?.ok) return;
    $('#wh-leads-url').value = data.leads_webhook_url || '';
    $('#wh-leads-secret').value = data.leads_webhook_secret || '';
    $('#wh-analytics-url').value = data.analytics_webhook_url || '';
    $('#wh-analytics-secret').value = data.analytics_webhook_secret || '';
    $('#wh-cf-snippet').value = data.cloudflare_env_snippet || '';

    const tbody = $('#webhook-events-body');
    clear(tbody);
    for (const ev of data.events || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, ev.event_id),
        el('td', {}, ev.endpoint_type),
        el('td', {}, ev.summary || '—'),
        el('td', {}, ev.source_ip || '—'),
        el('td', {}, (ev.received_at || '').replace('T', ' ').slice(0, 19))
      );
      tbody.appendChild(tr);
    }
    if (!data.events?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '5', class: 'muted' }, t('no_wh_events')));
      tbody.appendChild(tr);
    }
  }

  $$('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      await navigator.clipboard.writeText(target.value).catch(() => {});
      const prev = btn.textContent;
      btn.textContent = t('btn_copied');
      setTimeout(() => (btn.textContent = prev), 1400);
    });
  });

  $('#rotate-leads-secret').addEventListener('click', async () => {
    await api('/api/crm/webhooks/rotate', { method: 'POST', body: JSON.stringify({ kind: 'leads' }) });
    await loadWebhooks();
  });
  $('#rotate-analytics-secret').addEventListener('click', async () => {
    await api('/api/crm/webhooks/rotate', { method: 'POST', body: JSON.stringify({ kind: 'analytics' }) });
    await loadWebhooks();
  });
  $('#test-webhook-btn').addEventListener('click', async () => {
    $('#webhook-test-status').textContent = t('wh_testing');
    const { res, data } = await api('/api/crm/webhooks/test', { method: 'POST' });
    $('#webhook-test-status').textContent = res.ok
      ? t('wh_delivered', { id: data.event_id })
      : data?.error || t('wh_failed');
    await refreshAll();
  });

  // ---------- Tasks ----------

  function populateTaskLeadSelect() {
    const sel = $('#task-lead-select');
    const prev = sel.value;
    clear(sel);
    sel.appendChild(el('option', { value: '' }, t('opt_no_lead')));
    for (const l of state.leads) {
      sel.appendChild(el('option', { value: l.id }, `${l.name} (${l.company || sourceLabel(l.source)})`));
    }
    sel.value = prev;
  }

  async function loadTasks() {
    const { data } = await api('/api/crm/tasks');
    if (!data?.ok) return;
    const box = $('#tasks-list');
    clear(box);
    for (const task of data.tasks || []) {
      const row = el('div', { class: `task-row ${task.status === 'done' ? 'done' : ''}` });
      const left = el('div', { class: 'task-left' });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = task.status === 'done';
      cb.addEventListener('change', async () => {
        await api(`/api/crm/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ status: cb.checked ? 'done' : 'open' }) });
        await refreshAll();
      });
      const text = el('div');
      text.append(
        el('strong', {}, task.title),
        el('div', { class: 'muted' }, [task.lead_name, task.due_date ? `${t('due_prefix')} ${task.due_date}` : ''].filter(Boolean).join(' · ') || t('general_task'))
      );
      left.append(cb, text);
      row.append(left, el('span', { class: 'badge' }, task.status));
      box.appendChild(row);
    }
    if (!data.tasks?.length) box.appendChild(el('p', { class: 'muted' }, t('no_tasks')));
  }

  $('#task-create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { res } = await api('/api/crm/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title: String(fd.get('title') || ''),
        lead_id: String(fd.get('lead_id') || ''),
        due_date: String(fd.get('due_date') || ''),
      }),
    });
    if (res.ok) {
      e.currentTarget.reset();
      await refreshAll();
    }
  });

  $('#seed-demo-btn').addEventListener('click', async () => {
    await api('/api/crm/demo/seed', { method: 'POST' });
    await refreshAll();
  });

  // ---------- Internal CRM Copilot & Hybrid Voice ----------

  $('#open-copilot-top').addEventListener('click', () => {
    $('#copilot-panel').hidden = !$('#copilot-panel').hidden;
    if (!$('#copilot-panel').hidden) $('#copilot-input').focus();
  });
  $('#copilot-close').addEventListener('click', () => {
    $('#copilot-panel').hidden = true;
    window.speechSynthesis?.cancel();
  });

  async function speakText(text) {
    if (!text) return;
    if (state.voiceMode === 'hybrid_openai') {
      try {
        const res = await fetch('/api/crm/copilot/speak', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
          body: JSON.stringify({ text }),
        });
        if (res.ok && (res.headers.get('content-type') || '').includes('audio/')) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audio.onended = () => URL.revokeObjectURL(url);
          await audio.play();
          return;
        }
      } catch {
        // fallback to browser speechSynthesis
      }
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      const isEs = window.SwiftI18n?.getLang() === 'es' || /[áéíóúñ¿¡]/i.test(text);
      utter.lang = isEs ? 'es-MX' : 'en-US';
      window.speechSynthesis.speak(utter);
    }
  }

  function appendCopilotMsg(role, text, suggestedTab = '') {
    const box = $('#copilot-messages');
    const div = el('div', { class: `c-msg ${role}` });
    div.appendChild(el('div', {}, text));
    if (role === 'assistant') {
      const tools = el('div', { class: 'c-msg-tools' });
      const speakBtn = el('button', { type: 'button', class: 'btn ghost small' }, t('btn_listen'));
      speakBtn.addEventListener('click', () => speakText(text));
      tools.appendChild(speakBtn);
      if (suggestedTab && TAB_TITLE_KEYS[suggestedTab]) {
        const navBtn = el(
          'button',
          { type: 'button', class: 'btn primary small' },
          t('btn_open_tab', { tab: t(TAB_TITLE_KEYS[suggestedTab]) })
        );
        navBtn.addEventListener('click', () => switchTab(suggestedTab));
        tools.appendChild(navBtn);
      }
      div.appendChild(tools);
    }
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  async function askCopilot(question) {
    const clean = question.trim();
    if (!clean) return;
    appendCopilotMsg('user', clean);
    $('#copilot-input').value = '';
    const { res, data } = await api('/api/crm/copilot/chat', {
      method: 'POST',
      body: JSON.stringify({ question: clean, history: state.copilotHistory }),
    });
    if (res.ok && data?.ok) {
      state.copilotHistory.push({ role: 'user', content: clean }, { role: 'assistant', content: data.reply });
      state.copilotHistory = state.copilotHistory.slice(-10);
      appendCopilotMsg('assistant', data.reply, data.suggestedTab || '');
      if (Array.isArray(data.suggestedPrompts) && data.suggestedPrompts.length) {
        const chips = $('#copilot-chips');
        clear(chips);
        for (const p of data.suggestedPrompts) {
          const b = el('button', { type: 'button', class: 'c-chip' }, p);
          b.addEventListener('click', () => askCopilot(p));
          chips.appendChild(b);
        }
      }
      if ($('#copilot-autospeak').checked) {
        speakText(data.reply);
      }
    } else {
      appendCopilotMsg('assistant', data?.error || t('copilot_err'));
    }
  }

  $('#copilot-form').addEventListener('submit', (e) => {
    e.preventDefault();
    askCopilot($('#copilot-input').value);
  });

  $$('#copilot-chips .c-chip').forEach((btn) => {
    btn.addEventListener('click', () => askCopilot(btn.textContent || ''));
  });

  // Hybrid Voice Input
  const micBtn = $('#copilot-mic-btn');
  micBtn.addEventListener('click', async () => {
    if (state.recording && state.mediaRecorder) {
      state.mediaRecorder.stop();
      return;
    }

    if (state.voiceMode === 'hybrid_openai' && navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        state.audioChunks = [];
        const mr = new MediaRecorder(stream);
        state.mediaRecorder = mr;
        state.recording = true;
        micBtn.classList.add('recording');
        micBtn.textContent = t('btn_stop');

        mr.ondataavailable = (ev) => {
          if (ev.data.size > 0) state.audioChunks.push(ev.data);
        };
        mr.onstop = async () => {
          state.recording = false;
          micBtn.classList.remove('recording');
          micBtn.textContent = t('btn_mic');
          stream.getTracks().forEach((tck) => tck.stop());
          const blob = new Blob(state.audioChunks, { type: mr.mimeType || 'audio/webm' });
          const res = await fetch('/api/crm/copilot/transcribe', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': blob.type || 'audio/webm',
              'X-CSRF-Token': state.csrfToken,
            },
            body: blob,
          });
          const data = await res.json().catch(() => ({}));
          if (data.ok && data.text) {
            askCopilot(data.text);
          } else {
            startBrowserSpeechRecognition();
          }
        };
        mr.start();
        return;
      } catch {
        // Fallback to browser recognition
      }
    }

    startBrowserSpeechRecognition();
  });

  function startBrowserSpeechRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      appendCopilotMsg('assistant', t('copilot_no_voice'));
      return;
    }
    const rec = new SpeechRec();
    rec.lang = window.SwiftI18n?.getLang() === 'es' ? 'es-MX' : 'en-US';
    rec.interimResults = false;
    micBtn.classList.add('recording');
    micBtn.textContent = t('btn_listening');
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) askCopilot(transcript);
    };
    rec.onerror = () => {};
    rec.onend = () => {
      micBtn.classList.remove('recording');
      micBtn.textContent = t('btn_mic');
    };
    rec.start();
  }

  async function refreshAll() {
    await Promise.all([loadLeads(), loadAnalytics(), loadWebhooks(), loadTasks()]);
  }

  checkAuth();
})();
