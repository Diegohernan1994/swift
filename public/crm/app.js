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
    support: 'nav_support',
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
    chatContext: null,
    chatBusy: false,
    recording: false,
    mediaRecorder: null,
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
    return '$' + num.toLocaleString('en-US', { maximumFractionDigits: 2 });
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
    updateAgentHeader();
    selectResponseMode(responseMode);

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
    renderChatControls();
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
  function bindSave(selector, save, afterSave, confirmMsg = null) {
    const form = $(selector);
    const button = form.querySelector('button[type=submit]');
    const message = form.querySelector('output') || el('output', { class: 'form-error', 'aria-live': 'polite' });
    if (!message.parentNode) form.appendChild(message);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      const fd = new FormData(form);
      if (confirmMsg) {
        const prompt = typeof confirmMsg === 'function' ? confirmMsg(fd) : confirmMsg;
        if (prompt && !window.confirm(prompt)) return;
      }
      button.disabled = true;
      message.textContent = '';
      let saved = false;
      try {
        const result = await save(fd);
        if (!result?.res.ok || !result.data?.ok) {
          message.textContent = result?.data?.error || t('save_failed');
          return;
        }
        saved = true;
        const target = result.data.note?.lead_id || result.data.lead?.id;
        if (selector !== '#drawer-edit-form' && (selector !== '#drawer-note-form' || target === state.selectedLeadId)) form.reset();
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
    drawerRequest++;
    draftRequest++;
    state.selectedLeadId = null;
    $('#lead-drawer').hidden = true;
    resetConversation();
    selectResponseMode('swift');
    $('#copilot-autospeak').checked = false;
    await checkAuth();
  });

  // ---------- Tabs ----------

  function switchTab(tab) {
    if (!TAB_TITLE_KEYS[tab]) return;
    closeAgentPopover();
    if (tab !== 'agent' && (state.recording || recognition || micPending)) {
      chatTurn++;
      stopDictation();
    }
    state.activeTab = tab;
    updateAgentHeader();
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
            const target = activeStages[idx - 1];
            if (!window.confirm(say(`¿Mover "${lead.name}" a ${stageLabel(target)}?`, `Move "${lead.name}" to ${stageLabel(target)}?`))) return;
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: target }) });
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
            const target = activeStages[idx + 1];
            if (!window.confirm(say(`¿Mover "${lead.name}" a ${stageLabel(target)}?`, `Move "${lead.name}" to ${stageLabel(target)}?`))) return;
            await api(`/api/crm/leads/${lead.id}`, { method: 'PATCH', body: JSON.stringify({ status: target }) });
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

  let drawerRequest = 0;
  let draftRequest = 0;
  async function openLeadDrawer(leadId) {
    const request = ++drawerRequest;
    const { data } = await api(`/api/crm/leads/${leadId}`);
    if (request !== drawerRequest || !data?.ok || data.lead?.id !== leadId) return;
    draftRequest++;
    const lead = data.lead;
    if (state.selectedLeadId !== leadId) {
      $('#drawer-note-form').reset();
      $$('#lead-drawer output').forEach(node => { node.textContent = ''; });
    }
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
    const owner = form.elements.assigned_to;
    clear(owner);
    owner.appendChild(el('option', { value: '' }, t('no_rep_assigned')));
    for (const rep of state.reps.filter(r => r.active)) {
      owner.appendChild(el('option', { value: rep.name, 'data-owner-id': rep.id }, rep.name));
    }
    if (lead.assigned_to && !Array.from(owner.options).some(o => o.value === lead.assigned_to)) {
      owner.appendChild(el('option', { value: lead.assigned_to }, lead.assigned_to));
    }
    owner.value = lead.assigned_to || '';
    owner.dataset.initial = owner.value;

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
    drawerRequest++;
    draftRequest++;
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
  });

  bindSave('#drawer-edit-form', fd => {
    if (!state.selectedLeadId) return;
    const owner = $('#drawer-edit-form').elements.assigned_to;
    const payload = Object.fromEntries(fd);
    if (owner.dataset.initial === owner.value) delete payload.assigned_to;
    else payload.owner_id = owner.selectedOptions[0]?.dataset.ownerId;
    return api(`/api/crm/leads/${state.selectedLeadId}`, { method: 'PATCH', body: JSON.stringify(payload) });
  }, async ({ lead }) => {
    await refreshAll();
    if (state.selectedLeadId === lead.id) await openLeadDrawer(lead.id);
  }, () => say('¿Confirmás guardar los cambios de este lead?', 'Confirm saving changes to this lead?'));

  bindSave('#drawer-note-form', fd => {
    const body = String(fd.get('body') || '').trim();
    if (!body || !state.selectedLeadId) return;
    return api(`/api/crm/leads/${state.selectedLeadId}/notes`, {
      method: 'POST', body: JSON.stringify({ body }),
    });
  }, ({ note }) => state.selectedLeadId === note.lead_id && openLeadDrawer(note.lead_id),
    () => say('¿Confirmás agregar esta nota interna?', 'Confirm adding this internal note?'));

  $('#drawer-delete-btn').addEventListener('click', async () => {
    if (!state.selectedLeadId) return;
    const name = $('#drawer-name')?.textContent || 'this lead';
    if (!window.confirm(say(`¿Seguro que querés ELIMINAR a "${name}"? Esta acción no se puede deshacer.`, `Are you sure you want to DELETE "${name}"? This cannot be undone.`))) return;
    const id = state.selectedLeadId;
    const { res, data } = await api(`/api/crm/leads/${id}`, { method: 'DELETE' });
    if (!res.ok || !data?.ok) return;
    if (state.selectedLeadId !== id) return refreshAll();
    drawerRequest++;
    draftRequest++;
    $('#lead-drawer').hidden = true;
    state.selectedLeadId = null;
    await refreshAll();
  });

  async function generateDraft(channel) {
    if (!state.selectedLeadId) return;
    const request = ++draftRequest;
    const leadId = state.selectedLeadId;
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
    const { res, data } = await api(`/api/crm/leads/${leadId}/draft`, {
      method: 'POST',
      body: JSON.stringify({ channel, lang }),
    }).catch(() => ({}));
    if (request !== draftRequest || state.selectedLeadId !== leadId) return;
    if (!res?.ok || !data?.ok) {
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
  }, (fd) => say(`¿Confirmás crear el lead "${fd.get('name') || ''}"?`, `Confirm creating lead "${fd.get('name') || ''}"?`));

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
    if (!window.confirm(say('¿Rotar el secreto del webhook de Leads? Las integraciones que usen la clave anterior dejarán de funcionar.', 'Rotate the Leads webhook secret? Integrations using the old key will stop working.'))) return;
    await api('/api/crm/webhooks/rotate', { method: 'POST', body: JSON.stringify({ kind: 'leads' }) });
    await loadWebhooks();
  });
  $('#rotate-analytics-secret').addEventListener('click', async () => {
    if (!window.confirm(say('¿Rotar el secreto del webhook de Analytics? Las integraciones que usen la clave anterior dejarán de funcionar.', 'Rotate the Analytics webhook secret? Integrations using the old key will stop working.'))) return;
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
    const frequency = new Map();
    for (const l of state.board) frequency.set(l.name, (frequency.get(l.name) || 0) + 1);
    for (const l of state.board) {
      const detail = frequency.get(l.name) > 1 ? [l.company, l.email || l.phone, l.id].filter(Boolean).join(' · ') : l.company || sourceLabel(l.source);
      sel.appendChild(el('option', { value: l.id }, `${l.name} (${detail})`));
    }
    sel.value = prev;
    if (prev && sel.selectedIndex === -1) {
      sel.appendChild(el('option', { value: prev }, say('Contacto no disponible', 'Contact unavailable')));
      sel.value = prev;
    }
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
        const nextStatus = cb.checked ? 'done' : 'open';
        if (!window.confirm(say(`¿Confirmás marcar "${task.title}" como ${nextStatus === 'done' ? 'completada' : 'pendiente'}?`, `Mark "${task.title}" as ${nextStatus}?`))) {
          cb.checked = task.status === 'done';
          return;
        }
        cb.disabled = true;
        const result = await api(`/api/crm/tasks/${task.id}`, {
          method: 'PATCH', body: JSON.stringify({ status: nextStatus }),
        }).catch(() => null);
        if (!result?.data?.ok) {
          cb.checked = task.status === 'done';
          cb.disabled = false;
          if (!row.querySelector('output')) row.appendChild(el('output', { class: 'form-error' }, t('save_failed')));
          return;
        }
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
  }), refreshAll, (fd) => say(`¿Confirmás crear la tarea "${fd.get('title') || ''}"?`, `Confirm creating task "${fd.get('title') || ''}"?`));

  $('#seed-demo-btn').addEventListener('click', async () => {
    await api('/api/crm/demo/seed', { method: 'POST' });
    await refreshAll();
  });

  // ---------- Internal CRM Copilot & Hybrid Voice ----------

  const agentPanel = $('#copilot-panel');
  const agentInput = $('#copilot-input');
  const chatShortcut = $('#open-copilot-top');
  const resetDialog = $('#agent-reset');
  let responseMode = 'swift';
  let popoverTrigger = null;

  function updateAgentHeader() {
    const key = state.activeTab === 'agent' ? 'agent_new' : 'btn_open_copilot';
    chatShortcut.disabled = state.activeTab === 'agent' && state.chatBusy;
    chatShortcut.querySelector('span').dataset.i18n = key;
    chatShortcut.querySelector('span').textContent = t(key);
    chatShortcut.setAttribute('aria-label', t(key));
    chatShortcut.title = t(key);
    $$('.nav-item').forEach(btn => {
      if (btn.dataset.tab === state.activeTab) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
  }

  function resetConversation() {
    chatTurn++;
    stopDictation();
    state.chatFlow = state.chatContext = null;
    closeAgentPopover();
    messageList.replaceChildren();
    agentPanel.classList.remove('is-thread');
    agentInput.value = '';
    window.speechSynthesis?.cancel();
    renderChatControls();
  }

  chatShortcut.addEventListener('click', () => {
    if (state.activeTab !== 'agent') switchTab('agent');
    else if (messageList.childElementCount || agentInput.value.trim()) {
      resetDialog.returnValue = '';
      resetDialog.showModal();
      return;
    }
    agentInput.focus();
  });
  resetDialog.addEventListener('close', () => {
    if (resetDialog.returnValue === 'reset') resetConversation();
    agentInput.focus();
  });

  function fitComposer() {
    if (!agentInput.clientWidth) return;
    agentInput.style.height = 'auto';
    agentInput.style.height = agentInput.scrollHeight + 'px';
  }
  agentInput.addEventListener('input', fitComposer);
  agentInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      $('#copilot-form').requestSubmit();
    }
  });
  new ResizeObserver(fitComposer).observe(agentPanel);

  function placeAgentPopover() {
    if (!popoverTrigger) return;
    const pop = document.getElementById(popoverTrigger.getAttribute('aria-controls'));
    const rect = popoverTrigger.getBoundingClientRect();
    const pad = 8;
    const view = window.visualViewport;
    const top = (view?.offsetTop || 0) + pad;
    const bottom = top + (view?.height || window.innerHeight) - pad * 2;
    const above = rect.top - pad - top;
    const below = bottom - rect.bottom - pad;
    const opensUp = above >= below;
    const available = Math.max(above, below);
    // On a short screen, let the popup cover the bar instead of clipping menu items.
    const overlay = available < 155;
    pop.style.maxHeight = (overlay ? bottom - top : available) + 'px';
    pop.style.left = Math.max(pad, Math.min(rect.left, window.innerWidth - pop.offsetWidth - pad)) + 'px';
    pop.style.top = (overlay ? top : opensUp ? rect.top - pad - pop.offsetHeight : rect.bottom + pad) + 'px';
  }
  function closeAgentPopover(restoreFocus = false) {
    if (!popoverTrigger) return;
    const trigger = popoverTrigger;
    popoverTrigger = null;
    trigger.setAttribute('aria-expanded', 'false');
    document.getElementById(trigger.getAttribute('aria-controls')).hidden = true;
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  for (const trigger of $$('#copilot-form [aria-controls]')) {
    const pop = document.getElementById(trigger.getAttribute('aria-controls'));
    trigger.addEventListener('click', () => {
      const toggleOff = trigger === popoverTrigger;
      closeAgentPopover();
      if (toggleOff) return;
      popoverTrigger = trigger;
      trigger.setAttribute('aria-expanded', 'true');
      pop.hidden = false;
      placeAgentPopover();
      (pop.querySelector('[aria-pressed="true"]') || pop.querySelector('button')).focus({ preventScroll: true });
    });
    pop.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAgentPopover(true);
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        const buttons = Array.from(pop.querySelectorAll('button'));
        const i = buttons.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
          (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus();
      } else if (e.key === 'Tab') closeAgentPopover(true);
    });
  }
  for (const name of ['pointerdown', 'focusin']) {
    document.addEventListener(name, e => {
      if (popoverTrigger && !popoverTrigger.contains(e.target) && !e.target.closest('.agent-popover')) closeAgentPopover();
    });
  }
  window.addEventListener('resize', placeAgentPopover);
  // Some mobile keyboards reduce only the visual viewport.
  function syncAgentViewport() {
    const viewport = window.visualViewport;
    const shell = $('#app-view');
    if (viewport && viewport.scale === 1 && viewport.height < window.innerHeight - 75) {
      shell.style.setProperty('--agent-height', Math.floor(viewport.height) + 'px');
      shell.classList.add('agent-keyboard');
    } else {
      shell.style.removeProperty('--agent-height');
      shell.classList.remove('agent-keyboard');
    }
    placeAgentPopover();
  }
  window.visualViewport?.addEventListener('resize', syncAgentViewport);
  syncAgentViewport();

  function selectResponseMode(mode) {
    responseMode = mode;
    const button = $('#agent-mode');
    for (const opt of $$('#agent-modes button')) {
      const chosen = opt.dataset.mode === mode;
      opt.setAttribute('aria-pressed', String(chosen));
      if (!chosen) continue;
      const name = opt.querySelector('span').firstChild.textContent;
      button.querySelector('span').textContent = name;
      button.querySelector('use').setAttribute('href', opt.querySelector('use').getAttribute('href'));
      button.title = t('agent_modes') + ' · ' + name;
      button.setAttribute('aria-label', button.title);
    }
  }
  $('#agent-modes').addEventListener('click', e => {
    const opt = e.target.closest('button');
    if (!opt) return;
    selectResponseMode(opt.dataset.mode);
    closeAgentPopover(true);
    agentInput.focus();
  });
  $('#agent-actions').addEventListener('click', e => {
    const action = e.target.closest('button');
    if (!action) return;
    closeAgentPopover(true);
    askCopilot(t('flow_' + action.dataset.start));
  });
  $('#copilot-autospeak').addEventListener('change', e => {
    if (!e.target.checked) window.speechSynthesis?.cancel();
  });

  function agentIcon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'crm-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#ci-' + name);
    svg.appendChild(use);
    return svg;
  }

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

  function appendCopilotMsg(role, text, suggestedTab = '', withSource = false) {
    agentPanel.classList.add('is-thread');
    const box = $('#copilot-messages');
    const div = el('div', { class: `c-msg ${role}` });
    div.appendChild(el('div', {}, text));
    if (role === 'assistant') {
      div.appendChild($('.agent-emblem .agent-avatar').cloneNode(true));
      if (withSource && TAB_TITLE_KEYS[suggestedTab]) {
        const time = new Date().toLocaleTimeString(spanish() ? 'es-AR' : 'en-US', {
          timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit',
        }) + ' PT';
        const source = el('div', { class: 'c-msg-source' });
        source.append(agentIcon('book'), [t('agent_source'), t(TAB_TITLE_KEYS[suggestedTab]), time].join(' · '));
        div.appendChild(source);
      }
      const tools = el('div', { class: 'c-msg-tools' });
      const speakBtn = el('button', { type: 'button' });
      speakBtn.append(agentIcon('sound'), t('btn_listen'));
      speakBtn.addEventListener('click', () => speakText(text, true));
      tools.appendChild(speakBtn);
      if (navigator.clipboard?.writeText) {
        const copy = el('button', { type: 'button' });
        copy.append(agentIcon('copy'), t('agent_copy'));
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(text);
            copy.replaceChildren(agentIcon('check'), t('agent_copied'));
          } catch {
            copy.textContent = say('No se pudo copiar', 'Unable to copy');
          }
          setTimeout(() => copy.replaceChildren(agentIcon('copy'), t('agent_copy')), 1800);
        });
        tools.appendChild(copy);
      }
      if (suggestedTab && TAB_TITLE_KEYS[suggestedTab]) {
        const navBtn = el(
          'button',
          { type: 'button', class: 'agent-jump' },
          t('btn_open_tab', { tab: t(TAB_TITLE_KEYS[suggestedTab]) })
        );
        navBtn.addEventListener('click', () => switchTab(suggestedTab));
        tools.appendChild(navBtn);
      }
      div.appendChild(tools);
    }
    box.appendChild(div);
    // Show the start of longer replies instead of dropping the reader at the toolbar.
    positionLatest();
  }

  const messageList = $('#copilot-messages');
  let followLatest = true;
  function positionLatest() {
    const last = messageList.lastElementChild;
    if (!last || !messageList.clientHeight) return;
    const delta = last.getBoundingClientRect().top - messageList.getBoundingClientRect().top;
    messageList.scrollTop = Math.max(0, messageList.scrollTop + delta - 10);
    followLatest = true;
  }

  messageList.addEventListener('scroll', () => {
    const last = messageList.lastElementChild;
    if (last && messageList.clientHeight) {
      followLatest = last.getBoundingClientRect().top - messageList.getBoundingClientRect().top <= messageList.clientHeight;
    }
  });
  new ResizeObserver(() => {
    if (followLatest) positionLatest();
  }).observe(messageList);

  const fold = text => text.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ');
  const spanish = () => window.SwiftI18n?.getLang() === 'es';
  const say = (es, en) => spanish() ? es : en;
  const chatReply = (text, tab) => appendCopilotMsg('assistant', text, tab);
  const flowSteps = {
    create_rep: [['name', 'rep_name'], ['phone', 'rep_phone', true], ['shift', 'rep_shift'], ['email', 'rep_email']],
    create_lead: [['name', 'lead_name'], ['phone', 'lead_phone', true], ['email', 'lead_email', true],
      ['company', 'lead_company', true], ['interest', 'lead_interest', true], ['deal_value', 'lead_value', true]],
    update_lead: [['lead', 'which_lead'], ['field', 'lead_field'], ['value', 'lead_val']],
    update_rep: [['rep', 'which_rep'], ['field', 'rep_field'], ['value', 'rep_val']],
    create_task: [['title', 'task_title'], ['lead', 'task_lead', true], ['due_date', 'task_due', true]],
    add_note: [['lead', 'note_lead'], ['body', 'note_body']],
  };
  const flowTabs = { create_rep: 'team', update_rep: 'team', create_lead: 'leads', update_lead: 'leads', create_task: 'tasks', add_note: 'leads' };
  const fieldNames = {
    phone: ['teléfono', 'phone'], email: ['correo', 'email'], shift: ['turno', 'shift'], active: ['activo', 'active'],
    name: ['nombre', 'name'], status: ['estado', 'status'], priority: ['prioridad', 'priority'],
    deal_value: ['valor', 'value'], assigned_to: ['vendedor', 'owner', 'asignado'], company: ['empresa', 'company'],
    interest: ['interés', 'interest'], title: ['título', 'title'], due_date: ['vencimiento', 'due date'], body: ['nota', 'note'],
  };
  const fieldLabel = key => fieldNames[key]?.[spanish() ? 0 : 1] || key;
  const optionSets = {
    shift: { morning: ['manana', 'am', 'm'], afternoon: ['tarde', 'pm', 't'] },
    status: { new: ['nuevo', 'nueva'], contacted: ['contactado', 'contactada'], qualified: ['calificado', 'calificada'],
      proposal: ['propuesta'], won: ['ganado', 'ganada'], lost: ['perdido', 'perdida'] },
    priority: { hot: ['caliente'], warm: ['tibio', 'tibia'], cold: ['frio', 'fria'] },
    active: { true: ['si', 'yes', '1', 'activo', 'active'], false: ['no', '0', 'inactivo', 'inactive'] },
  };

  function detectChatFlowIntent(q) {
    const match = q.match(/^(?:quiero |necesito |i want to )?(agregar|nuevo|nueva|crear|sumar|add|create|new|modificar|editar|cambiar|actualizar|edit|update|modify) (?:un |una |a |al |el |la |the |new )?(vendedor|seller|rep|sales ?rep|asesor|agent|lead|contacto|contact|cliente|tarea|task|recordatorio|reminder|nota|note)$/);
    if (!match) return '';
    const edit = /^(modificar|editar|cambiar|actualizar|edit|update|modify)$/.test(match[1]);
    if (/^(tarea|task|recordatorio|reminder)$/.test(match[2])) return edit ? '' : 'create_task';
    if (/^(nota|note)$/.test(match[2])) return edit ? '' : 'add_note';
    return (edit ? 'update_' : 'create_') + (/^(lead|contacto|contact|cliente)$/.test(match[2]) ? 'lead' : 'rep');
  }

  function isChatQuery(text) {
    return /[¿?]/.test(text) || /^(quien(?:es)?|que|como|cuand[oa]|cuant[oa]s?|donde|cual(?:es)?|por que|hay|mostra(?:me|r)?|muestra(?:me)?|busca(?:r|me)?|dame|decime|dime|quiero (?:ver|saber)|me (?:podes|decis|mostras)|podes|puedes|ver|list[ar]?|filtra[r]?|resumen|ayuda|hola|how|who|what|where|when|which|why|can you|show|find|look up|help|list|search|filter|leads|contactos|tareas|visitas|equipo|turnos|vendedores|pipeline|metricas|analiticas|tasks|contacts|sales reps|team|on shift)\b/.test(text) ||
      /^(?:correo|telefono|estado|vendedor|valor|notas|turno|email|phone|status|notes|shift) (?:de|del|of|for) /.test(text);
  }

  function formatField(key, value) {
    if (key === 'status') return stageLabel(value);
    if (key === 'priority') return priorityLabel(value);
    if (key === 'shift') return t('shift_' + value);
    if (key === 'active') return value ? say('sí', 'yes') : 'no';
    if (key === 'deal_value') return 'USD ' + value;
    return value || '—';
  }

  function stepOf(f) {
    return flowSteps[f.type][f.step];
  }

  function promptFor(f) {
    const who = f.lead || f.rep;
    if (f.review) {
      const lines = [say('Revisá antes de guardar', 'Review before saving') + ' · ' + t('flow_' + f.type)];
      if (who) lines.push([who.name, who.company, who.email || who.phone, '#' + who.id].filter(Boolean).join(' · '));
      if (f.type === 'create_task' && !who) lines.push(say('Sin contacto vinculado', 'No linked contact'));
      for (const [key, value] of Object.entries(f.data)) {
        if (key !== 'lead_id') lines.push(fieldLabel(key) + ' · ' + formatField(key, value));
      }
      if (f.type === 'create_lead') lines.push(say('Vendedor por asignación automática', 'Automatic rep assignment'));
      return lines.join('\n');
    }
    const [, prompt] = stepOf(f);
    return t('cf_' + prompt, {
      name: who?.name || f.data.name, field: fieldLabel(f.field), list: state.reps.map(r => r.name).join(', ') || '—',
    });
  }

  function renderChatControls() {
    const f = state.chatFlow;
    const chips = $('#copilot-chips');
    chips.scrollLeft = 0;
    for (const btn of chips.querySelectorAll('[data-prompt]')) btn.hidden = !!f && btn.dataset.prompt !== '4';
    chips.querySelectorAll('[data-flow]').forEach(b => b.remove());
    const control = (key, label) => {
      const btn = el('button', { class: 'c-chip', type: 'button', 'data-flow': key }, label);
      btn.addEventListener('click', () => askCopilot(label));
      chips.prepend(btn);
    };
    if (f) {
      control('cancel', say('Cancelar', 'Cancel'));
      if (f.review) control('confirm', say('Confirmar', 'Confirm'));
      else if (stepOf(f)[2]) control('skip', say('Saltar', 'Skip'));
    }
    $('#copilot-input').placeholder = f ? (f.review ? say('Confirmar o cancelar', 'Confirm or cancel') :
      t('flow_' + f.type) + ' · ' + (f.step + 1) + '/' + flowSteps[f.type].length) : t('copilot_ph');
    const busy = state.chatBusy;
    $('#copilot-form').setAttribute('aria-busy', String(busy));
    $('#copilot-input').readOnly = busy;
    for (const b of $$('#copilot-chips button, #copilot-form button, #agent-actions button')) b.disabled = busy;
    $('#agent-add').hidden = !!f;
    $('.tool-rule').hidden = !!f;
    chatShortcut.disabled = busy && state.activeTab === 'agent';
    $('#agent-status').textContent = busy ? t('agent_busy') : '';
    fitComposer();
  }

  async function findContact(kind, query) {
    const { res, data } = await api('/api/crm/copilot/resolve', {
      method: 'POST', body: JSON.stringify({ kind, query }),
    });
    if (!res.ok || !data?.ok) throw new Error('Lookup failed');
    if (data.ambiguous.length) chatReply(t('cf_ambiguous', { list: data.ambiguous.join('\n') }));
    else if (!data.match) chatReply(t('cf_' + kind + '_not_found', { q: query, list: state.reps.map(r => r.name).join(', ') }));
    return data.match;
  }

  function parseDueDate(text) {
    let date = text;
    if (/^(hoy|today|manana|tomorrow)$/.test(text)) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());
      const d = new Date(today + 'T12:00:00Z');
      if (/^(manana|tomorrow)$/.test(text)) d.setUTCDate(d.getUTCDate() + 1);
      date = d.toISOString().slice(0, 10);
    }
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().slice(0, 10) === date ? date : '';
  }

  async function handleChatFlowInput(f, raw, q) {
    if (f.review) {
      if (/^(confirmar|confirm)$/.test(q)) return saveChatChange(f);
      return chatReply(say('Usá Confirmar para guardar o Cancelar para descartar.', 'Choose Confirm to save or Cancel to discard.'));
    }
    const [step, , optional] = stepOf(f);
    const field = step === 'value' ? f.field : step;
    const skip = /^(saltar|omitir|skip|-)$/.test(q) || (optional && /^(no|ningun[oa]|none)$/.test(q));
    const invalid = () => chatReply(say('Revisá el dato ingresado. ', 'Please check this value. ') + promptFor(f));
    if ((skip && !optional) || /^(confirmar|confirm)$/.test(q)) return invalid();
    if (step === 'field') {
      const allowed = f.type === 'update_rep' ? ['phone', 'shift', 'active', 'email', 'name'] :
        ['status', 'priority', 'deal_value', 'assigned_to', 'phone', 'email', 'company'];
      f.field = allowed.find(key => key === q || fieldNames[key].map(fold).includes(q));
      if (!f.field) return invalid();
    } else if (!skip && (field === 'rep' || field === 'lead' || field === 'assigned_to')) {
      const match = await findContact(field === 'lead' ? 'lead' : 'rep', raw);
      if (!match) return;
      if (field === 'assigned_to') {
        if (!match.active) return chatReply(say(`${match.name} está INACTIVO (vacaciones / licencia / pausado). Elegí un vendedor activo o activalo primero en "Editar vendedor".`, `${match.name} is INACTIVE (vacation / sick leave / paused). Choose an active rep or reactivate them first with "Edit rep".`));
        f.data.assigned_to = match.name;
        f.ownerId = match.id;
      } else {
        f[field] = match;
        if (f.type === 'create_task') f.data.lead_id = match.id;
      }
    } else if (!skip) {
      let val = raw;
      const lengths = { name: f.type.endsWith('_rep') ? 120 : 140, company: 160, interest: 160, email: 254, phone: 40, title: 240 };
      if (raw.length > lengths[field]) return invalid();
      if (field === 'name' && (!/\p{L}/u.test(raw) || /[@<>?¿]|^(si|no|ninguno|ok|yes|nombre)$/.test(q))) return invalid();
      if (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return invalid();
      if (field === 'phone' && (!/^\+?[\d\s().-]+$/.test(raw) || !/^\d{7,15}$/.test(raw.replace(/\D/g, '')))) return invalid();
      if (field === 'deal_value') {
        const amount = q.replace(/^(?:usd|\$)\s*/, '');
        if (!/^\d+([.,]\d{1,2})?$/.test(amount)) return chatReply(t('cf_value_invalid'));
        val = Number(amount.replace(',', '.'));
        if (val > 10_000_000) return chatReply(t('cf_value_invalid'));
      } else if (field === 'due_date') {
        val = parseDueDate(q);
        if (!val) return chatReply(t('cf_date_invalid'));
      } else if (optionSets[field]) {
        const code = Object.keys(optionSets[field]).find(k => k === q || optionSets[field][k].includes(q));
        if (!code) return chatReply(t('cf_' + (field === 'shift' ? 'rep_shift' : field) + '_invalid'));
        val = field === 'active' ? code === 'true' : code;
      }
      f.data[field] = val;
    }
    f.step++;
    f.review = !stepOf(f);
    chatReply(promptFor(f));
  }

  async function saveChatChange(f) {
    // The change comes from a known form, never a URL, method or SQL from a chat response.
    const routes = {
      create_rep: ['team', 'rep'], update_rep: ['team/' + f.rep?.id, 'rep'],
      create_lead: ['leads', 'lead'], update_lead: ['leads/' + f.lead?.id, 'lead'],
      create_task: ['tasks', 'task'], add_note: ['leads/' + f.lead?.id + '/notes', 'note'],
    };
    const [path, key] = routes[f.type];
    const edit = f.type.startsWith('update_');
    state.chatFlow = null;
    let result;
    try {
      result = await api('/api/crm/' + path, {
        method: edit ? 'PATCH' : 'POST',
        body: JSON.stringify({ ...f.data, owner_id: f.ownerId }),
      });
    } catch {
      return chatReply(say('No pude verificar el guardado. Revisá la ficha antes de repetirlo.', 'Save unverified. Check the record before retrying.'), flowTabs[f.type]);
    }
    if (!state.authenticated) return;
    const { res, data } = result;
    const saved = data?.[key];
    if (!res.ok || !data?.ok) return chatReply(t('cf_error', { error: data?.error || t('save_failed') }));
    if (!saved?.id || (edit && saved.id !== f[key]?.id) || (f.lead && !edit && saved.lead_id !== f.lead.id) ||
        Object.entries(f.data).some(([k, v]) => String(saved[k] ?? '') !== String(v))) {
      return chatReply(say('La respuesta no coincide con el cambio. Revisá la ficha.', 'The response did not match the change. Check the record.'), flowTabs[f.type]);
    }
    const field = Object.keys(f.data)[0];
    const msg = edit ? t('cf_' + key + '_updated', { name: saved.name, field: fieldLabel(field), val: formatField(field, saved[field]) }) :
      key === 'rep' ? t('cf_rep_created', { name: saved.name, shift: t('shift_' + saved.shift), phone: saved.phone || '—' }) :
      key === 'lead' ? t('cf_lead_created', { name: saved.name, score: saved.lead_score, rep: saved.assigned_to || '—' }) :
      key === 'task' ? t('cf_task_created', { title: saved.title }) + (f.lead ? ' · ' + f.lead.name : '') :
      t('cf_note_added', { name: f.lead.name });
    if (key === 'lead' || key === 'rep') state.chatContext = { id: saved.id, kind: key };
    chatReply(msg, flowTabs[f.type]);
    try { await refreshAll(); } catch { chatReply(t('refresh_failed')); }
  }

  let chatTurn = 0;
  async function askCopilot(question) {
    const clean = question.trim();
    if (!clean || state.chatBusy || !state.authenticated) return;
    const q = fold(clean).replace(/[.!]+$/, '');
    closeAgentPopover();
    const input = agentInput;
    const f = state.chatFlow;
    const intent = detectChatFlowIntent(q);
    const direct = /^(asigna[r]?|reasigna[r]?|assign|reassign|mover|move|mueve|pasa[r]?|cambia[r]?|marca[r]?|set|update|editar?|agrega[r]?|crea[r]?|add|create|nueva|nuevo|new) /.test(q);
    const session = state.csrfToken;
    chatTurn++;
    stopDictation();
    state.chatBusy = true;
    renderChatControls();
    input.value = '';
    fitComposer();
    appendCopilotMsg('user', clean);
    window.speechSynthesis?.cancel();
    try {
      if (/^(cancelar|salir|stop|cancel|abort)$/.test(q)) {
        state.chatFlow = null;
        state.chatContext = null;
        return chatReply(t('cf_cancelled'));
      }
      if (intent) {
        if (f?.type === intent) return chatReply(promptFor(f));
        if (f) chatReply(t('cf_cancelled'));
        state.chatContext = null;
        state.chatFlow = { type: intent, data: {}, step: 0 };
        return chatReply(promptFor(state.chatFlow), flowTabs[intent]);
      }
      const selecting = state.chatContext?.choices?.some(c => [c.id, c.name, c.email].some(s => s && fold(s) === q));
      if (f && !direct && !selecting && !isChatQuery(q)) {
        if (f.review && /^(confirmar|confirm)$/.test(q) && state.activeTab !== 'agent') return;
        state.chatContext = null;
        return await handleChatFlowInput(f, clean, q);
      }
      const context = state.chatContext;
      state.chatContext = null;
      const { res, data } = await api('/api/crm/copilot/chat', {
        method: 'POST', body: JSON.stringify({ question: clean, context, lang: window.SwiftI18n.getLang(), responseMode }),
      });
      if (session !== state.csrfToken) return;
      if (!res.ok || !data?.ok) return chatReply(t('copilot_err'));
      if (data.proposal) {
        if (f) chatReply(t('cf_cancelled'));
        const draft = { ...data.proposal, review: true };
        if (draft.type === 'create_task' && !draft.lead) {
          draft.review = false;
          draft.step = 1;
        }
        state.chatFlow = draft;
        return chatReply(promptFor(draft));
      }
      if (data.action?.type === 'filter_leads') {
        for (const key of ['status', 'priority', 'source', 'search']) $('#filter-' + key).value = data.action[key] || '';
        await loadLeads(1);
      }
      state.chatContext = data.context || null;
      // An interruption is never the next field or a confirmation.
      const reminder = f ? '\n\n' + (f.review ? promptFor(f) : say('Pendiente · ', 'Pending · ') + promptFor(f)) : '';
      appendCopilotMsg('assistant', data.reply + reminder, data.suggestedTab, responseMode === 'scholar' && data.mode !== 'guide');
      if ($('#copilot-autospeak').checked) speakText(data.reply, true);
    } catch {
      chatReply(t('copilot_err'));
    } finally {
      state.chatBusy = false;
      renderChatControls();
      if (session === state.csrfToken && state.activeTab === 'agent' && window.matchMedia('(pointer:fine)').matches) input.focus({ preventScroll: true });
    }
  }

  $('#copilot-form').addEventListener('submit', (e) => {
    e.preventDefault();
    askCopilot($('#copilot-input').value);
  });

  $$('#copilot-chips .c-chip').forEach((btn) => {
    btn.addEventListener('click', () => askCopilot(t('copilot_chip_' + btn.dataset.prompt)));
  });

  // Hybrid Voice Input
  const micBtn = $('#copilot-mic-btn');
  let recognition = null;
  let micPending = false;

  function showRecording(active) {
    micBtn.classList.toggle('recording', active);
    micBtn.setAttribute('aria-pressed', String(active));
    micBtn.dataset.i18nLabel = active ? 'btn_stop' : 'btn_mic';
    micBtn.title = t(micBtn.dataset.i18nLabel);
    micBtn.setAttribute('aria-label', micBtn.title);
    $('#agent-status').textContent = active ? t('btn_listening') : '';
  }
  function stopDictation() {
    if (state.mediaRecorder?.state === 'recording') state.mediaRecorder.stop();
    if (recognition) {
      recognition.abort();
      recognition = null;
    }
    showRecording(false);
  }
  micBtn.addEventListener('click', async () => {
    if (micPending) return;
    if (state.recording || recognition) {
      if (recognition) recognition.stop();
      else stopDictation();
      return;
    }
    window.speechSynthesis?.cancel();
    const turn = chatTurn;
    if (state.voiceMode !== 'hybrid_openai' || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      return startBrowserSpeechRecognition();
    }
    micPending = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (turn !== chatTurn) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const chunks = [];
      const recorder = new MediaRecorder(stream);
      state.mediaRecorder = recorder;
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop());
        state.recording = false;
        state.mediaRecorder = null;
        if (turn !== chatTurn) return;
        showRecording(false);
        micPending = true;
        $('#agent-status').textContent = t('agent_busy');
        try {
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          const res = await fetch('/api/crm/copilot/transcribe', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': blob.type, 'X-CSRF-Token': state.csrfToken },
            body: blob,
          });
          const data = await res.json();
          if (turn !== chatTurn) return;
          if (!data?.ok || !data.text) throw new Error('No transcript');
          submitTranscript(data.text);
        } catch {
          if (turn === chatTurn) chatReply(t('agent_voice_error'));
        } finally {
          micPending = false;
          if (turn === chatTurn) showRecording(false);
        }
      };
      recorder.start();
      state.recording = true;
      showRecording(true);
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      if (turn === chatTurn) startBrowserSpeechRecognition();
    } finally {
      micPending = false;
    }
  });

  function submitTranscript(text) {
    if (state.activeTab !== 'agent') return;
    if (state.chatFlow?.review && /^(confirmar|confirm)[.!]?$/i.test(text.trim())) {
      chatReply(say('Usá el botón Confirmar para guardar.', 'Use the Confirm button to save.'));
      return;
    }
    askCopilot(text);
  }

  function startBrowserSpeechRecognition() {
    const SpeechRec = Reflect.get(window, 'SpeechRecognition') || Reflect.get(window, 'webkitSpeechRecognition');
    if (!SpeechRec) {
      appendCopilotMsg('assistant', t('copilot_no_voice'));
      return;
    }
    const rec = new SpeechRec();
    rec.lang = window.SwiftI18n?.getLang() === 'es' ? 'es-MX' : 'en-US';
    rec.interimResults = false;
    recognition = rec;
    showRecording(true);
    const started = chatTurn;
    rec.onresult = (ev) => {
      if (started !== chatTurn || !state.authenticated) return;
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) submitTranscript(transcript);
    };
    rec.onerror = () => {
      if (recognition === rec && started === chatTurn) chatReply(t('agent_voice_error'));
    };
    rec.onend = () => {
      if (recognition !== rec) return;
      recognition = null;
      showRecording(false);
    };
    try { rec.start(); } catch {
      rec.onend();
      chatReply(t('agent_voice_error'));
    }
  }

  let teamRequest = 0;
  async function loadTeam() {
    const request = ++teamRequest;
    const { data } = await api('/api/crm/team');
    if (request !== teamRequest || !data?.ok) return;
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
      const message = el('output', { class: 'form-error', 'aria-live': 'polite' });
      const saveRep = async (patch) => {
        if (!window.confirm(say(`¿Confirmás actualizar los datos de ${rep.name}?`, `Confirm updating ${rep.name}?`))) {
          toggleCb.checked = rep.active;
          return;
        }
        saveBtn.disabled = toggleCb.disabled = true;
        message.textContent = '';
        try {
          const { res, data } = await api(`/api/crm/team/${rep.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
          if (!res.ok || !data?.ok || data.rep?.id !== rep.id) throw new Error(data?.error || t('save_failed'));
          saveBtn.textContent = t('btn_saved');
          await loadTeam();
        } catch (err) {
          toggleCb.checked = rep.active;
          message.textContent = err.message || t('save_failed');
        } finally {
          saveBtn.disabled = toggleCb.disabled = false;
        }
      };
      saveBtn.addEventListener('click', () => saveRep({ phone: phoneInput.value.trim(), shift: shiftSelect.value, active: toggleCb.checked }));
      toggleCb.addEventListener('change', () => saveRep({ active: toggleCb.checked }));
      actionsRow.append(toggleLabel, saveBtn, message);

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
    await Promise.all([loadLeads(), loadBoard(), loadAnalytics(), loadWebhooks(), loadTasks(), loadTeam(), loadSupport()]);
  }

  // ---------- Support Reports & Screenshot Uploads ----------
  let supportAttachments = [];

  function compressImageToDataUrl(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxW = 1400;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const out = canvas.toDataURL('image/jpeg', 0.82);
          resolve({ name: file.name.replace(/\.[^.]+$/, '') + '.jpg', type: 'image/jpeg', dataUrl: out });
        };
        img.onerror = () => resolve(null);
        img.src = String(reader.result || '');
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  function renderSupportPreviews() {
    const label = $('#support-files-label');
    if (label) {
      label.textContent = supportAttachments.length
        ? `${supportAttachments.length} image${supportAttachments.length === 1 ? '' : 's'} attached`
        : 'No files selected';
    }
    const box = $('#support-previews');
    if (!box) return;
    clear(box);
    supportAttachments.forEach((att, idx) => {
      const wrap = el('div', { class: 'sup-thumb' });
      const img = el('img', { src: att.dataUrl, alt: att.name });
      img.addEventListener('click', () => window.open(att.dataUrl, '_blank', 'noopener'));
      const rm = el('button', { type: 'button', 'aria-label': 'Remove' }, '×');
      rm.addEventListener('click', () => {
        supportAttachments.splice(idx, 1);
        renderSupportPreviews();
      });
      wrap.append(img, rm);
      box.appendChild(wrap);
    });
  }

  const supportFilesInput = $('#support-files');
  if (supportFilesInput) {
    supportFilesInput.addEventListener('change', async () => {
      const files = Array.from(supportFilesInput.files || []).filter((f) => f.type.startsWith('image/'));
      for (const f of files) {
        if (supportAttachments.length >= 3) break;
        const compressed = await compressImageToDataUrl(f);
        if (compressed) supportAttachments.push(compressed);
      }
      supportFilesInput.value = '';
      renderSupportPreviews();
    });
  }

  async function loadSupport() {
    const list = $('#support-list');
    if (!list) return;
    const { data } = await api('/api/crm/support');
    if (!data?.ok) return;
    const dest = $('#support-dest-label');
    if (dest) dest.textContent = t('support_sub', { email: data.supportEmail || 'ctapls2021@gmail.com' });
    clear(list);
    const tickets = data.tickets || [];
    if (!tickets.length) {
      list.appendChild(el('p', { class: 'muted' }, t('sup_empty')));
      return;
    }
    for (const tk of tickets) {
      const card = el('div', { class: `sup-ticket${tk.status === 'resolved' ? ' resolved' : ''}` });
      const head = el('div', { class: 'sup-ticket-head' });
      const left = el('div');
      left.append(
        el('strong', {}, tk.subject),
        el('div', { class: 'muted' }, `${tk.reporter_name || tk.reporter_username || 'User'} · ${fmtCaTime(tk.created_at)}`)
      );
      const meta = el('div', { class: 'sup-ticket-meta' });
      meta.append(
        el('span', { class: `badge${tk.priority === 'urgent' ? ' urgent' : ''}` }, t(`sup_pri_${tk.priority}`) || tk.priority),
        el('span', { class: 'badge' }, t(`sup_cat_${tk.category}`) || tk.category),
        el('span', { class: `badge${tk.email_sent ? ' resolved' : ''}` }, tk.email_sent ? t('sup_email_sent') : t('sup_email_pending'))
      );
      const toggleBtn = el('button', { type: 'button', class: 'btn ghost small' }, tk.status === 'resolved' ? t('sup_reopen') : t('sup_resolve'));
      toggleBtn.addEventListener('click', async () => {
        const nextStatus = tk.status === 'resolved' ? 'open' : 'resolved';
        if (!window.confirm(say(`¿Confirmás marcar el reporte "${tk.subject}" como ${nextStatus === 'resolved' ? 'resuelto' : 'abierto'}?`, `Mark report "${tk.subject}" as ${nextStatus}?`))) return;
        await api(`/api/crm/support/${tk.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
        await loadSupport();
      });
      meta.appendChild(toggleBtn);
      head.append(left, meta);
      card.append(head, el('div', { class: 'sup-ticket-body' }, tk.message));
      if (Array.isArray(tk.attachments) && tk.attachments.length) {
        const thumbs = el('div', { class: 'sup-previews' });
        for (const att of tk.attachments) {
          const wrap = el('div', { class: 'sup-thumb' });
          const img = el('img', { src: att.dataUrl, alt: att.name || 'Screenshot' });
          img.addEventListener('click', () => window.open(att.dataUrl, '_blank', 'noopener'));
          wrap.appendChild(img);
          thumbs.appendChild(wrap);
        }
        card.appendChild(thumbs);
      }
      list.appendChild(card);
    }
  }

  const supportForm = $('#support-form');
  if (supportForm) {
    supportForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!window.confirm(say('¿Confirmás enviar este reporte de soporte?', 'Confirm sending this support report?'))) return;
      const btn = $('#support-submit-btn');
      const status = $('#support-status');
      btn.disabled = true;
      status.textContent = t('sup_sending');
      try {
        const fd = new FormData(supportForm);
        const { res, data } = await api('/api/crm/support', {
          method: 'POST',
          body: JSON.stringify({
            subject: fd.get('subject'),
            category: fd.get('category'),
            priority: fd.get('priority'),
            message: fd.get('message'),
            attachments: supportAttachments,
          }),
        });
        if (!res.ok || !data?.ok) {
          status.textContent = data?.error || t('save_failed');
          return;
        }
        supportForm.reset();
        supportAttachments = [];
        renderSupportPreviews();
        status.textContent = data.emailSent
          ? t('sup_sent_email', { email: data.supportEmail })
          : t('sup_saved_only', { email: data.supportEmail });
        await loadSupport();
      } catch {
        status.textContent = t('save_failed');
      } finally {
        btn.disabled = false;
      }
    });
  }

  function initSwiftyLife() {
    const avatar = $('#crm-swifty-avatar');
    if (!avatar || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const bodyEl = avatar.querySelector('.sm-body');
    const faceEl = avatar.querySelector('.sm-face');
    const pupils = Array.from(avatar.querySelectorAll('.sm-pupil'));
    const shadowEl = avatar.querySelector('.sm-shadow');
    const inputEl = $('#copilot-input');
    if (!bodyEl || !faceEl) return;

    let tx = 0, ty = 0;
    let cx = 0, cy = 0;
    let rafId = 0;
    let typingFocus = false;

    const tick = () => {
      cx += (tx - cx) * 0.14;
      cy += (ty - cy) * 0.14;
      const bodyX = cx * 3.5;
      const bodyY = cy * 2.5;
      const tilt = cx * 7;
      bodyEl.style.transform = `translate(${bodyX.toFixed(2)}px, ${bodyY.toFixed(2)}px) rotate(${tilt.toFixed(2)}deg)`;
      faceEl.style.transform = `translate(${(cx * 3.2).toFixed(2)}px, ${(cy * 2.2).toFixed(2)}px)`;
      for (const p of pupils) {
        p.style.transform = `translate(${(cx * 2.4).toFixed(2)}px, ${(cy * 1.9).toFixed(2)}px)`;
      }
      if (shadowEl) {
        shadowEl.style.transform = `translateX(${(-cx * 3).toFixed(2)}px)`;
      }
      if (Math.abs(tx - cx) > 0.005 || Math.abs(ty - cy) > 0.005) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
      }
    };

    const schedule = () => {
      if (!rafId) rafId = requestAnimationFrame(tick);
    };

    document.addEventListener('pointermove', (ev) => {
      if (typingFocus || state.activeTab !== 'agent') return;
      const r = avatar.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const mx = r.left + r.width / 2;
      const my = r.top + r.height / 2;
      const dx = ev.clientX - mx;
      const dy = ev.clientY - my;
      const dist = Math.hypot(dx, dy) || 1;
      const strength = Math.min(1, dist / 220);
      tx = (dx / dist) * strength;
      ty = (dy / dist) * strength;
      schedule();
    }, { passive: true });

    document.addEventListener('pointerleave', () => {
      if (typingFocus) return;
      tx = 0;
      ty = 0;
      schedule();
    });

    if (inputEl) {
      inputEl.addEventListener('focus', () => {
        typingFocus = true;
        avatar.classList.add('is-listening');
        tx = 0;
        ty = 0.85;
        schedule();
      });
      inputEl.addEventListener('input', () => {
        const len = inputEl.value.length;
        tx = Math.max(-0.55, Math.min(0.55, (len % 30 - 15) / 28));
        ty = 0.85;
        schedule();
      });
      inputEl.addEventListener('blur', () => {
        typingFocus = false;
        avatar.classList.remove('is-listening');
        tx = 0;
        ty = 0;
        schedule();
      });
    }

    avatar.addEventListener('click', () => {
      avatar.classList.remove('is-hop');
      void avatar.offsetWidth;
      avatar.classList.add('is-hop');
      setTimeout(() => avatar.classList.remove('is-hop'), 600);
    });
  }

  initSwiftyLife();
  checkAuth();
})();
