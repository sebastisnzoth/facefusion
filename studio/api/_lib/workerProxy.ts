import type { ServerConfig } from './config';

export function workerHeaders(
  config: ServerConfig,
  jobToken?: string | null,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (config.workerToken) {
    headers.Authorization = `Bearer ${config.workerToken}`;
  }
  if (jobToken) {
    headers['X-Job-Token'] = jobToken;
  }
  return headers;
}

export async function fetchWorker(
  config: ServerConfig,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 15_000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${config.workerUrl}${path}`, {
      ...rest,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
