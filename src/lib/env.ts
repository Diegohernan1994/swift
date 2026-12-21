import { env as cfEnv } from 'cloudflare:workers';

export function getEnv(_locals: unknown, key: string): string {
  const fromCf = (cfEnv as Record<string, unknown> | undefined)?.[key];
  if (typeof fromCf === 'string' && fromCf.trim()) return fromCf.trim();

  if (typeof process !== 'undefined' && process.env) {
    const fromProcess = process.env[key];
    if (typeof fromProcess === 'string' && fromProcess.trim()) return fromProcess.trim();
  }

  const fromMeta = (import.meta.env as Record<string, unknown> | undefined)?.[key];
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();

  return '';
}

export function getClientIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}
