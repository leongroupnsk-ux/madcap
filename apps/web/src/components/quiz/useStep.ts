'use client';

import { dressStep } from '@aesculap/shared';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ZodType } from 'zod';
import { DRESS, type Answers } from '@/lib/useAnswers';
import { fieldId } from './parts';

export type Errors = Record<string, string>;
type Rules = {
  /** Обязательное на шаге и границы, которые проверит сервер: пропущенный здесь вес 20 кг вернулся бы отказом уже после регистрации */
  step: ZodType;
  server: ZodType;
  fields: readonly string[];
};

/** required = false — «Сохранить и выйти»: незаполненное не мешает уйти */
function stepErrors({ step, server, fields }: Rules, answers: object, required: boolean): Errors {
  const limits = (server.safeParse(answers).error?.issues ?? []).filter((i) => fields.includes(String(i.path[0])));
  const out: Errors = {};
  for (const i of [...(step.safeParse(answers).error?.issues ?? []), ...limits]) {
    const key = String(i.path[0]);
    if (required || limits.some((l) => l.path[0] === key)) out[key] ??= i.code === 'too_big' && i.origin === 'array' ? `Отметьте не больше ${i.maximum}` : i.message;
  }
  return out;
}

const without = <T extends object>(o: T, keys: readonly string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) as T;

/** Перешли на шаг кнопкой: фокус — на его заголовок, иначе он остался бы в начале страницы, а диктор промолчал */
let moved = false;
export function useStepHeading() {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (moved) heading.current?.focus({ preventScroll: true });
    moved = false;
  }, []);
  return heading;
}

/** Со страницы ушли, пока ждали сервер: его запоздалый ответ не должен никуда переводить */
export function useLeft() {
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);
  return left;
}

/** Поведение шага, общее для обычной и премиальной анкеты: ввод, проверка, «Далее», «Пропустить», «Сохранить и выйти» */
export function useStep<T extends object>(q: Answers<T>, rules: Rules, nextHref: string, exitHref: string) {
  const router = useRouter();
  const [local, setLocal] = useState({} as T);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [stuck, setStuck] = useState(false);
  const d = { ...q.answers, ...local };
  const heading = useStepHeading();
  const left = useLeft();
  const go = (href: string) => {
    moved = true;
    router.push(href);
  };

  const set = (patch: T) => {
    setLocal((l) => ({ ...l, ...patch }));
    // Ошибка поля пропадает, как только его поправили.
    setErrors((e) => without(e, Object.keys(patch)));
  };

  /** Показать ошибки и встать на первое неверное поле; false — ошибок нет */
  const show = (e: Errors) => {
    // Сразу в разметку: скринридер читает ошибку в момент, когда поле получает фокус
    flushSync(() => setErrors(e));
    const first = rules.fields.find((f) => e[f]);
    if (first) document.getElementById(fieldId(first))?.focus();
    return Boolean(first);
  };

  /** leaving — «Сохранить и выйти»: отправить и то, что не дошло с прошлых шагов */
  const send = async (patch: T, leaving = false) => {
    setBusy(true);
    const r = Object.keys(patch).length || !navigator.onLine || (leaving && q.stored && !q.conflict) ? await q.save(patch) : { ok: true };
    return { ...r, here: Object.fromEntries(Object.entries(r.wrong ?? {}).filter(([k]) => rules.fields.includes(k))) };
  };

  async function next(skip = false) {
    if (!skip && show(stepErrors(rules, d, true))) return;
    // «Пропустить» не сохраняет начатый ответ о цвете: «клиника» без цветов оставила бы капсулу без одежды
    const r = await send(skip ? without(local, DRESS) : local);
    if (left.current) return;
    if (r.ok || r.kept || (r.wrong && !Object.keys(r.here).length)) return go(nextHref);
    setBusy(false);
    show(r.here);
  }

  /** Введённое на шаге не пропадает и по «Назад»; неверное не сохраняем. Ответа сервера не ждём: черновик уже в браузере */
  function back(href: string) {
    const patch = without(local, [...Object.keys(stepErrors(rules, d, false)), ...(dressStep.safeParse(d).success ? [] : DRESS)]);
    if (Object.keys(patch).length || !navigator.onLine) void q.save(patch);
    if (!navigator.onLine) return;
    left.current = true;
    go(href);
  }

  /** Ушли по ссылке: пока новая страница загружается, шаг ещё открыт, и ответ сервера вернул бы в анкету */
  const leave = () => {
    left.current = true;
  };

  async function exit() {
    if (show(stepErrors(rules, d, false))) return;
    const r = await send(dressStep.safeParse(d).success ? local : without(local, DRESS), true);
    if (left.current) return;
    if (r.ok) return router.push(exitHref);
    setBusy(false);
    setStuck(true);
    show(r.here);
  }

  /** «Оставить как в аккаунте»: введённое на этом шаге тоже уступает, иначе «Далее» отправило бы его снова */
  const resolve = (take: boolean) => {
    const fields = q.conflict?.fields ?? [];
    if (!take) setLocal((l) => without(l, fields));
    return q.resolve(take);
  };

  // То, что сервер не принял раньше, видно у поля, пока его не поправили
  return { d, set, errors: { ...without(q.wrong, Object.keys(local)), ...errors } as Errors, busy, next, back, leave, exit, resolve, heading, stuck: stuck && Boolean(q.problem || q.who === 'expired' || Object.keys(q.wrong).length) };
}
