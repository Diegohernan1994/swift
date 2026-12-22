(() => {
  const STAGES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'];
  const DEFAULT_KANBAN_STAGES = ['new', 'qualified', 'won', 'lost'];
  const KANBAN_PREFS_KEY = 'swift_crm_kanban_prefs';
  const loadKanbanPrefs = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(KANBAN_PREFS_KEY) || 'null');
      if (saved && Array.isArray(saved.stages) && saved.stages.length) {
        return {
          stages: STAGES.filter((s) => saved.stages.includes(s)),
          fields: {
            value: saved.fields?.value !== false,
            priority: saved.fields?.priority !== false,
            source: Boolean(saved.fields?.source),
          },
        };
      }
    } catch {
      // ignore storage errors
    }
    return {
      stages: [...DEFAULT_KANBAN_STAGES],
      fields: { value: true, priority: true, source: false },
    };
  };
  const saveKanbanPrefs = (prefs) => {
    try {
      localStorage.setItem(KANBAN_PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore storage errors
    }
  };
  const kanbanPrefs = loadKanbanPrefs();
  const TAB_TITLE_KEYS = {
    agent: 'nav_agent',
    overview: 'nav_overview',
    leads: 'nav_leads',
    pipeline: 'nav_pipeline',
    team: 'nav_team',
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
    activeTab: 'agent',
    leads: [],
    board: [],
    reps: [],
    chatFlow: null,
    leadPage: 1,
    leadTotal: 0,
    pageSize: 50,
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

  function fmtCaTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const ca = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).format(d);
    const utc = d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    return `${ca} (${utc})`;
  }

  function telHref(phone) {
    const cleaned = String(phone || '').replace(/[^\d+]/g, '');
    return cleaned ? `tel:${cleaned}` : '#';
  }

  async function logCallClick(leadId) {
    const { res, data } = await api(`/api/crm/leads/${leadId}/call-click`, { method: 'POST' });
    if (res.ok && data?.ok) {
      await refreshAll();
      if (state.selectedLeadId === leadId) await openLeadDrawer(leadId);
    }
  }

  function makePhoneCell(lead) {
    const td = el('td');
    const wrap = el('div', { class: 'phone-cell' });
    if (lead.phone) {
      const a = el('a', { class: 'call-link', href: telHref(lead.phone) }, `☎ ${lead.phone}`);
      a.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void logCallClick(lead.id);
      });
      wrap.appendChild(a);
    } else {
      wrap.appendChild(el('span', { class: 'muted' }, t('no_phone_listed')));
    }
    const clicks = Number(lead.call_clicks || 0);
    wrap.appendChild(
      el(
        'span',
        { class: `call-count${clicks > 0 ? ' called' : ''}` },
        clicks > 0 ? t('call_clicks_count', { n: clicks }) : t('call_clicks_zero')
      )
    );
    td.appendChild(wrap);
    return td;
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
      await Promise.all([loadAnalytics(), loadWebhooks(), loadTasks(), loadTeam()]);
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

  // currentTarget is cleared after a submit handler yields. Keep the form reference
  // and never clear the fields until the server confirms the write.
  function bindSave(selector, save, afterSave) {
    const form = $(selector);
    const button = form.querySelector('button[type=submit]');
    const message = form.querySelector('output') || el('output', { class: 'form-error', 'aria-live': 'polite' });
    if (!message.parentNode) form.appendChild(message);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      message.textContent = '';
      let saved = false;
      try {
        const result = await save(new FormData(form));
        if (!result?.res.ok || !result.data?.ok) {
          message.textContent = result?.data?.error || t('save_failed');
          return;
        }
        saved = true;
        form.reset();
        await afterSave(result.data);
      } catch {
        message.textContent = t(saved ? 'refresh_failed' : 'save_failed');
      } finally {
        button.disabled = false;
      }
    });
  }

  bindSave('#auth-form', fd => api(state.setupAllowed ? '/api/crm/auth/setup' : '/api/crm/auth/login', {
    method: 'POST',
    body: JSON.stringify(Object.fromEntries(fd)),
  }), checkAuth);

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
    closeMenu();
  }

  $$('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  $$('[data-jump-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab)));
  const menu = $('#mobile-menu-btn');
  menu.setAttribute('aria-controls', 'sidebar');
  menu.setAttribute('aria-expanded', 'false');
  menu.addEventListener('click', () => {
    $('#sidebar').classList.add('open');
    menu.setAttribute('aria-expanded', 'true');
    $('#sidebar .nav-item.active')?.focus();
  });
  function closeMenu() {
    $('#sidebar').classList.remove('open');
    menu.setAttribute('aria-expanded', 'false');
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#sidebar').classList.contains('open')) {
      closeMenu();
      menu.focus();
    }
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('#mobile-menu-btn, #sidebar')) closeMenu();
  });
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

  let leadRequest = 0;
  async function loadLeads(page = state.leadPage) {
    const request = ++leadRequest;
    const qs = new URLSearchParams(buildLeadFiltersQuery());
    qs.set('page', String(page));
    const { data } = await api('/api/crm/leads?' + qs);
    if (!data?.ok || request !== leadRequest) return;
    state.leads = data.leads;
    state.leadPage = data.page;
    state.pageSize = data.limit;
    state.leadTotal = data.total;
    renderLeadsTable();
  }

  // Filters and pagination on the contacts table must not hide opportunities
  // on the board or remove contacts from the task picker.
  let boardRequest = 0;
  async function loadBoard() {
    const request = ++boardRequest;
    const items = [];
    for (let page = 1; ; page++) {
      const { data } = await api('/api/crm/leads?view=board&page=' + page);
      if (!data?.ok || request !== boardRequest) return;
      items.push(...data.leads);
      if (page * data.limit >= data.total || !data.leads.length) break;
    }
    state.board = items;
    renderKanban();
    renderOverviewLeads();
    populateTaskLeadSelect();
  }

  $('#leads-prev').addEventListener('click', () => loadLeads(state.leadPage - 1));
  $('#leads-next').addEventListener('click', () => loadLeads(state.leadPage + 1));

  function scoreClass(score) {
    const n = Number(score || 0);
    return n >= 70 ? 'high' : n >= 45 ? 'mid' : 'low';
  }

  function makeScoreBadge(score) {
    const n = Number(score || 0);
    return el('span', { class: `score-badge ${scoreClass(n)}` }, `${n}/100`);
  }

  function renderOverviewLeads() {
    const tbody = $('#overview-leads-body');
    clear(tbody);
    for (const lead of state.board.slice(0, 6)) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));
      const leadTd = el('td');
      leadTd.append(el('span', {}, lead.name));
      if (lead.is_overdue) {
        leadTd.append(' ', el('span', { class: 'badge overdue' }, t('badge_overdue')));
      }
      tr.append(
        leadTd,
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
    if (state.board.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '7', class: 'muted' }, t('no_leads_yet')));
      tbody.appendChild(tr);
    }
  }

  function renderLeadsTable() {
    const end = Math.min(state.leadPage * state.pageSize, state.leadTotal);
    $('#leads-page').textContent = t('lead_range', {
      first: state.leadTotal ? (state.leadPage - 1) * state.pageSize + 1 : 0,
      last: end,
      total: state.leadTotal,
    });
    $('#leads-prev').disabled = state.leadPage <= 1;
    $('#leads-next').disabled = end >= state.leadTotal;
    const tbody = $('#leads-table-body');
    clear(tbody);
    for (const lead of state.leads) {
      const tr = el('tr', { class: 'clickable' });
      tr.addEventListener('click', () => openLeadDrawer(lead.id));

      const nameTd = el('td');
      const nameRow = el('div');
      nameRow.append(el('strong', {}, lead.name));
      if (lead.is_overdue) nameRow.append(' ', el('span', { class: 'badge overdue' }, t('badge_overdue')));
      nameTd.append(
        nameRow,
        el('div', { class: 'muted' }, [lead.email, lead.phone].filter(Boolean).join(' · ') || t('no_contact_info'))
      );

      const srcTd = el('td');
      srcTd.append(
        el('div', {}, sourceLabel(lead.source)),
        el('div', { class: 'muted' }, [lead.utm_source, lead.utm_campaign].filter(Boolean).join(' / ') || t('direct'))
      );

      const scoreTd = el('td');
      scoreTd.appendChild(makeScoreBadge(lead.lead_score));

      const priTd = el('td');
      priTd.appendChild(el('span', { class: `badge ${lead.priority}` }, priorityLabel(lead.priority)));

      const stTd = el('td');
      stTd.appendChild(el('span', { class: `badge ${lead.status}` }, stageLabel(lead.status)));

      tr.append(
        nameTd,
        makePhoneCell(lead),
        el('td', {}, lead.assigned_to || '—'),
        el('td', {}, lead.company || '—'),
        el('td', {}, lead.interest || '—'),
        srcTd,
        scoreTd,
        priTd,
        stTd,
        el('td', {}, fmtMoney(lead.deal_value)),
        el('td', {}, (lead.created_at || '').replace('T', ' ').slice(0, 16))
      );
      tbody.appendChild(tr);
    }
    if (state.leads.length === 0) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '11', class: 'muted' }, t('no_leads_filter')));
      tbody.appendChild(tr);
    }
  }

  function renderKanban() {
    const stageChips = $('#kanban-stage-chips');
    const fieldChips = $('#kanban-field-chips');
    if (stageChips) {
      clear(stageChips);
      for (const st of STAGES) {
        const active = kanbanPrefs.stages.includes(st);
        const count = state.board.filter((l) => l.status === st).length;
        const chip = el(
          'button',
          { type: 'button', class: `kb-chip ${active ? 'active' : ''}`, 'aria-pressed': String(active) },
          `${active ? '✓ ' : '+ '}${stageLabel(st)}${!active && count ? ` (${count})` : ''}`
        );
        chip.addEventListener('click', () => {
          if (active && kanbanPrefs.stages.length <= 1) return;
          kanbanPrefs.stages = active
            ? kanbanPrefs.stages.filter((s) => s !== st)
            : STAGES.filter((s) => kanbanPrefs.stages.includes(s) || s === st);
          saveKanbanPrefs(kanbanPrefs);
          renderKanban();
        });
        stageChips.appendChild(chip);
      }
    }
    if (fieldChips) {
      clear(fieldChips);
      const defs = [
        ['value', 'kb_mod_value'],
        ['priority', 'kb_mod_priority'],
        ['source', 'kb_mod_source'],
      ];
      for (const [key, i18nKey] of defs) {
        const active = Boolean(kanbanPrefs.fields[key]);
        const chip = el(
          'button',
          { type: 'button', class: `kb-chip ${active ? 'active' : ''}`, 'aria-pressed': String(active) },
          `${active ? '✓ ' : '+ '}${t(i18nKey)}`
        );
        chip.addEventListener('click', () => {
          kanbanPrefs.fields[key] = !active;
          saveKanbanPrefs(kanbanPrefs);
          renderKanban();
        });
        fieldChips.appendChild(chip);
      }
    }

    const board = $('#kanban-board');
    clear(board);
    const activeStages = STAGES.filter((s) => kanbanPrefs.stages.includes(s));
    for (const stage of activeStages) {
      const items = state.board.filter((l) => l.status === stage);
      const totalVal = items.reduce((acc, l) => acc + Number(l.deal_value || 0), 0);
      const col = el('div', { class: 'kanban-col' });
      const head = el('div', { class: 'kanban-head' });
      head.append(el('strong', {}, `${stageLabel(stage)} (${items.length})`), el('span', {}, fmtMoney(totalVal)));
      const list = el('div', { class: 'kanban-items' });

      for (const lead of items) {
        const card = el('div', { class: 'kanban-card' });
        card.addEventListener('click', () => openLeadDrawer(lead.id));
        const topRow = el('div', { class: 'drawer-badges' });
        topRow.append(el('strong', {}, lead.name), makeScoreBadge(lead.lead_score));
        if (lead.is_overdue) topRow.append(el('span', { class: 'badge overdue' }, t('badge_overdue')));
        card.append(
          topRow,
          el('span', { class: 'muted' }, lead.company || lead.interest || sourceLabel(lead.source))
        );
        const metaParts = [];
        if (kanbanPrefs.fields.value) metaParts.push(fmtMoney(lead.deal_value));
        if (kanbanPrefs.fields.priority) metaParts.push(priorityLabel(lead.priority).toUpperCase());
        if (metaParts.length) card.appendChild(el('div', {}, metaParts.join(' · ')));
        if (kanbanPrefs.fields.source) {
          card.appendChild(
            el('div', { class: 'muted' }, [sourceLabel(lead.source), lead.utm_source].filter(Boolean).join(' / '))
          );
        }
        const actions = el('div', { class: 'kanban-card-actions' });
        const idx = activeStages.indexOf(stage);
        if (idx > 0) {
          const prevBtn = el('button', { type: 'button', class: 'btn ghost small' }, '←');
          prevBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: activeStages[idx - 1] }) });
            await refreshAll();
          });
          actions.appendChild(prevBtn);
        } else {
          actions.appendChild(el('span'));
        }
        if (idx < activeStages.length - 1) {
          const nextBtn = el('button', { type: 'button', class: 'btn primary small' }, '→');
          nextBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: activeStages[idx + 1] }) });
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
    const scoreBadge = $('#drawer-score-badge');
    scoreBadge.textContent = `${Number(lead.lead_score || 0)}/100`;
    scoreBadge.className = `score-badge ${scoreClass(lead.lead_score)}`;
    $('#drawer-overdue-badge').hidden = !lead.is_overdue;
    $('#drawer-name').textContent = lead.name;
    $('#drawer-company').textContent = [lead.company, lead.city].filter(Boolean).join(' · ') || t('no_company');

    const reasonsBox = $('#drawer-score-reasons');
    clear(reasonsBox);
    for (const r of lead.score_reasons || []) {
      reasonsBox.appendChild(el('span', { class: 'score-reason-pill' }, t(`sr_${r}`)));
    }

    const repCard = $('#drawer-rep-card');
    clear(repCard);
    if (lead.assigned_rep || lead.assigned_to) {
      const repName = lead.assigned_rep?.name || lead.assigned_to;
      const repShift = lead.assigned_rep?.shift ? t(`shift_${lead.assigned_rep.shift}`) : '';
      const repPhone = lead.assigned_rep?.phone || '';
      repCard.append(
        el('strong', {}, `${repName}${repShift ? ` · ${repShift}` : ''}`),
        el('span', { class: 'muted' }, repPhone ? `${t('rep_line_label')}: ${repPhone}` : '')
      );
    } else {
      repCard.appendChild(el('span', { class: 'muted' }, t('no_rep_assigned')));
    }

    const callRow = $('#drawer-call-row');
    clear(callRow);
    if (lead.phone) {
      const callBtn = el('a', { class: 'call-link', href: telHref(lead.phone) }, `☎ ${t('btn_call_now', { phone: lead.phone })}`);
      callBtn.addEventListener('click', () => {
        void logCallClick(lead.id);
      });
      callRow.appendChild(callBtn);
    } else {
      callRow.appendChild(el('span', { class: 'muted' }, t('no_phone_listed')));
    }
    const totalClicks = Number(lead.call_clicks || 0);
    callRow.appendChild(
      el(
        'span',
        { class: `call-count${totalClicks > 0 ? ' called' : ''}` },
        totalClicks > 0 ? t('call_clicks_count', { n: totalClicks }) : t('call_clicks_zero')
      )
    );

    const callLog = $('#drawer-call-log');
    clear(callLog);
    for (const c of lead.call_click_log || []) {
      const item = el('div', { class: 'note-item' });
      item.append(
        el('small', {}, fmtCaTime(c.clicked_at)),
        el('div', {}, `${c.rep_name || c.clicked_by || '—'}${c.rep_phone ? ` (${c.rep_phone})` : ''} → ${c.lead_phone || '—'}`)
      );
      callLog.appendChild(item);
    }
    if (!lead.call_click_log?.length) {
      callLog.appendChild(el('p', { class: 'muted' }, t('no_call_clicks')));
    }
    $('#drawer-draft-box').hidden = true;
    $('#draft-copy-btn').hidden = true;
    $('#drawer-draft-subject').hidden = true;
    $('#drawer-draft-body').value = '';
    $('#drawer-draft-note').textContent = '';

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

  bindSave('#drawer-note-form', fd => {
    const body = String(fd.get('body') || '').trim();
    if (!body || !state.selectedLeadId) return;
    return api(`/api/crm/leads/${state.selectedLeadId}/notes`, {
      method: 'POST', body: JSON.stringify({ body }),
    });
  }, () => state.selectedLeadId && openLeadDrawer(state.selectedLeadId));

  $('#drawer-delete-btn').addEventListener('click', async () => {
    if (!state.selectedLeadId) return;
    await api(`/api/crm/leads/${state.selectedLeadId}`, { method: 'DELETE' });
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
    await refreshAll();
  });

  async function generateDraft(channel) {
    if (!state.selectedLeadId) return;
    const box = $('#drawer-draft-box');
    const subjEl = $('#drawer-draft-subject');
    const bodyEl = $('#drawer-draft-body');
    const noteEl = $('#drawer-draft-note');
    const copyBtn = $('#draft-copy-btn');
    box.hidden = false;
    copyBtn.hidden = true;
    subjEl.hidden = true;
    bodyEl.value = t('draft_generating');
    noteEl.textContent = '';
    const lang = window.SwiftI18n?.getLang() === 'es' ? 'es' : 'en';
    const { res, data } = await api(`/api/crm/leads/${state.selectedLeadId}/draft`, {
      method: 'POST',
      body: JSON.stringify({ channel, lang }),
    });
    if (!res.ok || !data?.ok) {
      bodyEl.value = data?.error || t('save_failed');
      return;
    }
    if (data.subject) {
      subjEl.textContent = `${t('draft_subject_prefix')} ${data.subject}`;
      subjEl.hidden = false;
    }
    bodyEl.value = data.body || '';
    noteEl.textContent = data.mode === 'ai' ? t('draft_mode_ai') : t('draft_mode_local');
    copyBtn.hidden = false;
  }

  $('#draft-email-btn')?.addEventListener('click', () => generateDraft('email'));
  $('#draft-sms-btn')?.addEventListener('click', () => generateDraft('sms'));
  $('#draft-copy-btn')?.addEventListener('click', async () => {
    const btn = $('#draft-copy-btn');
    const subj = $('#drawer-draft-subject').hidden ? '' : `${$('#drawer-draft-subject').textContent}\n\n`;
    await navigator.clipboard.writeText(`${subj}${$('#drawer-draft-body').value}`).catch(() => {});
    const prev = btn.textContent;
    btn.textContent = t('btn_copied');
    setTimeout(() => (btn.textContent = prev), 1400);
  });

  $('#overdue-filter-btn')?.addEventListener('click', async () => {
    $('#filter-status').value = 'new';
    $('#filter-priority').value = '';
    $('#filter-source').value = '';
    $('#filter-search').value = '';
    switchTab('leads');
    await loadLeads(1);
  });

  // ---------- Filters, Export & New Lead ----------

  ['#filter-search', '#filter-status', '#filter-source', '#filter-priority'].forEach((sel) => {
    $(sel).addEventListener(sel === '#filter-search' ? 'input' : 'change', () => loadLeads(1));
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
  bindSave('#new-lead-form', fd => {
    const payload = Object.fromEntries(fd);
    payload.deal_value = Number(payload.deal_value || 0);
    return api('/api/crm/leads', { method: 'POST', body: JSON.stringify(payload) });
  }, async () => {
    $('#new-lead-modal').close();
    state.leadPage = 1;
    for (const input of $$('#tab-leads .toolbar input, #tab-leads .toolbar select')) input.value = '';
    await refreshAll();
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
    const overdueCount = Number(crm.overdue_count || 0);
    $('#overdue-banner').hidden = overdueCount === 0;
    if (overdueCount > 0) {
      $('#overdue-banner-title').textContent = t('overdue_banner_title', { n: overdueCount });
    }

    renderKpis($('#overview-kpis'), [
      {
        label: t('kpi_total_leads'),
        value: crm.total_leads,
        sub: overdueCount > 0 ? t('kpi_overdue_sub', { n: overdueCount }) : t('kpi_new_sub', { n: crm.new_leads }),
      },
      { label: t('kpi_avg_score'), value: `${crm.avg_score || 0}/100`, sub: t('kpi_qual_sub', { n: crm.qualification_rate }) },
      { label: t('kpi_qual_won'), value: crm.qualified_leads, sub: t('kpi_won_sub', { n: crm.won_leads }) },
      { label: t('kpi_active_pipe'), value: fmtMoney(crm.pipeline_value), sub: t('kpi_won_val_sub', { v: fmtMoney(crm.won_value) }) },
      { label: t('kpi_site_visits'), value: web.pageviews, sub: t('kpi_unique_sub', { n: web.unique_visitors }) },
      { label: t('kpi_avg_dwell'), value: fmtDwell(web.avg_dwell_seconds), sub: t('kpi_avg_scroll_sub', { n: web.avg_scroll_depth }) },
    ]);

    renderBars(
      $('#overview-funnel'),
      STAGES.map((st) => ({
        label: stageLabel(st),
        value: crm.funnel?.[st]?.count || 0,
        display: `${crm.funnel?.[st]?.count || 0} (${fmtMoney(crm.funnel?.[st]?.value || 0)})`,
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
    for (const l of state.board) {
      sel.appendChild(el('option', { value: l.id }, `${l.name} (${l.company || sourceLabel(l.source)})`));
    }
    sel.value = prev;
    if (sel.selectedIndex === -1) sel.value = '';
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

  bindSave('#task-create-form', fd => api('/api/crm/tasks', {
    method: 'POST', body: JSON.stringify(Object.fromEntries(fd)),
  }), refreshAll);

  $('#seed-demo-btn').addEventListener('click', async () => {
    await api('/api/crm/demo/seed', { method: 'POST' });
    await refreshAll();
  });

  // ---------- Internal CRM Copilot & Hybrid Voice ----------

  $('#open-copilot-top').addEventListener('click', () => {
    switchTab('agent');
    $('#copilot-input')?.focus();
  });

  async function speakText(text, localOnly = false) {
    if (!text) return;
    if (!localOnly && state.voiceMode === 'hybrid_openai') {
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

  function appendCopilotMsg(role, text, suggestedTab = '', mode = '', actionNote = null) {
    const box = $('#copilot-messages');
    const div = el('div', { class: `c-msg ${role}` });
    div.appendChild(el('div', {}, text));
    if (actionNote) {
      div.appendChild(el('div', { class: `action-pill${actionNote.ok ? '' : ' err'}` }, actionNote.label));
    }
    if (role === 'assistant') {
      const tools = el('div', { class: 'c-msg-tools' });
      const speakBtn = el('button', { type: 'button', class: 'btn ghost small' }, t('btn_listen'));
      if (mode && mode !== 'gpt') div.appendChild(el('small', { class: 'muted' }, t('local_answer')));
      speakBtn.addEventListener('click', () => speakText(text, mode !== 'gpt'));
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

  function detectChatFlowIntent(text) {
    const q = text.trim().toLowerCase();
    if (/^(agregar|nuevo|crear|sumar|add|create|new)\s+(un\s+|a\s+|new\s+)?(vendedor|seller|rep|sales\s*rep|asesor|agent)\b/i.test(q)) {
      return 'create_rep';
    }
    if (/^(modificar|editar|cambiar|actualizar|edit|update|modify)\s+(al?\s+|un\s+|the\s+)?(vendedor|seller|rep|sales\s*rep|asesor)\b/i.test(q)) {
      return 'update_rep';
    }
    if (/^(agregar|nuevo|crear|sumar|add|create|new)\s+(un\s+|a\s+|new\s+)?(lead|contacto|contact|cliente)\b/i.test(q)) {
      return 'create_lead';
    }
    if (/^(modificar|editar|cambiar|actualizar|edit|update|modify)\s+(al?\s+|un\s+|el\s+|the\s+)?(lead|contacto|contact)\b/i.test(q)) {
      return 'update_lead';
    }
    if (/^(agregar|crear|nueva|add|create|new)\s+(una\s+|a\s+|new\s+)?(tarea|task|recordatorio|reminder)$/i.test(q)) {
      return 'create_task';
    }
    if (/^(agregar|crear|nueva|add|create|new)\s+(una\s+|a\s+|new\s+)?(nota|note)\b/i.test(q)) {
      return 'add_note';
    }
    return null;
  }

  function isSkip(text) {
    return /^(saltar|omitir|ninguno|ninguna|no|skip|none|-)$/i.test(text.trim());
  }

  function isCancel(text) {
    return /^(cancelar|salir|stop|cancel|abort)$/i.test(text.trim());
  }

  function normalizeShift(text) {
    const v = text.trim().toLowerCase();
    if (/^(mañana|manana|morning|am|m)$/.test(v)) return 'morning';
    if (/^(tarde|afternoon|pm|t)$/.test(v)) return 'afternoon';
    return '';
  }

  function findLeadMatch(query) {
    const q = query.trim().toLowerCase();
    if (!q) return { match: null, ambiguous: [] };
    const pool = state.board.length ? state.board : state.leads;
    const exact = pool.filter(
      (l) => l.name.toLowerCase() === q || (l.email && l.email.toLowerCase() === q) || (l.phone && l.phone.trim() === query.trim())
    );
    if (exact.length === 1) return { match: exact[0], ambiguous: [] };
    if (exact.length > 1) return { match: null, ambiguous: exact.slice(0, 5).map((l) => l.name) };
    const partial = pool.filter(
      (l) => l.name.toLowerCase().includes(q) || (l.email && l.email.toLowerCase().includes(q)) || (l.phone && l.phone.includes(q))
    );
    if (partial.length === 1) return { match: partial[0], ambiguous: [] };
    if (partial.length > 1) return { match: null, ambiguous: partial.slice(0, 5).map((l) => l.name) };
    return { match: null, ambiguous: [] };
  }

  function findRepMatch(query) {
    const q = query.trim().toLowerCase();
    if (!q) return { match: null, ambiguous: [] };
    const exact = state.reps.filter((r) => r.name.toLowerCase() === q || (r.email && r.email.toLowerCase() === q));
    if (exact.length === 1) return { match: exact[0], ambiguous: [] };
    const partial = state.reps.filter((r) => r.name.toLowerCase().includes(q));
    if (partial.length === 1) return { match: partial[0], ambiguous: [] };
    if (partial.length > 1) return { match: null, ambiguous: partial.slice(0, 5).map((r) => r.name) };
    return { match: null, ambiguous: [] };
  }

  function parseDueDate(text) {
    const v = text.trim().toLowerCase();
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    if (/^(hoy|today)$/.test(v)) return new Date().toISOString().slice(0, 10);
    if (/^(mañana|manana|tomorrow)$/.test(v)) return new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    return null;
  }

  async function startChatFlow(type) {
    if ((type === 'update_rep' || type === 'update_lead') && !state.reps.length) {
      await loadTeam();
    }
    state.chatFlow = { type, step: 0, data: {} };
    if (type === 'create_rep') {
      appendCopilotMsg('assistant', t('cf_rep_name') + t('cf_hint_req'), 'team', 'action');
    } else if (type === 'update_rep') {
      const list = state.reps.map((r) => r.name).join(', ') || '—';
      appendCopilotMsg('assistant', t('cf_which_rep', { list }) + t('cf_hint_req'), 'team', 'action');
    } else if (type === 'create_lead') {
      appendCopilotMsg('assistant', t('cf_lead_name') + t('cf_hint_req'), 'leads', 'action');
    } else if (type === 'update_lead') {
      appendCopilotMsg('assistant', t('cf_which_lead') + t('cf_hint_req'), 'leads', 'action');
    } else if (type === 'create_task') {
      appendCopilotMsg('assistant', t('cf_task_title') + t('cf_hint_req'), 'tasks', 'action');
    } else if (type === 'add_note') {
      appendCopilotMsg('assistant', t('cf_note_lead') + t('cf_hint_req'), 'leads', 'action');
    }
  }

  async function handleChatFlowInput(raw) {
    const f = state.chatFlow;
    if (!f) return false;
    const val = raw.trim();
    if (isCancel(val)) {
      state.chatFlow = null;
      appendCopilotMsg('assistant', t('cf_cancelled'), '', 'action');
      return true;
    }

    const reply = (msg, tab = '', note = null) => appendCopilotMsg('assistant', msg, tab, 'action', note);
    const fail = (err) => reply(t('cf_error', { error: err || '' }), '', { ok: false, label: t('cf_error', { error: err || '' }) });

    if (f.type === 'create_rep') {
      if (f.step === 0) {
        f.data.name = val;
        f.step = 1;
        reply(t('cf_rep_phone', { name: f.data.name }) + t('cf_hint'));
        return true;
      }
      if (f.step === 1) {
        f.data.phone = isSkip(val) ? '' : val;
        f.step = 2;
        reply(t('cf_rep_shift', { name: f.data.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 2) {
        const sh = normalizeShift(val);
        if (!sh) { reply(t('cf_rep_shift_invalid')); return true; }
        f.data.shift = sh;
        f.step = 3;
        reply(t('cf_rep_email', { name: f.data.name }) + t('cf_hint'));
        return true;
      }
      if (f.step === 3) {
        f.data.email = isSkip(val) ? '' : val;
        state.chatFlow = null;
        const { res, data } = await api('/api/crm/team', { method: 'POST', body: JSON.stringify(f.data) });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const msg = t('cf_rep_created', { name: data.rep.name, shift: t(`shift_${data.rep.shift}`), phone: data.rep.phone || '—' });
        reply(msg, 'team', { ok: true, label: msg });
        return true;
      }
    }

    if (f.type === 'update_rep') {
      if (!state.reps.length) await loadTeam();
      if (f.step === 0) {
        const res = findRepMatch(val);
        if (res.ambiguous.length) { reply(t('cf_ambiguous', { list: res.ambiguous.join(', ') })); return true; }
        if (!res.match) { reply(t('cf_rep_not_found', { q: val, list: state.reps.map((r) => r.name).join(', ') })); return true; }
        f.data.rep = res.match;
        f.step = 1;
        reply(t('cf_rep_field', { name: res.match.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 1) {
        const map = { phone: 'phone', telefono: 'phone', teléfono: 'phone', shift: 'shift', turno: 'shift', active: 'active', activo: 'active', email: 'email', correo: 'email', name: 'name', nombre: 'name' };
        const field = map[val.toLowerCase()];
        if (!field) { reply(t('cf_rep_field_invalid')); return true; }
        f.data.field = field;
        f.step = 2;
        reply(t('cf_rep_val', { field: val, name: f.data.rep.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 2) {
        let patchVal = val;
        if (f.data.field === 'shift') {
          patchVal = normalizeShift(val);
          if (!patchVal) { reply(t('cf_rep_shift_invalid')); return true; }
        } else if (f.data.field === 'active') {
          if (/^(si|sí|yes|true|1|activo|active)$/i.test(val)) patchVal = true;
          else if (/^(no|false|0|inactivo|inactive)$/i.test(val)) patchVal = false;
          else { reply(t('cf_active_invalid')); return true; }
        }
        state.chatFlow = null;
        const { res, data } = await api(`/api/crm/team/${f.data.rep.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ [f.data.field]: patchVal }),
        });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const savedVal = f.data.field === 'shift' ? t(`shift_${data.rep.shift}`) : String(data.rep[f.data.field]);
        const msg = t('cf_rep_updated', { name: data.rep.name, field: f.data.field, val: savedVal });
        reply(msg, 'team', { ok: true, label: msg });
        return true;
      }
    }

    if (f.type === 'create_lead') {
      if (f.step === 0) { f.data.name = val; f.step = 1; reply(t('cf_lead_phone', { name: f.data.name }) + t('cf_hint')); return true; }
      if (f.step === 1) { f.data.phone = isSkip(val) ? '' : val; f.step = 2; reply(t('cf_lead_email', { name: f.data.name }) + t('cf_hint')); return true; }
      if (f.step === 2) { f.data.email = isSkip(val) ? '' : val; f.step = 3; reply(t('cf_lead_company', { name: f.data.name }) + t('cf_hint')); return true; }
      if (f.step === 3) { f.data.company = isSkip(val) ? '' : val; f.step = 4; reply(t('cf_lead_interest', { name: f.data.name }) + t('cf_hint')); return true; }
      if (f.step === 4) { f.data.interest = isSkip(val) ? 'Discovery Call' : val; f.step = 5; reply(t('cf_lead_value', { name: f.data.name }) + t('cf_hint')); return true; }
      if (f.step === 5) {
        if (isSkip(val)) {
          f.data.deal_value = 0;
        } else {
          const num = Number(val.replace(/[^\d.]/g, ''));
          if (!Number.isFinite(num) || !/\d/.test(val)) { reply(t('cf_value_invalid')); return true; }
          f.data.deal_value = Math.max(0, num);
        }
        state.chatFlow = null;
        const { res, data } = await api('/api/crm/leads', { method: 'POST', body: JSON.stringify(f.data) });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const msg = t('cf_lead_created', { name: data.lead.name, score: data.lead.lead_score ?? 0, rep: data.lead.assigned_to || '—' });
        reply(msg, 'leads', { ok: true, label: msg });
        return true;
      }
    }

    if (f.type === 'update_lead') {
      if (f.step === 0) {
        const res = findLeadMatch(val);
        if (res.ambiguous.length) { reply(t('cf_ambiguous', { list: res.ambiguous.join(', ') })); return true; }
        if (!res.match) { reply(t('cf_lead_not_found', { q: val })); return true; }
        f.data.lead = res.match;
        f.step = 1;
        reply(t('cf_lead_field', { name: res.match.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 1) {
        const map = {
          status: 'status', estado: 'status',
          priority: 'priority', prioridad: 'priority',
          deal_value: 'deal_value', valor: 'deal_value', value: 'deal_value',
          assigned_to: 'assigned_to', asignado: 'assigned_to', vendedor: 'assigned_to',
          phone: 'phone', telefono: 'phone', teléfono: 'phone',
          email: 'email', correo: 'email',
          company: 'company', empresa: 'company',
        };
        const field = map[val.toLowerCase()];
        if (!field) { reply(t('cf_lead_field_invalid')); return true; }
        f.data.field = field;
        f.step = 2;
        reply(t('cf_lead_val', { field: val, name: f.data.lead.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 2) {
        let patchVal = val;
        if (f.data.field === 'status') {
          const sm = { new: 'new', nuevo: 'new', nueva: 'new', contacted: 'contacted', contactado: 'contacted', contactada: 'contacted', qualified: 'qualified', calificado: 'qualified', calificada: 'qualified', proposal: 'proposal', propuesta: 'proposal', won: 'won', ganado: 'won', ganada: 'won', lost: 'lost', perdido: 'lost', perdida: 'lost' };
          patchVal = sm[val.toLowerCase()] || '';
          if (!patchVal) { reply(t('cf_status_invalid')); return true; }
        } else if (f.data.field === 'priority') {
          const pm = { hot: 'hot', caliente: 'hot', warm: 'warm', tibio: 'warm', tibia: 'warm', cold: 'cold', frio: 'cold', frío: 'cold', fria: 'cold', fría: 'cold' };
          patchVal = pm[val.toLowerCase()] || '';
          if (!patchVal) { reply(t('cf_priority_invalid')); return true; }
        } else if (f.data.field === 'deal_value') {
          const num = Number(val.replace(/[^\d.]/g, ''));
          if (!Number.isFinite(num) || !/\d/.test(val)) { reply(t('cf_value_invalid')); return true; }
          patchVal = Math.max(0, num);
        } else if (f.data.field === 'assigned_to') {
          if (!state.reps.length) await loadTeam();
          const rm = findRepMatch(val);
          if (rm.ambiguous.length) { reply(t('cf_ambiguous', { list: rm.ambiguous.join(', ') })); return true; }
          if (!rm.match) { reply(t('cf_rep_not_found', { q: val, list: state.reps.map((r) => r.name).join(', ') })); return true; }
          patchVal = rm.match.name;
        }
        state.chatFlow = null;
        const { res, data } = await api(`/api/crm/leads/${f.data.lead.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ [f.data.field]: patchVal }),
        });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const savedVal = f.data.field === 'status' ? stageLabel(data.lead.status) : f.data.field === 'priority' ? priorityLabel(data.lead.priority) : String(data.lead[f.data.field]);
        const msg = t('cf_lead_updated', { name: data.lead.name, field: f.data.field, val: savedVal });
        reply(msg, 'leads', { ok: true, label: msg });
        return true;
      }
    }

    if (f.type === 'create_task') {
      if (f.step === 0) { f.data.title = val; f.step = 1; reply(t('cf_task_lead') + t('cf_hint')); return true; }
      if (f.step === 1) {
        if (!isSkip(val)) {
          const lm = findLeadMatch(val);
          if (lm.ambiguous.length) { reply(t('cf_ambiguous', { list: lm.ambiguous.join(', ') })); return true; }
          if (!lm.match) { reply(t('cf_lead_not_found', { q: val }) + t('cf_hint')); return true; }
          f.data.lead_id = lm.match.id;
        }
        f.step = 2;
        reply(t('cf_task_due') + t('cf_hint'));
        return true;
      }
      if (f.step === 2) {
        if (isSkip(val)) {
          f.data.due_date = '';
        } else {
          const parsedDate = parseDueDate(val);
          if (!parsedDate) { reply(t('cf_date_invalid')); return true; }
          f.data.due_date = parsedDate;
        }
        state.chatFlow = null;
        const { res, data } = await api('/api/crm/tasks', { method: 'POST', body: JSON.stringify(f.data) });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const msg = t('cf_task_created', { title: data.task.title });
        reply(msg, 'tasks', { ok: true, label: msg });
        return true;
      }
    }

    if (f.type === 'add_note') {
      if (f.step === 0) {
        const lm = findLeadMatch(val);
        if (lm.ambiguous.length) { reply(t('cf_ambiguous', { list: lm.ambiguous.join(', ') })); return true; }
        if (!lm.match) { reply(t('cf_lead_not_found', { q: val })); return true; }
        f.data.lead = lm.match;
        f.step = 1;
        reply(t('cf_note_body', { name: lm.match.name }) + t('cf_hint_req'));
        return true;
      }
      if (f.step === 1) {
        state.chatFlow = null;
        const { res, data } = await api(`/api/crm/leads/${f.data.lead.id}/notes`, {
          method: 'POST',
          body: JSON.stringify({ body: val }),
        });
        if (!res.ok || !data?.ok) { fail(data?.error); return true; }
        await refreshAll();
        const msg = t('cf_note_added', { name: f.data.lead.name });
        reply(msg, 'leads', { ok: true, label: msg });
        return true;
      }
    }

    state.chatFlow = null;
    return false;
  }

  async function askCopilot(question) {
    const clean = question.trim();
    if (!clean) return;
    appendCopilotMsg('user', clean);
    $('#copilot-input').value = '';
    if (state.chatFlow) {
      await handleChatFlowInput(clean);
      return;
    }
    const intent = detectChatFlowIntent(clean);
    if (intent) {
      await startChatFlow(intent);
      return;
    }
    const { res, data } = await api('/api/crm/copilot/chat', {
      method: 'POST',
      body: JSON.stringify({ question: clean, history: state.copilotHistory }),
    });
    if (res.ok && data?.ok) {
      if (data.mode === 'gpt') {
        state.copilotHistory.push({ role: 'user', content: clean }, { role: 'assistant', content: data.reply });
        state.copilotHistory = state.copilotHistory.slice(-10);
      }
      let actionNote = null;
      if (data.executedAction) {
        if (data.executedAction.ok && data.executedAction.type === 'create_task') {
          actionNote = { ok: true, label: t('act_task_created', { title: data.executedAction.title }) };
          await refreshAll();
        } else if (data.executedAction.ok && data.executedAction.type === 'update_lead_status') {
          actionNote = {
            ok: true,
            label: t('act_status_updated', { name: data.executedAction.name, status: stageLabel(data.executedAction.status) }),
          };
          await refreshAll();
        } else if (!data.executedAction.ok) {
          actionNote = { ok: false, label: t('act_failed', { error: data.executedAction.error || '' }) };
        }
      } else if (data.action?.type === 'filter_leads') {
        $('#filter-status').value = data.action.status || '';
        $('#filter-priority').value = data.action.priority || '';
        $('#filter-source').value = data.action.source || '';
        $('#filter-search').value = data.action.search || '';
        await loadLeads(1);
        actionNote = { ok: true, label: t('act_filtered') };
      }
      appendCopilotMsg('assistant', data.reply, data.suggestedTab || '', data.mode, actionNote);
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
        speakText(data.reply, data.mode !== 'gpt');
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
    const SpeechRec = Reflect.get(window, 'SpeechRecognition') || Reflect.get(window, 'webkitSpeechRecognition');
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

  async function loadTeam() {
    const { data } = await api('/api/crm/team');
    if (!data?.ok) return;
    state.reps = data.reps || [];
    const clock = $('#team-clock-label');
    if (clock) {
      clock.textContent = t('team_clock_fmt', { hour: String(data.california_hour ?? 0).padStart(2, '0') });
    }
    const grid = $('#team-grid');
    clear(grid);
    for (const rep of data.reps || []) {
      const card = el('div', { class: `rep-card${rep.active ? '' : ' inactive'}` });
      const head = el('div', { class: 'rep-card-head' });
      const titleBox = el('div');
      titleBox.append(el('strong', {}, rep.name), el('small', {}, rep.email || ''));
      const statusBadge = el(
        'span',
        { class: `badge ${rep.on_shift_now ? 'on-shift' : 'off-shift'}` },
        rep.on_shift_now ? t('badge_on_shift') : t('badge_off_shift')
      );
      head.append(titleBox, statusBadge);

      const stats = el('div', { class: 'rep-stats' });
      for (const [val, lbl] of [
        [rep.assigned_leads || 0, t('rep_leads')],
        [rep.call_clicks || 0, t('rep_clicks')],
        [rep.leads_called || 0, t('rep_called')],
      ]) {
        const s = el('div', { class: 'rep-stat' });
        s.append(el('strong', {}, String(val)), el('span', {}, lbl));
        stats.appendChild(s);
      }

      const editRow = el('div', { class: 'rep-edit-row' });
      const phoneLabel = el('label', { class: 'muted' }, t('rep_line_label'));
      const phoneInput = el('input', { type: 'tel', value: rep.phone || '', maxlength: '40' });
      const shiftSelect = el('select');
      const optM = el('option', { value: 'morning' }, t('shift_morning'));
      const optA = el('option', { value: 'afternoon' }, t('shift_afternoon'));
      shiftSelect.append(optM, optA);
      shiftSelect.value = rep.shift || 'morning';
      editRow.append(phoneLabel, phoneInput, shiftSelect);

      const actionsRow = el('div', { class: 'rep-actions-row' });
      const toggleLabel = el('label', { class: 'rep-toggle' });
      const toggleCb = el('input', { type: 'checkbox' });
      toggleCb.checked = Boolean(rep.active);
      toggleLabel.append(toggleCb, el('span', {}, t('rep_active')));

      const saveBtn = el('button', { type: 'button', class: 'btn primary small' }, t('btn_save_rep'));
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        const { res } = await api(`/api/crm/team/${rep.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            phone: phoneInput.value.trim(),
            shift: shiftSelect.value,
            active: toggleCb.checked,
          }),
        });
        saveBtn.disabled = false;
        if (res.ok) {
          saveBtn.textContent = t('btn_saved');
          setTimeout(() => loadTeam(), 600);
        }
      });
      toggleCb.addEventListener('change', async () => {
        await api(`/api/crm/team/${rep.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: toggleCb.checked }),
        });
        await loadTeam();
      });
      actionsRow.append(toggleLabel, saveBtn);

      const lastCall = rep.last_click_at ? el('small', { class: 'muted' }, `${t('th_timestamp')}: ${fmtCaTime(rep.last_click_at)}`) : el('small', { class: 'muted' }, t('call_clicks_zero'));
      card.append(head, stats, editRow, actionsRow, lastCall);
      grid.appendChild(card);
    }

    const body = $('#team-clicks-body');
    clear(body);
    for (const c of data.recent_clicks || []) {
      const tr = el('tr');
      tr.append(
        el('td', {}, c.lead_name || c.lead_id),
        el('td', {}, c.lead_phone || '—'),
        el('td', {}, c.rep_name || '—'),
        el('td', {}, c.rep_phone || '—'),
        el('td', {}, c.clicked_by || '—'),
        el('td', {}, fmtCaTime(c.clicked_at))
      );
      body.appendChild(tr);
    }
    if (!data.recent_clicks?.length) {
      const tr = el('tr');
      tr.appendChild(el('td', { colspan: '6', class: 'muted' }, t('no_call_clicks')));
      body.appendChild(tr);
    }
  }

  async function refreshAll() {
    await Promise.all([loadLeads(), loadBoard(), loadAnalytics(), loadWebhooks(), loadTasks(), loadTeam()]);
  }

  checkAuth();
})();
