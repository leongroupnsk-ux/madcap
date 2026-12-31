'use client';

import { useEffect, useRef, useState } from 'react';
import { isApiError } from '@/lib/api';
import { within } from '@/lib/within';

/** Последний вошедший в этом браузере: по нему отличаем закончившуюся сессию от гостя, а свой черновик — от чужого */
const OWNER = 'quiz-owner';
/** Гостевые ответы старше этого не переносим без вопроса: на общем компьютере их мог оставить другой человек */
const OLD_DRAFT_MS = 14 * 86_400_000;
const OFFLINE = 'Не получилось связаться с сервером.';
/** Чужой неотправленный черновик, отложенный, пока за компьютером кто-то другой */
const parkedKey = (key: string) => `${key}-own`;

/** Что браузер не принял (приватный режим, нет места): живёт до закрытия вкладки и переходит с шага на шаг */
const memory = new Map<string, string>();
function readItem(key: string): string | null {
  try {
    return memory.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeItem(key: string, value: string) {
  memory.delete(key);
  try {
    localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
  }
}
function removeItem(key: string) {
  memory.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    /* приватный режим */
  }
}

/** Выход и удаление аккаунта: ответы, замены и выбранный вариант капсулы не достаются следующему за этим компьютером */
export function clearQuizStorage() {
  for (const key of ['quiz-draft-v1', 'premium-quiz-v1', parkedKey('quiz-draft-v1'), parkedKey('premium-quiz-v1'), 'premium-capsule-v1', 'premium-capsule-v2', OWNER, 'capsule-variant']) removeItem(key);
}

/**
 * Черновик: только неотправленное. owner: null — заполнял гость. was — что тогда было в аккаунте: если с тех пор там
 * другое, ответ поменяли на другом устройстве, и молча возвращать старый нельзя
 */
type Draft<T> = { v: 1; owner: string | null; savedAt: number; answers: T; was?: T; completed?: boolean };

export const DRESS = ['dressCode', 'dressColorIds'];
const filled = (v: unknown) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
const same = (a: unknown, b: unknown) => {
  const [x, y] = [a, b].map((v) => JSON.stringify(Array.isArray(v) ? [...v].sort() : (v ?? null)));
  return x === y;
};
const pick = <T extends object>(o: T, test: (key: string, value: unknown) => boolean) => Object.fromEntries(Object.entries(o).filter(([k, v]) => test(k, v))) as T;

function readDraft<T extends object>(key: string, fields: readonly string[]): Draft<T> | null {
  try {
    const raw = JSON.parse(readItem(key) ?? 'null');
    if (!raw) return null;
    const owner: string | null = raw.owner ?? null;
    // Записи до версии 1 принадлежат гостю: у обычной анкеты в них сами ответы, у премиальной — { answers, completed }
    const source: T = raw.answers ?? raw;
    // Пустое поле гостя — не ответ: при переносе оно стёрло бы заполненное в аккаунте
    const answers = pick(source, (k, v) => fields.includes(k) && (owner !== null || filled(v)));
    return Object.keys(answers).length ? { v: 1, owner, savedAt: raw.savedAt ?? 0, answers, was: raw.was ?? ({} as T), completed: Boolean(raw.completed) } : null;
  } catch {
    return null;
  }
}

/** Ответ сервера или причина отказа; зависший запрос — тот же обрыв связи */
const ask = async <R>(work: Promise<R>, ms = 15_000): Promise<{ data: R } | { error: unknown }> =>
  (await within(ms, work.then((data) => ({ data }), (error: unknown) => ({ error })))) ?? { error: null };

const signedOut = (e: unknown) => isApiError(e) && e.status === 401;

/** expired — сессия закончилась, unknown — сервер не ответил, и кто перед нами, неизвестно */
export type Who = 'guest' | 'user' | 'expired' | 'unknown';
/** ok — ответы там, где должны быть; kept — пока только в браузере, но идти дальше можно; wrong — поля, которые сервер не принял */
export type Saved = { ok: boolean; kept?: boolean; wrong?: Record<string, string> };
type Source<T> = {
  key: string;
  fields: readonly string[];
  load: () => Promise<{ userId: string; answers: T; completed: boolean }>;
  /** Возвращает, пройдена ли анкета */
  send: (patch: T & { complete?: boolean }) => Promise<boolean>;
};

/**
 * Ответы анкеты, обычной и премиальной (ТЗ §5.1). Каждый шаг сначала ложится черновиком в браузер и только потом уходит на
 * сервер; из черновика убираем лишь то, что сервер принял. Ответы гостя переносятся в аккаунт после входа.
 */
export function useAnswers<T extends object>(src: Source<T>) {
  const [who, setWho] = useState<Who | null>(null);
  const [answers, setAnswers] = useState({} as T);
  const [completed, setCompleted] = useState(false);
  const [problem, setProblem] = useState<{ text: string; offline?: boolean } | null>(null);
  const [wrong, setWrong] = useState<Record<string, string>>({});
  /** Ответы с этого устройства, которые отличаются от анкеты аккаунта: что оставить, решает человек. own — его же, но не успевшие уйти */
  const [conflict, setConflict] = useState<{ was: T; now: T; fields: string[]; own: boolean } | null>(null);
  /** Кто вошёл — по ответу сервера на этой странице; остаётся и после конца сессии */
  const userId = useRef<string | null>(null);
  /** Что сейчас в аккаунте */
  const server = useRef({} as T);

  const read = () => readDraft<T>(src.key, src.fields);
  const write = (d: Omit<Draft<T>, 'v' | 'savedAt'>) => writeItem(src.key, JSON.stringify({ v: 1, savedAt: Date.now(), ...d }));
  /** Ответы черновика, которые в аккаунте успели поменять с другого устройства */
  const outdated = (d: Draft<T>) => {
    const of = (k: string) => [server.current, d.was ?? {}, d.answers].map((o) => (o as Record<string, unknown>)[k]);
    const late = Object.keys(d.answers).filter((k) => {
      const [now, was, mine] = of(k);
      return k in (d.was ?? {}) && !same(now, was) && !same(now, mine);
    });
    // Кто задаёт цвет и какой — один ответ: половина с устройства стёрла бы то, что просили оставить в аккаунте
    if (!DRESS.some((k) => late.includes(k))) return late;
    return [...new Set([...late, ...DRESS.filter((k) => k in d.answers && !same(of(k)[0], of(k)[2]))])];
  };

  function fail(e: unknown): Saved {
    if (signedOut(e)) {
      setWho('expired');
      setProblem(null);
      return { ok: false };
    }
    const refusal = isApiError(e) && e.status < 500 ? e.message : null;
    setProblem(refusal ? { text: refusal } : { text: OFFLINE, offline: true });
    // Сервер ответил ошибкой или завис — дальше идти можно. Не достучались вовсе — следующая страница тоже не откроется
    return { ok: false, kept: !refusal && (isApiError(e) || e === null) };
  }

  /** Убрать отправленное. Другая вкладка могла тем временем записать новее — такие ответы остаются */
  function forget(sent: T) {
    server.current = { ...server.current, ...sent };
    const draft = read();
    if (draft?.owner !== userId.current) return;
    const left = pick(draft!.answers, (k, v) => !(k in sent) || !same(v, sent[k as keyof T]));
    if (Object.keys(left).length) write({ ...draft!, answers: left, was: pick(draft!.was ?? ({} as T), (k) => k in left) });
    else removeItem(src.key);
  }

  async function send(complete = false): Promise<Saved> {
    const draft = read();
    const own = draft?.owner === userId.current ? draft : null;
    const patch = own?.answers ?? ({} as T);
    const finish = complete || Boolean(own?.completed);
    if (Object.keys(patch).length || finish) {
      const res = await ask(src.send({ ...patch, ...(finish ? { complete: true } : {}) }));
      if ('error' in res) {
        const errors = isApiError(res.error) && res.error.status === 400 ? (res.error.errors ?? {}) : {};
        // Ошибка внутри списка приходит с номером: specialtyIds.3
        const bad = pick(Object.fromEntries(Object.entries(errors).map(([k, v]) => [k.split('.')[0], v])), (k) => src.fields.includes(k));
        if (!Object.keys(bad).length) return fail(res.error);
        // Одно неверное поле не должно держать остальные ответы
        const rest = pick(patch, (k) => !(k in bad));
        if (Object.keys(rest).length) {
          const again = await ask(src.send(rest));
          if ('error' in again) return fail(again.error);
          forget(rest);
        }
        setProblem(null);
        setWrong(bad);
        return { ok: false, wrong: bad };
      }
      setCompleted(res.data);
      forget(patch);
    }
    setProblem(null);
    setWrong({});
    return { ok: true };
  }

  async function load() {
    const res = await ask(src.load(), 8_000);
    let draft = read();
    if ('error' in res) {
      const out = signedOut(res.error);
      if (out && !userId.current && !readItem(OWNER)) {
        setWho('guest');
        setProblem(null);
      } else {
        fail(res.error);
        if (!out && !userId.current) setWho('unknown');
      }
      // На странице уже открыта анкета вошедшего — введённое не должно исчезать на глазах
      if (userId.current) return;
      // Сессия закончилась: ответы прежнего владельца гостю не показываем
      const known = out && draft?.owner ? null : draft;
      setAnswers(known?.answers ?? ({} as T));
      setCompleted(Boolean(known?.completed));
      return;
    }

    const account = res.data;
    userId.current = account.userId;
    server.current = account.answers;
    writeItem(OWNER, account.userId);
    if (draft?.owner && draft.owner !== account.userId) {
      removeItem(src.key);
      draft = null;
    }
    const parked = readDraft<T>(parkedKey(src.key), src.fields);
    let lost: { error: unknown } | null = null;
    if (parked?.owner === account.userId) {
      if (draft?.owner !== null) {
        write({ ...parked, answers: { ...parked.answers, ...draft?.answers }, was: { ...draft?.was, ...parked.was } as T, completed: Boolean(parked.completed || draft?.completed) });
        draft = read();
      } else {
        // Поверх лежит черновик без хозяина: сначала досылаем своё, а о нём спросим ниже
        const late = outdated(parked);
        const mine = pick(parked.answers, (k) => !late.includes(k));
        const sent = Object.keys(mine).length ? await ask(src.send(mine)) : { data: account.completed };
        if ('data' in sent) {
          Object.assign(account.answers, mine);
          account.completed = sent.data;
        } else lost = sent;
      }
    }
    if (parked && !lost) removeItem(parkedKey(src.key));
    if (draft && !draft.owner) {
      const now = draft.answers;
      const differs = Object.keys(now).filter((k) => !same(now[k as keyof T], account.answers[k as keyof T]));
      const old = Date.now() - draft.savedAt > OLD_DRAFT_MS && Object.values(account.answers).some(filled);
      if (!differs.length && (account.completed || !draft.completed)) {
        removeItem(src.key);
        draft = null;
      } else if (differs.length && (account.completed || old || differs.some((k) => filled(account.answers[k as keyof T])))) {
        setConflict({ was: account.answers, now, fields: differs, own: false });
        draft = null;
      } else write({ ...draft, owner: account.userId });
    }
    const late = draft?.owner ? outdated(draft) : [];
    if (late.length) setConflict({ was: account.answers, now: draft!.answers, fields: late, own: true });
    setAnswers({ ...account.answers, ...(draft && pick(draft.answers, (k) => !late.includes(k))) });
    setCompleted(account.completed);
    if (late.length) setProblem(null);
    else await send();
    // Отложенное не дошло: оно ждёт в браузере следующей попытки
    if (lost) fail(lost.error);
    // «Вошёл» — только после переноса черновика, иначе премиум-капсула успеет решить, что анкета не пройдена
    setWho((w) => (w === 'expired' ? w : 'user'));
  }

  // В режиме разработки React выполняет эффект дважды: два переноса черновика подряд мешали бы друг другу
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
  }, []);

  async function save(patch: T, complete = false): Promise<Saved> {
    setAnswers((a) => ({ ...a, ...patch }));
    const draft = read();
    // Кто перед нами, сервер не сказал: дописываем начатый черновик. После закончившейся сессии ответы ничьи: за
    // компьютером может быть уже другой человек, и свои ответы он заберёт, когда войдёт
    const owner = userId.current ?? (who === 'unknown' ? (draft ? draft.owner : readItem(OWNER)) : null);
    const own = draft?.owner === owner ? draft : null;
    if (draft?.owner && !own) writeItem(parkedKey(src.key), readItem(src.key)!);
    const was = userId.current ? ({ ...Object.fromEntries(Object.keys(patch).map((k) => [k, server.current[k as keyof T] ?? null])), ...own?.was } as T) : own?.was;
    const guest = who === 'guest' || (who === 'expired' && !owner);
    const next = { ...own?.answers, ...patch } as T;
    if (Object.keys(next).length) write({ owner, answers: next, was, completed: Boolean(own?.completed) || (guest && complete) });
    if (!navigator.onLine) {
      setProblem({ text: OFFLINE, offline: true });
      return { ok: false };
    }
    if (guest) {
      if (complete) setCompleted(true);
      return { ok: true };
    }
    return who === 'user' ? send(complete) : { ok: false, kept: true };
  }

  /** Ответ на вопрос о двух анкетах: взять ответы с этого устройства или оставить те, что в аккаунте */
  async function resolve(take: boolean) {
    const draft = read();
    setConflict(null);
    if (!draft || (!take && !conflict?.own)) return removeItem(src.key);
    const answers = take ? draft.answers : pick(draft.answers, (k) => !conflict!.fields.includes(k));
    if (!Object.keys(answers).length) return removeItem(src.key);
    write({ ...draft, owner: userId.current, answers, was: undefined });
    setAnswers((a) => ({ ...a, ...answers }));
    await send();
  }

  /** Где лежит введённое: в браузере, только в открытой вкладке (хранилище запрещено) или нигде */
  const draft = who === null ? null : read();
  const stored = !draft || (who === 'expired' && draft.owner && draft.owner !== userId.current) ? null : memory.has(src.key) ? ('tab' as const) : ('device' as const);

  return { stored, who, ready: who !== null, authed: who === 'user', answers, completed, problem, wrong, conflict, save, retry: load, resolve };
}
export type Answers<T extends object> = ReturnType<typeof useAnswers<T>>;
