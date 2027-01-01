import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COLORS, SPECIALTIES } from '../prisma/dictionaries';
import { RedisService } from '../src/common/redis.service';
import { planSearch, searchSql, type Lexicon } from '../src/storefront/search-plan';
import { swapLayout } from '../src/storefront/search-text';
import { bootApp } from './helpers';
import { makeShop, type Shop } from './shop';

/** Необычные строки: служебные имена, знаки, обрывки слов и то, что одинаково в обеих раскладках */
const WORDS = [
  'lexicon', 'search:lexicon', 'vocab', 'popularity', 'labels', 'sections', 'menu', 'home', 'sitemap', 'facets', 'list', 'list:{}', 'reviews', 'search', 'catalog', 'ver',
  'constructor', '__proto__', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', '__defineGetter__', 'length', 'then', 'null', 'undefined', 'NaN', 'true', '{}', '[]', '[object Object]',
  '1101', '48', '0', '-', '--', '...', '№', '#', '№№№', '«»', '"', "'", '`', ';', ',', '\\', '%', '_', '(', ')', '[', '*', '+?', '$1', '$&', '^$', 'ё', 'е', 'э', 'х', 'b', ',.',
  'арт', 'артикул', 'арт. арт. арт.', 'размер', 'темно-', 'темно-темно-синий', 'темнотемнотемнотемносиний', 'медицинский', 'для', 'халат халат', 'костюм скраб костюм скраб',
];
/** Длинные строки: до ста знаков из одного и того же */
const LONG = ['а ', 'аб ', 'топ ', 'кастюм ', 'бклый ', 'темно', 'темно-', 'арт. ', '№', '-', 'а-', 'a-', 'a_1', '«', '« ', '(', '(a+)+', 'x', 'xl ', '48 ', '48-', 'синий ', 'сестра детская ', 'ая', 'ыми', '\\', '.*', '1', '. ', ' ,'].map((x) => x.repeat(100).slice(0, 100));

describe('поиск отвечает на любую строку и не мешает остальным', () => {
  let app: INestApplication;
  let shop: Shop;
  let n = 0;

  beforeAll(async () => {
    app = await bootApp();
    shop = await makeShop(app);
    await app.listen(0, '127.0.0.1');
    process.env.CATALOG_CACHE = 'on';
  });
  afterAll(async () => {
    process.env.CATALOG_CACHE = 'off';
    await app.close();
  });

  const redis = () => app.get(RedisService).client;
  /** Ответ — не позже limit мс; адрес каждый раз новый: пределы запросов проверяют другие тесты */
  async function ask(path: string, limit = 3000) {
    n += 1;
    const url = `${await app.getUrl()}/api/catalog/${path}`;
    const res = await fetch(url, { headers: { 'X-Forwarded-For': `10.9.${n >> 8}.${n & 255}` }, signal: AbortSignal.timeout(limit) }).catch(() => null);
    return { status: res?.status ?? 'нет ответа', body: res?.ok ? ((await res.json()) as { total: number }) : null };
  }

  it('пустой кэш и заполненный: слово ищется как обычное, следующий запрос тоже отвечает', async () => {
    const bad: string[] = [];
    for (const word of [...WORDS, ...WORDS.map(swapLayout), ...LONG]) {
      const q = encodeURIComponent(word);
      await redis().flushdb();
      // Первый раз словарь ещё не посчитан, второй — берётся из кэша
      for (const path of [`products?q=${q}`, `suggest?q=${q}`, `products?q=${q}&sort=new`]) {
        const { status } = await ask(path);
        if (status !== 200) bad.push(`${path} → ${status}`);
      }
      if (bad.length) break;
    }
    expect(bad).toEqual([]);
    expect((await ask(`products?q=${encodeURIComponent('халат')}`)).body).toMatchObject({ total: 1 });
  }, 120_000);

  it('одновременно на пустом кэше', async () => {
    await redis().flushdb();
    const answers = await Promise.all([...WORDS.slice(0, 20), 'халат', 'костюм'].map((w) => ask(`suggest?q=${encodeURIComponent(w)}`)));
    expect(answers.filter((a) => a.status !== 200)).toEqual([]);
  });

  it('записи кэша от другой версии сайта не мешают ответить', async () => {
    const paths = ['products', 'products?category=kostyumy', `products?q=${encodeURIComponent('халат')}`, `suggest?q=${encodeURIComponent('халат')}`];
    await redis().flushdb();
    for (const p of paths) expect((await ask(p)).status, p).toBe(200);
    // До этой версии номера формата в ключе не было, а по тем же именам лежали списки id
    const keys = (await redis().keys('catalog:v*')).filter((k) => /:(list|search):/.test(k));
    expect(keys.length).toBeGreaterThan(2);
    await redis().flushdb();
    for (const k of keys) await redis().set(k.replace(/^catalog:v0[^:]*:/, 'catalog:v0:'), JSON.stringify([shop.va]));
    for (const p of paths) expect((await ask(p)).status, p).toBe(200);
  });
});

describe('план поиска: время и размер не зависят от строки', () => {
  const letters = 'абвгдеклмнопрстуфхыия';
  // Словарь предельного размера: слова разной длины, как в названиях
  const lex: Lexicon = {
    words: Array.from({ length: 10_000 }, (_, i) => Array.from({ length: 4 + (i % 9) }, (_, j) => letters[(i * (j + 3) + j * j + (i >> j)) % letters.length]).join('')),
    colors: COLORS.map(([name]) => ({ id: name, name })),
    specialties: Object.values(SPECIALTIES).flat().map((name) => ({ id: name, name })),
  };

  it('служебные слова, повторы и длинные строки — доли секунды', () => {
    for (const q of [...WORDS, ...LONG, ...[...WORDS, ...LONG].map(swapLayout), 'кастюмчег хирругичский белаый стаматолог шапачька бруки сабло ботнки рубшка халлат']) {
      const times: number[] = [];
      // Лучшее из трёх: соседние процессы на той же машине не должны решать за нас
      for (let i = 0; i < 3 && !(Math.min(...times) < 400); i++) {
        const started = performance.now();
        const plan = planSearch(q, lex);
        if (plan.variants.length) searchSql(plan);
        times.push(performance.now() - started);
        expect(plan.variants.length, q).toBeLessThanOrEqual(16);
        for (const v of plan.variants) expect(v.words.length, q).toBeLessThanOrEqual(6);
      }
      expect(Math.min(...times), q).toBeLessThan(400);
    }
  });
});
