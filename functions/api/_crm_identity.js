// Shared by the chat and assignment validation. Never match a substring of a
// person's name, a partial address or the last digits of a telephone number.
export const normalize = value => String(value ?? '').trim().toLowerCase()
  .normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ');

export function identityRank(row, query) {
  const key = normalize(query);
  if (!key) return 0;
  if (key === normalize(row.id) || key === normalize(row.email)) return 3;
  if (/^[+\d(). -]+$/.test(key) && key.replace(/\D/g, '').length >= 7 &&
      key.replace(/\D/g, '') === String(row.phone || '').replace(/\D/g, '')) return 3;
  const names = [normalize(row.name), normalize(row.company)];
  if (names.includes(key)) return 2;
  if (key.length >= 2 && names.some(name => (' ' + name + ' ').includes(' ' + key + ' '))) return 1;
  return 0;
}

export function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validateFields(data, rep = false) {
  const fields = rep ? { name: 120, phone: 40, email: 254 } :
    { name: 140, phone: 40, email: 254, company: 160, interest: 160, assigned_to: 120 };
  for (const [key, limit] of Object.entries(fields)) {
    if (key in data && (typeof data[key] !== 'string' || data[key].length > limit)) return 'Invalid ' + key + '.';
  }
  if ('name' in data && (!data.name.trim() || /[?¿]/.test(data.name))) return 'Invalid name.';
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return 'Invalid email.';
  if (data.phone && (!/^\+?[\d\s().-]+$/.test(data.phone) || !/^\d{7,15}$/.test(data.phone.replace(/\D/g, '')))) return 'Invalid phone.';
  if ('deal_value' in data && (!/^\d+(?:\.\d{1,2})?$/.test(String(data.deal_value)) || Number(data.deal_value) > 10_000_000)) return 'Invalid USD amount.';
  return '';
}
