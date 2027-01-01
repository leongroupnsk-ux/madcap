import { Alert } from '@/components/ui';

export type BatchResult = { done: number; skipped: { id: string; title: string; reason: string }[] };

/** Итог действия над несколькими товарами: сколько сделано, что пропущено и почему */
export function BatchOutcome({ verb, done, skipped }: BatchResult & { verb: string }) {
  return (
    <Alert tone={done ? 'success' : 'error'}>
      {verb}: {done}.{skipped.length > 0 && ` Пропущено: ${skipped.length}.`}
      {skipped.length > 0 && (
        <ul style={{ margin: '8px 0 0', paddingLeft: 20, overflowWrap: 'anywhere' }}>
          {skipped.map((x) => (
            <li key={x.id}>
              {x.title} — {x.reason}
            </li>
          ))}
        </ul>
      )}
    </Alert>
  );
}
