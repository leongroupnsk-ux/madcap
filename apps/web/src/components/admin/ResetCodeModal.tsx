'use client';

import { useState } from 'react';
import { Alert, Button, Modal } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import s from './admin.module.css';

/** Подтверждение сброса кода входа другому человеку: сотруднику площадки или поставщика. path отвечает обновлённым списком или карточкой */
export function ResetCodeModal<T>({ path, email, onDone, onClose }: { path: string; email: string; onDone: (fresh: T) => void; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal eyebrow={email} title="Сбросить код входа?" onClose={onClose}>
      <div style={{ display: 'grid', gap: 14 }}>
        {error && <Alert tone="error">{error}</Alert>}
        <p style={{ margin: 0 }}>
          <b>Сначала позвоните этому человеку</b> по номеру, который знали раньше, и убедитесь, что телефон потерял именно он. Письму или сообщению с такой просьбой верить нельзя: его мог прислать кто угодно.
        </p>
        <p className={s.muted} style={{ margin: 0 }}>
          Вход с кодом выключится, на всех устройствах понадобится войти заново. Человек войдёт с паролем и включит код на новом телефоне. Ему уйдёт письмо, в журнале останется запись.
        </p>
        <div className={s.actions}>
          <Button
            disabled={busy}
            onClick={async () => {
              setError(null);
              setBusy(true);
              try {
                onDone(await api<T>(path, {}));
              } catch (e) {
                setError(errorText(e));
                setBusy(false);
              }
            }}
          >
            {busy ? 'Сбрасываем…' : 'Сбросить код'}
          </Button>
          <Button variant="outline" onClick={onClose}>
            Отмена
          </Button>
        </div>
      </div>
    </Modal>
  );
}
