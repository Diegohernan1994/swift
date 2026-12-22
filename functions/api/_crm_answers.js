// The text endpoint is read-only. All facts below come from the current
// tenant's records. A command can propose a change but cannot execute it.
import {
  countLeads, enrichLead, exportLeadBatches, getCrmAnalytics, getLead, getWebAnalytics,
  listSalesReps, listTasks, listWebhookEvents,
} from './_crm_db.js';
import { identityRank, normalize, validDate } from './_crm_identity.js';

const answer = (reply, suggestedTab = '', extra = {}) => ({ reply, suggestedTab, mode: 'local', ...extra });
const money = value => 'USD ' + Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 });
const stages = {
  new: ['nuevo', 'nueva', 'nuevos', 'nuevas'], contacted: ['contactado', 'contactada', 'contactados', 'contactadas'],
  qualified: ['calificado', 'calificada', 'calificados', 'calificadas'], proposal: ['propuesta', 'propuestas'],
  won: ['ganado', 'ganada', 'ganados', 'ganadas'], lost: ['perdido', 'perdida', 'perdidos', 'perdidas'],
};
const priorities = { hot: ['caliente', 'calientes'], warm: ['tibio', 'tibios'], cold: ['frío', 'frio', 'frios'] };
const sources = { ai_chat: ['chat ia', 'ai chat', 'chat', 'swifty'], contact_form: ['formulario', 'contact form'],
  manual: ['manual', 'manuales'], webhook: ['webhook', 'webhooks'], ai_audit: ['auditoria ia', 'ai audit'] };
