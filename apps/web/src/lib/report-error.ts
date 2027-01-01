/**
 * Сбой в самом браузере — сообщение дежурному (API: /client-errors). У сбоя на сервере сайта есть digest: о нём уже сообщил
 * instrumentation.ts
 */
export function reportClientError(error: Error & { digest?: string }) {
  if (error.digest) return;
  void fetch('/api/client-errors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: location.pathname, message: `${error.name}: ${error.message}`.slice(0, 2000), stack: error.stack?.slice(0, 4000) }),
    keepalive: true,
  }).catch(() => undefined);
}