const label = (dict, key, es) => es && dict[key] ? dict[key][0] : key;
const shift = rep => [rep.shift_start, rep.shift_end].map(n => String(n).padStart(2, '0') + ':00').join('–') + ' PT';
const shortList = (lines, es) => lines.slice(0, 8).join('\n') + (lines.length > 8 ? '\n' + (es ? 'Mostrando 8 de ' : 'Showing 8 of ') + lines.length : '');
const pt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
function day(offset = 0) {
  const d = new Date(pt.format(Date.now()) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
function readDate(value) {
  if (['hoy', 'today'].includes(value)) return day();
  if (['ayer', 'yesterday'].includes(value)) return day(-1);
  if (['manana', 'tomorrow'].includes(value)) return day(1);
  return validDate(value) ? value : '';
}

// Exact ID, full email or full number wins over a display name. Keep ties
// across pages so a filtered Kanban board cannot determine who gets edited.
export async function resolveContact(db, tid, kind, query) {
  let best = 0;
  const found = [];
  const batches = kind === 'rep' ? [await listSalesReps(db, tid)] : exportLeadBatches(db, tid, {}, 'identity');
  for await (const rows of batches) {
    for (const row of rows) {
      const rank = identityRank(row, query);
      if (!rank || rank < best) continue;
      if (rank > best) { best = rank; found.length = 0; }
      if (found.length < 6) found.push(row);
    }
  }
  const ambiguous = found.length > 1 ? found.slice(0, 5).map(r => [r.name, r.company, r.email, r.id].filter(Boolean).join(' · ')) : [];
  const choices = ambiguous.length ? found.slice(0, 5).map(({ id, name, email }) => ({ id, name, email })) : [];
  return { match: found.length === 1 ? found[0] : null, ambiguous, choices };
}

function noMatch(result, kind, es, original = '') {
  const tab = kind === 'rep' ? 'team' : 'leads';
  if (result.ambiguous.length) {
    return answer((es ? 'Hay varias coincidencias. Indicá el correo o el ID exacto.' : 'Several matches. Specify the exact email or ID.') +
      '\n' + result.ambiguous.join('\n'), tab, original ? { context: { clarify: original, choices: result.choices } } : {});
  }
  return answer(kind === 'rep'
    ? (es ? 'No encontré ese vendedor. Revisá el nombre o el correo.' : 'Sales rep not found. Check the name or email.')
    : (es ? 'No encontré ese contacto. Revisá el nombre, la empresa, el teléfono o el correo.' : 'Contact not found. Check the name, company, phone or email.'), tab);
}

function clarify(es) {
  return answer(es ? 'No puedo verificar esa consulta con los datos del CRM. Probá con «Buscar Ana Ruiz», «Leads ganados», «Tareas pendientes» o «¿Quién está de turno?».' :
    'I can’t verify that from the CRM. Try “Find Ana Ruiz”, “Won leads”, “Open tasks” or “Who is on shift?”.');
}

const fields = [
  ['email', /\b(correo(?: electronico)?|e-?mail|mail)\b/],
  ['phone', /\b(numero(?: de telefono)?|telefono|celular|whatsapp|phone(?: number)?|mobile)\b/],
  ['assigned_to', /\b(asignado|responsable|vendedor|owner|assigned rep|sales rep)\b/],
  ['company', /\b(empresa|compania|company)\b/], ['status', /\b(estado|etapa|status|stage)\b/],
  ['priority', /\b(prioridad|priority)\b/], ['deal_value', /\b(valor|monto|deal value|value)\b/],
  ['source', /\b(origen|fuente|source)\b/], ['interest', /\b(interes|interest)\b/],
  ['city', /\b(ciudad|city)\b/], ['website', /\b(sitio web|website)\b/],
  ['lead_score', /\b(puntaje|score)\b/], ['message', /\b(mensaje|message)\b/],
  ['notes', /\b(notas?|notes?)\b/], ['call_clicks', /\b(llamadas?|calls?|clics?|clicks?)\b/],
  ['shift', /\b(turno|horario|shift|schedule)\b/],
];
function contactRequest(q) {
  const lookup = q.match(/^(?:buscar|busca|buscame|encontra|find|look up|search(?: for)?|ficha de|datos de|contacto de|mostrame la ficha de)\s+(?:a\s+)?(.+)$/);
  if (lookup) return { target: lookup[1], keys: [] };
  const owner = q.match(/^(?:a quien (?:esta |se le )?asignad[ao]|quien (?:atiende|lleva|maneja|tiene asignad[ao]|es (?:el )?(?:vendedor|responsable) de)|que vendedor (?:atiende|lleva|tiene(?: asignad[oa])?)|who (?:owns|is assigned to)) (?:a |al lead |el lead )?(.+)$/);
  if (owner) return { target: owner[1], keys: ['assigned_to'] };
  const text = q.replace(/^(?:y |and )?/, '').replace(/^(?:cual es |cuales son |que |dame |decime |dime |pasame |mostrame |me das |what is |what's |show me |give me )/, '')
    .replace(/^(.+?)'s (phone|email|status|company|priority)$/, '$2 of $1');
  const parts = text.match(/^(.+?) (?:de|del|tiene|for|of) (.+)$/);
  let head = parts?.[1] || text;
  const keys = [];
  for (const [field, re] of fields) {
    if (re.test(head)) { keys.push(field); head = head.replace(re, ' '); }
  }
  if (!keys.length || head.replace(/\b(el|la|los|las|y|su|sus|the|and|their|his|her)\b/g, '').trim()) return null;
  return { target: parts?.[2], keys };
}

async function contactAnswer(db, tid, request, context, es) {
  const { keys, target } = request;
  let kind = !target ? context?.kind : /^(vendedor|asesor|sales rep|rep) /.test(target) || keys.includes('shift') ? 'rep' : 'lead';
  const name = target?.replace(/^(?:vendedor|asesor|sales rep|rep) /, '') || context?.id;
  if (!name || !['rep', 'lead'].includes(kind)) return answer(es ? '¿De quién? Indicá el nombre o correo.' : 'Whose details? Please specify a name or email.');
  let result = await resolveContact(db, tid, kind, name);
  if (target && kind === 'lead' && !result.match && !result.ambiguous.length && /^(lead|contacto|cliente) /.test(name)) {
    result = await resolveContact(db, tid, kind, name.replace(/^\S+ /, ''));
  }
  if (target && kind === 'lead' && !result.match && !result.ambiguous.length && keys.every(k => ['phone', 'email', 'call_clicks'].includes(k))) {
    const alternative = await resolveContact(db, tid, 'rep', name);
    if (alternative.match || alternative.ambiguous.length) {
      result = alternative;
      kind = 'rep';
    }
  }
  if (!result.match) return noMatch(result, kind, es, request.original);
  if (!target && result.match.id !== context?.id) return clarify(es);
  const person = kind === 'rep' ? result.match : await getLead(db, tid, result.match.id);
  if (!person) return noMatch({ ambiguous: [] }, kind, es);
  const show = keys.length ? keys : kind === 'rep' ? ['email', 'phone', 'shift'] :
    ['company', 'phone', 'email', 'status', 'priority', 'deal_value', 'assigned_to'];
  const captions = es ? { email: 'Correo', phone: 'Teléfono', assigned_to: 'Vendedor', company: 'Empresa', status: 'Estado', priority: 'Prioridad',
    deal_value: 'Valor', source: 'Origen', interest: 'Interés', city: 'Ciudad', website: 'Web', lead_score: 'Puntaje',
    message: 'Mensaje original', notes: 'Notas recientes', call_clicks: 'Clics en llamar', shift: 'Turno' } : {};
  const lines = [kind === 'rep' ? (es ? 'Vendedor · ' : 'Sales rep · ') + person.name : person.name];
  for (const key of show) {
    let value = person[key];
    if (key === 'status') value = label(stages, value, es);
    if (key === 'priority') value = label(priorities, value, es);
    if (key === 'deal_value' && value != null) value = money(value);
    if (key === 'shift' && kind === 'rep') value = shift(person) + (!person.active ? (es ? ' (inactivo)' : ' (inactive)') : '');
    if (key === 'notes') value = person.notes?.slice(0, 3).map(n => n.body).join('\n');
    if (key === 'call_clicks') value += es ? ' (no confirma llamadas realizadas)' : ' (does not confirm completed calls)';
    if (value == null || value === '') value = es ? 'sin registrar' : 'not recorded';
    lines.push((captions[key] || key.replaceAll('_', ' ')) + ' · ' + value);
  }
  return answer(lines.join('\n'), kind === 'rep' ? 'team' : 'leads', { mode: 'lookup', context: { id: person.id, kind } });
}

function command(q, raw) {
  if (/[?¿]/.test(raw)) return null;
  const move = q.match(/^(?:mover|move|mueve|pasa|pasar|cambia|cambiar|marca|marcar|set|update)\s+(?:a |al |el |la )?(?:lead |contacto )?(.+?) (?:a|to|como|as) (\w+)$/);
  if (move) {
    const status = Object.keys(stages).find(key => key === move[2] || stages[key].includes(move[2]));
    if (status) return { type: 'update_lead', target: move[1], field: 'status', value: status };
  }
  const assign = q.match(/^(?:asigna|asignar|reasigna|reasignar|assign|reassign) (?:a |al |el )?(?:lead |contacto )?(.+?) (?:a|al|to) (?:vendedor |rep )?(.+)$/);
  if (assign) return { type: 'update_lead', target: assign[1], field: 'assigned_to', value: assign[2] };
  const task = raw.match(/^(?:crea[r]?|agrega[r]?|nueva|create|add|new)\s+(?:una |a )?(?:tarea|recordatorio|task|reminder)[:\s]+(.+)$/i);
  if (!task) return null;
  const due = task[1].match(/\s+(?:(?:para|due|el|on) )?(hoy|ma[ñn]ana|today|tomorrow|\d{4}-\d{2}-\d{2})[.]?$/i);
  const title = (due ? task[1].slice(0, due.index) : task[1]).trim();
  const target = title.match(/\b(?:para|a|for|to|call|email|contact|llamar|contactar)\s+(?:a )?(.+)$/i)?.[1];
  return { type: 'create_task', target, title, due: due && normalize(due[1]) };
}

async function propose(db, tid, cmd, es) {
  const result = cmd.target ? await resolveContact(db, tid, 'lead', cmd.target) : null;
  if (result && !result.match) {
    const problem = noMatch(result, 'lead', es);
    if (result.ambiguous.length) problem.context = { resolveCommand: cmd, choices: result.choices };
    return problem;
  }
  const lead = result?.match;
  if (!lead && cmd.type !== 'create_task') return clarify(es);
  if (cmd.type === 'create_task') {
    const due_date = readDate(cmd.due);
    if ((cmd.due && !due_date) || typeof cmd.title !== 'string' || !cmd.title || cmd.title.length > 240) return clarify(es);
    return answer(es ? 'Revisá la tarea.' : 'Review the task.', 'tasks',
      { proposal: { type: cmd.type, lead, data: { title: cmd.title, due_date, lead_id: lead?.id || '' } } });
  }
  if (cmd.field === 'status' && !Object.hasOwn(stages, cmd.value)) return clarify(es);
  let value = cmd.value;
  let rep;
  if (cmd.field === 'assigned_to') {
    const resolved = await resolveContact(db, tid, 'rep', cmd.value);
    rep = resolved.match;
    if (!rep) return noMatch(resolved, 'rep', es);
    if (!rep.active) return answer(es ? 'El vendedor está inactivo.' : 'That rep is inactive.', 'team');
    value = rep.name;
  }
  return answer(es ? 'Revisá el cambio.' : 'Review the change.', 'leads',
    { proposal: { type: cmd.type, lead, data: { [cmd.field]: value }, ownerId: rep?.id } });
}

async function teamAnswer(db, tid, q, es) {
  const onDuty = /\b(turnos?|guardia|shift|on duty|trabajando|disponibles?)\b/.test(q);
  const outside = /\b(fuera|no|off|not)\b/.test(q);
  if (outside && !/\b(no (?:esta|estan) de turno|fuera de turno|off shift|not on shift)\b/.test(q)) return clarify(es);
  const morning = /\b(por la manana|de (?:la )?manana|matutino|morning)\b/.test(q);
  const afternoon = /\b(tarde|vespertino|afternoon)\b/.test(q);
  if ((morning && afternoon) || /\b(ayer|ayeres|tomorrow|yesterday|proximo|lunes|martes|miercoles|jueves|viernes|sabado|domingo|\d+)\b/.test(q) ||
    (!morning && /\bmanana\b/.test(q))) return clarify(es);
  const reps = await listSalesReps(db, tid);
  const specific = q.match(/^(?:cuantas? |how many )?(?:llamadas?|calls?|clicks?|clics?) (?:hizo|tiene|de|did|for) (.+?)(?: make)?$/) ||
    q.match(/^(?:esta|is) (.+?) (?:de turno|on shift)(?: ahora| now)?$/);
  if (specific) {
    const selected = await resolveContact(db, tid, 'rep', specific[1]);
    if (selected.match) {
      const r = selected.match;
      if (/\b(llamadas?|calls?|clicks?|clics?)\b/.test(q)) {
        return answer(r.name + ' · ' + r.call_clicks + (es ? ' clics en llamar. No puedo confirmar llamadas realizadas.' : ' call clicks. Completed calls are not verified.'), 'team');
      }
      return answer(r.name + ' · ' + (r.on_shift_now ? (es ? 'de turno' : 'on shift') : (es ? 'fuera de turno' : 'off shift')) + ' · ' + shift(r), 'team');
    }
  }
  const unknown = q.replace(/\b(quien|quienes|que|cuantos|cuantas|cuales|todos|hay|tengo|tenemos|mis|lista|mostrame|muestrame|ver|dame|decime|dime|esta|estan|son|los|las|el|la|de|en|por|del|ahora|mismo|hoy|equipo|asesores|vendedor(?:es)?|activos?|inactivos?|disponibles?|turnos?|horarios?|guardia|trabajando|manana|tarde|matutino|vespertino|fuera|no|llamadas?|clicks?|clics?|para|california|pt|how|many|show|my|list|me|all|who|is|are|the|currently|active|inactive|sales|team|reps?|on|off|shift|shifts|schedules|right|now|today|duty|morning|afternoon|calls?|by|not)\b/g, '').trim();
  if (unknown) return clarify(es);
  if (/\b(llamadas?|calls?|clicks?|clics?)\b/.test(q)) {
    return answer((es ? 'Clics en llamar por vendedor. No confirman llamadas realizadas.' : 'Call clicks by rep. Completed calls are not verified.') +
      '\n' + reps.map(r => r.name + ' · ' + r.call_clicks).join('\n'), 'team');
  }
  if (onDuty && !morning && !afternoon && !/\b(turnos|shifts|horarios|schedules)\b/.test(q)) {
    const available = reps.filter(r => outside ? r.active && !r.on_shift_now : r.on_shift_now);
    if (outside) return answer((es ? 'Vendedores activos fuera de turno' : 'Active reps off shift') + ' (' + available.length + ')\n' +
      available.map(r => r.name + ' · ' + shift(r)).join('\n'), 'team');
    if (!available.length) return answer(es ? 'Ahora no hay vendedores activos de turno en California (PT).' : 'No active reps are on shift in California (PT) right now.', 'team');
    return answer((es ? 'De turno ahora en California' : 'On shift now in California') + ' (' + available.length + ')\n' +
      available.map(r => r.name + ' · ' + shift(r)).join('\n'), 'team');
  }
  const group = reps.filter(r => (morning ? r.shift === 'morning' : afternoon ? r.shift === 'afternoon' : true) &&
    (/\b(inactivos?|inactive)\b/.test(q) ? !r.active : /\b(activos?|active)\b/.test(q) || morning || afternoon ? r.active : true));
  return answer((es ? 'Vendedores' : 'Sales reps') + ' (' + group.length + ')\n' + shortList(group.map(r =>
    r.name + ' · ' + shift(r) + (r.active ? '' : es ? ' (inactivo)' : ' (inactive)') + ' · ' + r.assigned_leads + ' leads'), es), 'team');
}

async function taskAnswer(db, tid, q, es, deep) {
  let text = q.replace(/\b(tareas?|tasks?|recordatorios?|reminders?)\b/, '');
  const done = /\b(hechas?|completadas?|cerradas?|done|completed|closed)\b/.test(text);
  const overdue = /\b(vencidas?|atrasadas?|overdue)\b/.test(text);
  const open = overdue || /\b(pendientes?|abiertas?|open|pending|por hacer)\b/.test(text);
  const due = text.match(/\b(hoy|manana|ayer|today|yesterday|tomorrow|\d{4}-\d{2}-\d{2})\b/);
  const date = due ? readDate(due[1]) : '';
  if (done && open || due && !date) return clarify(es);
  const all = /\b(todas|all)\b/.test(text);
  text = text.replace(due?.[0] || '', '').replace(/\b(hechas?|completadas?|cerradas?|done|completed|closed|vencidas?|atrasadas?|overdue|pendientes?|abiertas?|open|pending|por hacer|para hoy|para manana|que|cuantas|cuales|hay|tengo|tenemos|estan|son|dame|lista|mostrame|muestra|mostrar|ver|mis|las|todas|me|quedan|vencen|vence|how|many|which|what|do|i|we|have|my|show|list|all|are|there|due)\b/g, ' ').trim();
  const name = text.replace(/^(?:de|del|para|for|of|on)(?:\s+|$)/, '').trim();
  const result = name ? await resolveContact(db, tid, 'lead', name) : null;
  if (result && !result.match) return noMatch(result, 'lead', es);
  const tasks = (await listTasks(db, tid)).filter(t => (!result || t.lead_id === result.match.id) &&
    (all && !done && !open || t.status === (done ? 'done' : 'open')) &&
    (!date || t.due_date === date) && (!overdue || (t.due_date && t.due_date < day())));
  const title = done ? (es ? 'Tareas completadas' : 'Completed tasks') : overdue ? (es ? 'Tareas vencidas' : 'Overdue tasks') :
    all && !open ? (es ? 'Tareas' : 'Tasks') : (es ? 'Tareas pendientes' : 'Open tasks');
  const lines = tasks.map(t => [t.title, t.lead_name, t.due_date, t.status === 'done' ? '✓' : ''].filter(Boolean).join(' · '));
  const details = [title, result?.match?.name, date, String(tasks.length)].filter(Boolean).join(' · ');
  if (!deep || !tasks.length) return answer(details + '\n' + shortList(lines, es), 'tasks');
  const today = day();
  const late = tasks.filter(t => t.status === 'open' && t.due_date && t.due_date < today).length;
  const noDate = tasks.filter(t => !t.due_date).length;
  return answer([details, (es ? 'Pendientes vencidas' : 'Open and overdue') + ' · ' + late,
    (es ? 'Sin fecha' : 'No due date') + ' · ' + noDate, shortList(lines, es)].join('\n'), 'tasks');
}

async function webAnswer(db, tid, q, es, deep) {
  const days = Number(q.match(/\b(\d+) (?:dias?|days?)\b/)?.[1] ?? 30);
  if (!(days >= 1 && days <= 365) || /\b(hoy|ayer|mes|semana|ano|today|yesterday|month|week|year|desde|entre)\b/.test(q)) return clarify(es);
  const remainder = q.replace(/\b\d+ (?:dias?|days?)\b/g, '').replace(/\b(cuantas?|cuantos?|cuales|que|de|a|el|en|la|los|las|del|al|hay|tengo|tuvimos|recibimos|tenemos|hubo|ultimos|durante|sitio|web|analiticas|trafico|visitas?|visitantes?|unicos|paginas?|vistas|sesiones|tiempo|permanencia|media|promedio|desplazamiento|por|origen|origenes|fuentes?|dispositivos?|donde|vienen|mas|visitadas|mostrame|ver|dame|y|the|site|website|analytics|traffic|pageviews?|views?|pages?|visitors?|visits?|sessions?|unique|devices?|sources?|from|average|time|dwell|ctas?|scroll|in|of|for|by|and|last|how|many|are|there|did|we|have|get|show|me|top|most|visited)\b/g, '').replace(/[&,+]/g, '').trim();
  if (remainder) return clarify(es);
  const w = await getWebAnalytics(db, tid, days);
  const lines = [(es ? 'Últimos ' + days + ' días' : 'Last ' + days + ' days')];
  if (/\b(paginas?|pages?|paths?)\b/.test(q)) lines.push(...w.top_pages.map(p => p.path + ' · ' + p.visits));
  else if (/\b(origen|origenes|fuentes?|sources?|from|donde)\b/.test(q)) lines.push(...w.by_origin.map(p => p.origin + ' · ' + p.visits));
  else if (/\b(dispositivos?|devices?)\b/.test(q)) lines.push(...w.by_device.map(p => p.device + ' · ' + p.count));
  else if (/\b(cta|ctas)\b/.test(q)) lines.push(...w.cta_events.map(p => p.event + ' · ' + p.label + ' · ' + p.count));
  else lines.push(w.pageviews + (es ? ' páginas vistas' : ' pageviews'), w.unique_visitors + (es ? ' visitantes únicos' : ' unique visitors'),
    w.sessions + (es ? ' sesiones' : ' sessions'), (es ? 'Permanencia media' : 'Average dwell time') + ' · ' + w.avg_dwell_seconds + ' s',
    (es ? 'Desplazamiento medio' : 'Average scroll') + ' · ' + w.avg_scroll_depth + '%');
  if (lines.length === 1) lines.push(es ? 'Sin registros.' : 'No records.');
  if (deep && w.pageviews && !/\b(dispositivos?|devices?)\b/.test(q)) {
    lines.push(es ? 'Vistas por dispositivo' : 'Views by device',
      ...w.by_device.map(d => (d.device || '—') + ' · ' + d.count));
  }
  return answer(lines.join('\n'), 'web-analytics');
}

function stageBreakdown(statuses, es) {
  const counts = new Map();
  for (const status of statuses) counts.set(status, (counts.get(status) || 0) + 1);
  return [es ? 'Por etapa' : 'By stage', ...Object.keys(stages).filter(s => counts.has(s))
    .map(s => label(stages, s, es) + ' · ' + counts.get(s))].join('\n');
}

async function leadAnswer(db, tid, q, es, deep) {
  const criteria = {};
  const summary = [es ? 'Contactos' : 'Leads'];
  let rest = q;
  for (const [key, dict] of [['status', stages], ['priority', priorities], ['source', sources]]) {
    for (const [code, words] of Object.entries(dict)) {
      const re = new RegExp('\\b(?:' + [code, ...words].join('|') + ')\\b');
      if (!re.test(rest)) continue;
      if (criteria[key]) return clarify(es);
      criteria[key] = code;
      rest = rest.replace(re, '');
      summary.push(label(dict, code, es));
    }
  }
  const dayText = rest.match(/\b(hoy|ayer|today|yesterday|\d{4}-\d{2}-\d{2})\b/);
  const period = rest.match(/\b(?:ultimos |last )?(\d+) (?:dias?|days?)\b/);
  const date = dayText && readDate(dayText[1]);
  if ((dayText && !date) || (date && period) || (period && !(+period[1] > 0 && +period[1] <= 365))) return clarify(es);
  if (date || period) {
    rest = rest.replace((dayText || period)[0], ' ');
    summary.push((es ? 'Alta ' : 'Created ') + (date ? date + ' PT' : period[1] + (es ? ' días' : ' days')));
  }
  const overdue = /\b(atrasados?|vencidos?|demorados?|overdue)\b/.test(rest);
  const unassigned = /\b(sin asignar|sin vendedor|no asignados|unassigned)\b/.test(rest);
  const ranking = /\b(puntaje|score|hottest|mas calientes|priorizar)\b/.test(q);
  if (/\bhottest\b/.test(q)) {
    if (criteria.priority && criteria.priority !== 'hot') return clarify(es);
    criteria.priority = 'hot';
    summary.push('hot');
  }
  const average = /\b(medio|promedio|average)\b/.test(q);
  const totalValue = /\b(valor|monto|suman|value|worth)\b/.test(rest);
  const byOwner = /\b(por vendedor|by rep|by sales rep)\b/.test(rest);
  if (overdue) summary.push(es ? 'atrasados' : 'overdue');
  if (unassigned) summary.push(es ? 'sin asignar' : 'unassigned');
  rest = rest.replace(/\b(sin asignar|sin vendedor|no asignados|unassigned|atrasados?|vencidos?|demorados?|overdue|por vendedor|by rep|by sales rep|mayor|mejor|puntaje|score|hottest|highest|priorizar|promedio|medio|average|valor|monto|suman|value|worth)\b/g, ' ')
    .replace(/\b(leads?|contactos?|contacts?|clientes?|clients?|prospectos?|cuantos?|cuantas?|que|mis|quienes|son|cuales|hay|estan|tengo|tenemos|tiene|tienen|ha|recibido|llegaron|entraron|recibimos|registrados|creados|asignados?|al|a|por|del|de|el|la|en|los|las|todos|vendedor|fuente|estado|prioridad|con|ahora|cantidad|total|mas|debo|filtra|filtrar|mostrame|muestrame|mostrar|muestra|ver|lista|listar|dame|decime|dime|how|many|much|my|our|do|does|have|has|are|there|which|what|who|is|i|we|to|of|the|assigned|by|sales|rep|for|in|show|all|list|filter|me|count|right now|from|with)\b/g, ' ');
  const owner = normalize(rest);
  let rep;
  if (owner) {
    if (byOwner || unassigned || !/\b(tiene|tienen|de|del|asignados?|assigned|rep|has|does|for|of)\b/.test(q)) return clarify(es);
    const resolved = await resolveContact(db, tid, 'rep', owner);
    if (!resolved.match) return noMatch(resolved, 'rep', es);
    rep = resolved.match;
    summary.push(rep.name);
  }
  const filter = /^(filtra|filtrar|filter)\b/.test(q);
  const simple = !rep && !unassigned && !date && !period && !overdue && !byOwner && !ranking && !totalValue;
  if (filter && !simple) return clarify(es);
  const list = !/\b(cuantos?|cuantas?|cantidad|how many|count|total)\b/.test(q);
  const action = filter ? { type: 'filter_leads', ...criteria } : null;
  if (simple && !list && !deep) return answer([...summary, String(await countLeads(db, tid, criteria))].join(' · '), 'leads', { action });
  const rows = [];
  const since = period && Date.now() - Number(period[1]) * 86400000;
  for await (const batch of exportLeadBatches(db, tid, criteria, ranking || overdue ? 'score' : 'metrics')) {
    for (const r of batch) {
      if ((rep && r.assigned_to !== rep.name) || (unassigned && r.assigned_to) ||
        (date && pt.format(new Date(r.created_at)) !== date) || (period && Date.parse(r.created_at) < since)) continue;
      const row = ranking || overdue ? enrichLead(r) : r;
      if (!overdue || row.is_overdue) rows.push({ name: r.name, owner: r.assigned_to, score: row.lead_score, value: r.deal_value, stage: r.status });
    }
  }
  summary.push(String(rows.length));
  const lines = [summary.join(' · ')];
  if (deep && !byOwner && !criteria.status && rows.length) {
    lines.push(stageBreakdown(rows.map(r => r.stage), es));
  }
  if (totalValue) lines.push(money(rows.reduce((sum, r) => sum + Number(r.value), 0)));
  if (ranking && average) lines.push(rows.length ? (es ? 'Puntaje promedio' : 'Average score') + ' · ' + Math.round(rows.reduce((sum, r) => sum + r.score, 0) / rows.length) + '/100' : '—');
  else if (byOwner) {
    const counts = new Map();
    for (const r of rows) counts.set(r.owner, (counts.get(r.owner) || 0) + 1);
    for (const [key, value] of counts) lines.push((key || (es ? 'Sin asignar' : 'Unassigned')) + ' · ' + value);
  } else if (list && !totalValue) {
    if (ranking) rows.sort((a, b) => b.score - a.score);
    lines.push(shortList(rows.map(r => [r.name, label(stages, r.stage, es), ranking ? r.score + '/100' : r.owner].filter(Boolean).join(' · ')), es));
  }
  return answer(lines.join('\n'), 'leads', { action });
}

function guidance(q, es) {
  const sections = [
    [/webhooks?|integracion|integrat/, 'webhooks', 'En Webhooks y Conexión elegí el endpoint de leads o analíticas. Configurá la firma en tu servidor y revisá el registro de eventos.', 'In Webhooks & Integration, choose the leads or analytics endpoint. Configure signing on your server and check the event log.'],
    [/pipeline|kanban|etapa|stage/, 'pipeline', 'En Pipeline mové la tarjeta a la etapa correcta. También podés abrir la ficha y cambiar el estado.', 'Move the card to its stage in Pipeline, or open the lead and edit its status.'],
    [/tarea|task|recordatorio/, 'tasks', 'En Tareas ingresá el título, elegí el contacto y el vencimiento. También podés escribir «Nueva tarea».', 'Enter the title, contact and due date in Tasks, or type “New task”.'],
    [/visita|web|trafico/, 'web-analytics', 'Abrí Analíticas Web y elegí el período para revisar visitas, fuentes y páginas.', 'Open Web Analytics and select a period to review visits, sources and pages.'],
    [/analitica|metrica|analytics|conversion/, 'crm-analytics', 'Abrí Analíticas CRM para ver el embudo, las fuentes y la conversión.', 'Open CRM Analytics for the funnel, sources and conversion.'],
    [/export|csv|json/, 'leads', 'En Leads y Contactos aplicá los filtros y elegí Exportar CSV o JSON.', 'In Leads & Contacts apply filters, then export CSV or JSON.'],
    [/asign|assign/, 'leads', 'Abrí la ficha del contacto, elegí el vendedor activo y guardá. También podés escribir «Asignar Ana Ruiz a Noah Brooks».', 'Open the contact, choose an active rep and save, or type “Assign Ana Ruiz to Noah Brooks”.'],
    [/equipo|turno|vendedor|team|rep|shift/, 'team', 'En Equipo y Turnos podés consultar horarios de California y editar vendedores. Para crear uno escribí «Agregar vendedor».', 'Use Team & Shifts for California hours and editing reps. Type “Add sales rep” to create one.'],
    [/lead|contact|nota|note|borrador|draft/, 'leads', 'En Leads y Contactos buscá por nombre o correo y abrí la ficha para editar, agregar notas o preparar borradores.', 'In Leads & Contacts search by name or email and open the record to edit, add notes or prepare drafts.'],
    [/resumen|overview/, 'overview', 'En Resumen vas a ver los indicadores y la actividad reciente.', 'Open Overview for KPIs and recent activity.'],
  ];
  const section = sections.find(([pattern]) => pattern.test(q));
  return section ? answer(section[es ? 2 : 3], section[1], { mode: 'guide' }) : clarify(es);
}

export async function askCrmCopilot(db, tid, question, { context, lang, responseMode } = {}) {
  // Response modes can expand a verified metric. They never change scope or authorize an action.
  const deep = responseMode === 'deep';
  const q = normalize(question).replace(/^[¿¡]+|[?!.]+$/g, '').replace(/^(por favor[, ]+|please )/, '').trim();
  const es = /[¿áéíóúñ]|\b(quien|cuantos?|cual|como|que|tengo|hay|buscar|correo|telefono|tareas?|contactos?|vendedor|equipo|turnos?|asignar|crear|nuevo|ganados?|perdidos?|visitas?|resumen|mostrame|filtrar)\b/i.test(question) ||
    (lang !== 'en' && !/^(how|who|show|what|which|find|list|add|new|move|create|assign|open|my|sales|team|email|phone|can|site)\b/.test(q));
  const cmd = command(q, question);
  if (cmd) return propose(db, tid, cmd, es);
  if (context?.resolveCommand && Array.isArray(context.choices)) {
    const choice = context.choices.filter(c => c && [c.id, c.email, c.name].some(v => v && normalize(v) === q));
    const pending = context.resolveCommand;
    if (choice.length === 1 && ['create_task', 'update_lead'].includes(pending.type) &&
      (pending.type === 'create_task' || ['assigned_to', 'status'].includes(pending.field))) {
      return propose(db, tid, { ...pending, target: choice[0].id }, es);
    }
  }
  if (/^(como (?:puedo |se )?(?:usar?|hago|ver|conect\w*|configur\w*|cre\w*|agreg\w*|export\w*|edit\w*|mov\w*|asign\w*|cambi\w*|funciona)|donde (?:puedo |veo|encuentro)|ayuda .+|guia|how (?:do|can|to)|help .+|guide)\b/.test(q) ||
    /^(como|how) .*(?:conectar|exportar|agregar|crear|asignar|editar|configurar|mover)/.test(q)) return guidance(q, es);
  if (/^(hola|hello|hi|ayuda|help|buenos dias|que podes hacer)$/.test(q)) return answer(es ?
    'Puedo consultar el CRM y preparar cambios para que los revises. Probá «Buscar Ana Ruiz», «Nueva tarea» o «Leads por vendedor».' :
    'I can look up CRM data and prepare changes for review. Try “Find Ana Ruiz”, “New task” or “Leads by rep”.');
  if (/^(?:(?:ver|mostrar|mostrame|show|list) )?(?:ultimos |recent )?(?:webhooks|eventos de webhooks?|webhook events)$/.test(q)) {
    const events = await listWebhookEvents(db, tid, 8);
    const title = es ? 'Últimos eventos registrados de webhooks' : 'Recent webhook events';
    return answer(events.length ? title + '\n' + events.map(e =>
      [e.endpoint_type, 'HTTP ' + e.status_code, e.received_at].join(' · ')).join('\n') :
      (es ? 'No hay eventos de webhooks registrados.' : 'No webhook events on record.'), 'webhooks');
  }
  if (/^(?:que vendedor|quien|which rep|who) (?:tiene|has) (?:mas |the most |most )(?:leads|contactos|clientes|contacts)(?: asignados)?$/.test(q)) {
    const reps = await listSalesReps(db, tid);
    const high = Math.max(0, ...reps.map(r => r.assigned_leads));
    const names = reps.filter(r => r.assigned_leads === high).map(r => r.name);
    return answer(high ? names.join(', ') + ' · ' + high + (es ? ' contactos por vendedor' : ' contacts per rep') :
      (es ? 'No hay contactos asignados al equipo.' : 'No contacts are assigned to the team.'), 'team');
  }
  const contact = contactRequest(q);
  if (contact) return contactAnswer(db, tid, { ...contact, original: q }, context, es);
  if (context?.clarify && Array.isArray(context.choices)) {
    // Interpret a standalone answer only if it matches a listed option.
    // Re-resolve the ID within this tenant and accept only known read fields.
    const choice = context.choices.filter(c => c && [c.id, c.email, c.name].some(v => v && normalize(v) === q));
    const pending = typeof context.clarify === 'string' && contactRequest(context.clarify);
    if (choice.length === 1 && pending) {
      const rep = /^(vendedor|asesor|sales rep|rep) /.test(pending.target || '');
      return contactAnswer(db, tid, { keys: pending.keys, target: (rep ? 'rep ' : '') + choice[0].id }, null, es);
    }
  }
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$|^[a-f0-9]{20}$/.test(q)) {
    return contactAnswer(db, tid, { target: q, keys: [] }, null, es);
  }
  if (/\b(tareas?|tasks?|recordatorios?|reminders?)\b/.test(q)) return taskAnswer(db, tid, q, es, deep);
  if (/\b(leads|clientes|contactos|contacts|clients|prospectos|puntaje|score)\b/.test(q) && !/^(resumen del crm|briefing)$/.test(q)) {
    if (/\b(por fuente|por origen|by source|por etapa|por estado|by stage|by status)\b/.test(q) &&
        /^(?:mostrar |mostrame |show )?(?:leads|contactos|contacts) (por fuente|por origen|by source|por etapa|por estado|by stage|by status)$/.test(q)) {
      const a = await getCrmAnalytics(db, tid);
      return answer((/fuente|origen|source/.test(q) ? a.by_source.map(r => r.source + ' · ' + r.count) :
        Object.keys(stages).map(k => label(stages, k, es) + ' · ' + (a.by_status[k]?.count || 0))).join('\n') || (es ? 'Sin registros.' : 'No records.'), 'crm-analytics');
    }
    return leadAnswer(db, tid, q, es, deep);
  }
  if (/\b(equipo|vendedor(?:es)?|asesores|sales reps?|team|reps|turnos?|guardia|shifts?|on duty|trabajando|llamadas?|calls?)\b/.test(q)) return teamAnswer(db, tid, q, es);
  if (/\b(visitas?|visitantes?|visitors?|visits?|trafico|paginas?|pages?|pageviews?|sesiones|sessions|dwell|permanencia|scroll|ctas?|web)\b/.test(q)) return webAnswer(db, tid, q, es, deep);
  if (/^(?:(?:cual es|como va|cuanto vale|dame|mostrame|show me|what is) )?(?:el |la |the |un )?(resumen(?: (?:del |de )?crm)?|metricas(?: del crm)?|(?:executive )?(?:crm )?briefing|pipeline(?: activo| value)?|valor del pipeline|(?:tasa de )?conversion(?: rate)?|valor ganado|won value|ventas ganadas)$/.test(q)) {
    const a = await getCrmAnalytics(db, tid);
    const lines = [
      a.total_leads + ' leads · ' + a.new_leads + (es ? ' nuevos' : ' new'),
      (es ? 'Pipeline activo' : 'Active pipeline') + ' · ' + money(a.pipeline_value),
      (es ? 'Conversión' : 'Conversion') + ' · ' + a.conversion_rate + '% (' + a.won_leads + '/' + a.total_leads + ')',
      (es ? 'Valor ganado' : 'Won value') + ' · ' + money(a.won_value),
      a.open_tasks + (es ? ' tareas pendientes' : ' open tasks'),
    ];
    const pipeline = /pipeline/.test(q);
    const reply = pipeline ? lines[1] : /conversion/.test(q) ? lines[2] : /ganad|won/.test(q) ? lines[3] : lines.join('\n');
    const stagesShown = Object.keys(stages).filter(key => pipeline ? !['lost', 'won'].includes(key) : true);
    const breakdown = stagesShown.map(key => [label(stages, key, es), a.by_status[key]?.count || 0,
      money(a.by_status[key]?.value || 0)].join(' · '));
    return answer(deep && !/ganad|won/.test(q) ? [reply, '', es ? 'Por etapa' : 'By stage', ...breakdown].join('\n') : reply,
      pipeline ? 'pipeline' : 'overview');
  }
  return clarify(es);
}
