'use client';

import { HEIGHT_RANGES, MAX_PHOTO_MB, MAX_PHOTOS, MAX_VIDEO_MB, MAX_VIDEO_SECONDS, MAX_VIDEOS, MIN_PHOTOS, SIZES, normalizeVariant, plural, rebaseText, sizeExample, sizeKind, type SizeOptions } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/supplier/Badge';
import { ProductPromotions } from './ProductPromotions';
import s from '@/components/supplier/cabinet.module.css';
import { Alert, Button, Drawer, Modal } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import { PHOTO_ACCEPT, VIDEO_ACCEPT, isHeic, isVideo, preparePhoto } from '@/lib/photo';
import type { Dictionaries, Media, Product, Variant } from '@/lib/types';
import f from './form.module.css';

type Props = { dict: Dictionaries; initial?: Product };
type Text = Pick<Product, 'title' | 'brandId' | 'categoryId' | 'gender' | 'fabric' | 'treatment' | 'washing' | 'description' | 'specialtyIds' | 'premium'>;
type Pack = { weightG: string; lengthMm: string; widthMm: string; heightMm: string };

const emptyVariant = (colorId: string): Variant => ({ sku: '', size: 'M', heightRange: '170–176', colorId, price: 0, oldPrice: null, stock: 0, weightG: null, lengthMm: null, widthMm: null, heightMm: null });
const LIVE = new Set(['published', 'hidden']);
/** Фото и видео, которых на сервере ещё нет: у нового товара — пока он не сохранён. id начинается с local-, дальше — номер, под которым файл запишет сервер */
const isLocal = (id: string) => id.startsWith('local-');
const serverId = (id: string) => id.replace(/^local-/, '');
const textOf = (p?: Product): Text => ({
  title: p?.title ?? '', brandId: p?.brandId ?? '', categoryId: p?.categoryId ?? '', gender: p?.gender ?? 'unisex',
  fabric: p?.fabric ?? '', treatment: p?.treatment ?? '', washing: p?.washing ?? '', description: p?.description ?? '',
  specialtyIds: p?.specialtyIds ?? [], premium: p?.premium ?? false,
});
/** Упаковка одна на все варианты: берём из первого */
const packOf = (v?: Variant): Pack => ({
  weightG: String(v?.weightG ?? ''), lengthMm: v?.lengthMm ? String(v.lengthMm / 10) : '',
  widthMm: v?.widthMm ? String(v.widthMm / 10) : '', heightMm: v?.heightMm ? String(v.heightMm / 10) : '',
});
const samePack = (a: Pack, b: Pack) => a.weightG === b.weightG && a.lengthMm === b.lengthMm && a.widthMm === b.widthMm && a.heightMm === b.heightMm;

/** Пробелы по краям сервер убирает */
const trimmed = <T,>(x: T) => (typeof x === 'string' ? x.trim() : x);

/** Что поменялось не в этой форме: показывала shown, отправили sent, вернулось now. Остаток не считаем: его меняют продажи */
function changedElsewhere(shown: Product, sent: { text: Text; variants: Variant[]; media: Media[] }, now: Product) {
  const texts = ['title', 'brandId', 'categoryId', 'gender', 'fabric', 'treatment', 'washing', 'description', 'premium'] as const;
  const fields = ['sku', 'size', 'heightRange', 'colorId', 'price', 'oldPrice'] as const;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
  return [
    !same(now.media.map((m) => m.id), sent.media.map((m) => m.id)) && 'фото или видео',
    (now.variants.length !== sent.variants.length ||
      sent.variants.some((v) => {
        const [was, is] = [shown, now].map((p) => p.variants.find((x) => x.id === v.id));
        // Размер и рост — пара, как на сервере: рост мог взяться из вписанного размера
        const resized = was && (v.size !== was.size || (v.heightRange || null) !== (was.heightRange || null));
        return v.id && (!is || (was && fields.some((k) => !(resized && (k === 'size' || k === 'heightRange')) && v[k] === was[k] && is[k] !== v[k])));
      })) && 'варианты',
    (texts.some((k) => trimmed(sent.text[k]) === shown[k] && now[k] !== shown[k]) || !same(now.specialtyIds, sent.text.specialtyIds)) && 'текст или свойства',
  ].filter(Boolean);
}
const listed = (media: Media[]) => ({ order: media.map((m) => m.id), mainId: media.find((m) => m.isMain)?.id ?? null });
/** Ошибки этих полей показаны рядом с ними, вариантов — под таблицей; остальные — в общем сообщении */
const OWN_PLACE = /^(title|brandId|categoryId|description|variants)(\.|$)/;

export function ProductForm({ dict, initial }: Props) {
  const router = useRouter();
  const [product, setProduct] = useState<Product | undefined>(initial);
  const [text, setText] = useState<Text>(() => textOf(initial));
  // У нового товара вариантов нет — они добавляются через окно «Добавить вариант» (кадр new-variant).
  const [variants, setVariants] = useState<Variant[]>(initial?.variants ?? []);
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [pack, setPack] = useState<Pack>(() => packOf(initial?.variants[0]));
  const [media, setMedia] = useState<Media[]>(initial?.media ?? []);
  const [mainId, setMainId] = useState<string | null>(initial?.media.find((m) => m.isMain)?.id ?? null);
  const [brands, setBrands] = useState(dict.brands);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [specOpen, setSpecOpen] = useState(false);
  const dragId = useRef<string | null>(null);
  const files = useRef(new Map<string, File>());
  const localUrls = useRef<string[]>([]);
  // Список на сервере при открытии и после сохранения, uploaded — что с тех пор загружала эта форма. Без него сервер принял бы фото из соседней вкладки за убранные
  const was = useRef({ ...listed(initial?.media ?? []), uploaded: [] as string[] });
  // Товар, каким его показывает форма: по нему видно, что в ней поменяли, а остальное сервер оставит, как сохранили в другой вкладке
  const shown = useRef(initial);
  // Номер новой карточки: повтор после обрыва связи не создаст второй товар
  const requestId = useRef<string | null>(null);
  // Ушли со страницы, пока товар сохранялся: он досохранится, но назад к нему не перебрасываем
  const alive = useRef(true);
  useEffect(() => {
    const urls = localUrls.current;
    alive.current = true;
    return () => {
      alive.current = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  // Ответ сервера заменит то, что в форме: пока сохраняем, правки пропали бы молча
  const saving = busy === 'save' || busy === 'submit';
  const sending = saving || busy === 'upload';
  useEffect(() => {
    if (!sending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [sending]);

  // Подкатегории — сразу под родительской.
  const categoryOptions = useMemo(
    () => dict.categories.filter((c) => !c.parentId).flatMap((p) => [p, ...dict.categories.filter((c) => c.parentId === p.id)]),
    [dict],
  );
  const specName = useMemo(() => new Map(dict.specialtyGroups.flatMap((g) => g.specialties.map((sp) => [sp.id, sp.name] as const))), [dict]);
  const status = product?.moderationStatus;
  const live = status ? LIVE.has(status) : false;
  const photos = media.filter((m) => m.type === 'photo');
  const videos = media.filter((m) => m.type === 'video');

  // Ролик преобразуется на сервере: спрашиваем, готов ли он, и меняем только его — несохранённые правки остаются
  const productId = product?.id;
  const preparing = videos.some((m) => m.videoState === 'processing');
  useEffect(() => {
    if (!productId || !preparing) return;
    const timer = setInterval(() => {
      api<Product>(`/supplier/products/${productId}`)
        .then((p) => setMedia((list) => list.map((m) => {
          const now = m.type === 'video' && p.media.find((x) => x.id === m.id);
          return now ? { ...m, url: now.url, thumbUrl: now.thumbUrl, posterUrl: now.posterUrl, durationS: now.durationS, videoState: now.videoState } : m;
        })))
        .catch(() => undefined);
    }, 10_000);
    return () => clearInterval(timer);
  }, [productId, preparing]);

  const payload = (items = variants, list = media, main = mainId) => ({
    ...text,
    variants: items.map((v) => ({
      ...v,
      // Каким остаток был при открытии: не меняли — сервер его не тронет, даже если за это время вещь продалась
      stockWas: (items === variants ? product?.variants.find((x) => x.id && x.id === v.id)?.stock : v.stock) ?? null,
      weightG: Number(pack.weightG) || 0,
      lengthMm: Math.round(Number(pack.lengthMm) * 10) || 0,
      widthMm: Math.round(Number(pack.widthMm) * 10) || 0,
      heightMm: Math.round(Number(pack.heightMm) * 10) || 0,
      oldPrice: v.oldPrice || null,
      heightRange: v.heightRange || null,
    })),
    // Ещё не загруженное сервер пропустит, а записанное без ответа останется на своём месте
    media: { order: list.map((m) => serverId(m.id)), mainId: main && serverId(main), was: was.current },
    was: shown.current && { ...textOf(shown.current), variants: shown.current.variants },
  });

  /** saved — форма ушла на сервер целиком и была заблокирована: его ответ и есть то, что в ней введено */
  const apply = (p: Product, saved = false) => {
    was.current = { ...listed(p.media), uploaded: [] };
    const before = shown.current;
    shown.current = p;
    // Сохранённое в другой вкладке показываем, а введённое здесь и ещё не сохранённое остаётся
    setText((t) => (saved ? textOf(p) : rebaseText(textOf(before), t, textOf(p))));
    setPack((k) => (p.variants.length && (saved || samePack(k, packOf(before?.variants[0]))) ? packOf(p.variants[0]) : k));
    setProduct(p);
    setMedia((list) => [...p.media, ...list.filter((m) => isLocal(m.id) && !p.media.some((x) => x.id === serverId(m.id)))]);
    setMainId(p.media.find((m) => m.isMain)?.id ?? null);
    setVariants(saved || p.variants.length ? p.variants : variants);
  };

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      if (isApiError(e)) {
        setErrors(e.errors ?? {});
        const rest = Object.entries(e.errors ?? {}).filter(([k]) => !OWN_PLACE.test(k)).map(([, text]) => text);
        const marked = Object.keys(e.errors ?? {}).length > rest.length;
        setMessage({ tone: 'error', text: !e.errors ? e.message : [marked && 'Проверьте отмеченные поля', ...new Set(rest)].filter(Boolean).join('. ') || e.message });
      } else setMessage({ tone: 'error', text: 'Нет связи с сервером' });
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  /** Чего не хватает для модерации — говорим до сохранения, а не после: иначе на каждую попытку появлялся бы черновик */
  const missing = () =>
    [
      photos.length < MIN_PHOTOS && `нужно минимум ${MIN_PHOTOS} фото (сейчас ${photos.length})`,
      !variants.length && 'добавьте хотя бы один вариант с ценой и остатком',
      !text.description.trim() && 'добавьте описание',
    ].filter(Boolean);

  const save = (thenSubmit = false) =>
    run(thenSubmit ? 'submit' : 'save', async () => {
      setErrors({});
      const problems = thenSubmit ? missing() : [];
      if (problems.length) throw { status: 400, message: `Нельзя отправить на модерацию: ${problems.join('; ')}` };
      const isNew = !product;
      requestId.current ??= newId();
      let p = product ? await api<Product>(`/supplier/products/${product.id}`, payload(), 'PUT') : await api<Product>('/supplier/products', { ...payload(), requestId: requestId.current });
      if (isNew) {
        // Дальше форма правит этот товар: повторное нажатие не создаст второй, а обновление страницы его не потеряет
        shown.current = p;
        setProduct(p);
        setVariants(p.variants);
        if (alive.current) window.history.replaceState(null, '', `/supplier/products/${p.id}`);
      }
      const uploaded = await uploadLocal(p);
      if (uploaded) p = await api<Product>(`/supplier/products/${p.id}`, payload(p.variants, uploaded.list, uploaded.main), 'PUT');
      // Меняли ещё где-то: в соседней вкладке, у коллеги, в фиде. Ничего не пропало, но в форме сейчас станет иначе, чем было перед нажатием
      const moved = isNew || !shown.current ? [] : changedElsewhere(shown.current, { text, variants, media: uploaded?.list ?? media }, p);
      const elsewhere = moved.length ? `Пока карточка была открыта, в ней поменялись: ${moved.join(', ')}. Проверьте, всё ли верно.` : '';
      if (!isNew) apply(p, true);
      if (thenSubmit)
        p = await api<Product>(`/supplier/products/${p.id}/submit`, {}).catch((e) => {
          const said = isApiError(e) ? e : { status: 0, message: 'Сохранено, но связь с сервером оборвалась. Нажмите «Отправить на модерацию» ещё раз' };
          throw elsewhere ? { ...said, message: `${said.message.replace(/\.$/, '')}. ${elsewhere}` } : said;
        });
      if (isNew) {
        if (alive.current) router.replace(`/supplier/products/${p.id}?${thenSubmit ? 'submitted' : 'created'}=1`);
        return;
      }
      apply(p, true);
      const said = thenSubmit ? 'Отправлено на модерацию — обычно до 24 часов' : p.revision?.status === 'pending' ? 'Сохранено. Цены и остатки уже обновлены, правки текста и медиа — на модерации.' : 'Сохранено';
      setMessage({
        tone: 'success',
        text: elsewhere ? `${said.replace(/\.$/, '')}. ${elsewhere}` : said,
      });
    });

  /** Фото, выбранные до сохранения: каждое загруженное сразу заменяет своё место в списке — повтор продолжит со следующего */
  async function uploadLocal(p: Product) {
    const queue = media.filter((m) => isLocal(m.id));
    if (!queue.length) return null;
    let list = media;
    let main = mainId;
    for (const [n, m] of queue.entries()) {
      setProgress(`Загружаем ${m.type === 'video' ? 'видео' : 'фото'}: ${n + 1} из ${queue.length}`);
      const id = serverId(m.id);
      // В прошлый раз файл мог записаться, а ответ не дойти: он уже на сервере, второй раз не отправляем
      const now = p.media.some((x) => x.id === id) ? p : await sendFile(p.id, id, files.current.get(m.id)!, 'уберите или замените этот файл и сохраните ещё раз.');
      const added = now.media.find((x) => x.id === id);
      if (added) {
        files.current.delete(m.id);
        URL.revokeObjectURL(m.url);
        list = list.map((x) => (x.id === m.id ? { ...added, colorId: x.colorId } : x));
        if (main === m.id) main = id;
      }
      setMedia(list);
      setMainId(main);
    }
    return { list, main };
  }

  /** Файлов выбирают сразу несколько: без имени не понять, какой из них не подошёл */
  const sendFile = async (productId: string, id: string, file: File, hint = '') => {
    const form = new FormData();
    form.append('id', id);
    form.append('file', file);
    // До ответа: он может и не прийти, а файл — записаться. Тогда лишнее сервер уберёт при сохранении
    if (!was.current.uploaded.includes(id)) was.current.uploaded.push(id);
    try {
      return await api<Product>(`/supplier/products/${productId}/media`, form);
    } catch (e) {
      if (!isApiError(e)) throw e;
      // Сервер не ответил или вход истёк — файл ни при чём
      const own = [400, 413, 415].includes(e.status);
      const said = e.message.replace(/\.$/, '');
      throw { ...e, errors: undefined, message: own ? `«${file.name}»: ${said}.${hint && ` Остальное сохранено: ${hint}`}` : hint ? `${said}. Остальное сохранено — нажмите «Сохранить» ещё раз.` : e.message };
    }
  };

  const upload = (picked: File[]) =>
    run('upload', async () => {
      let list = media;
      let main = mainId;
      // Сервер не ответил: файл мог и записаться. Он и остальные выбранные ждут в форме, «Сохранить» разберётся по номерам
      let offline: string | null = null;
      for (const [n, original] of picked.entries()) {
        const video = isVideo(original);
        if (product && picked.length > 1) setProgress(`Загружаем ${video ? 'видео' : 'фото'}: ${n + 1} из ${picked.length}`);
        const file = video ? original : await preparePhoto(original, 3000);
        const max = video ? MAX_VIDEO_MB : MAX_PHOTO_MB;
        if (file.size > max * 1048576) throw { status: 400, message: `«${file.name}» больше ${max} МБ` };
        if (list.filter((m) => m.type === (video ? 'video' : 'photo')).length >= (video ? MAX_VIDEOS : MAX_PHOTOS)) throw { status: 400, message: video ? `Не больше ${MAX_VIDEOS} видео` : `Не больше ${MAX_PHOTOS} фото` };
        let added: Media[] | undefined;
        const id = newId();
        if (product && !offline) {
          // Новые медиа добавляем в конец текущего (несохранённого) порядка.
          added = await sendFile(product.id, id, file).then((p) => p.media.filter((m) => m.id === id), (e) => {
            if (isApiError(e) && e.status < 500) throw e;
            offline = isApiError(e) ? e.message.replace(/\.$/, '') : 'Нет связи с сервером';
            return undefined;
          });
        }
        if (!added) {
          const url = URL.createObjectURL(file);
          localUrls.current.push(url);
          files.current.set(`local-${id}`, file);
          // HEIC, который браузер не смог преобразовать, он и не покажет, видео — без постера: вместо картинки имя файла
          const shown = !video && !isHeic(file) && file.type !== '';
          added = [{ id: `local-${id}`, type: video ? 'video' : 'photo', url, thumbUrl: shown ? url : null, posterUrl: null, isMain: false, approved: false, durationS: null, name: file.name }];
        }
        list = [...list, ...added];
        if (!main && added[0]?.type === 'photo') main = added[0].id;
        setMedia(list);
        setMainId(main);
      }
      if (offline) throw { status: 0, message: `${offline}. Выбранное осталось в форме и загрузится, когда вы нажмёте «Сохранить»` };
    });

  const move = (targetId: string) => {
    const from = dragId.current;
    if (!from || from === targetId) return;
    const list = [...media];
    const a = list.findIndex((m) => m.id === from);
    const b = list.findIndex((m) => m.id === targetId);
    const [item] = list.splice(a, 1);
    list.splice(b, 0, item);
    setMedia(list);
  };

  const variantErrors = Object.entries(errors).filter(([k]) => k.startsWith('variants'));
  const colorName = (id: string) => dict.colors.find((c) => c.id === id)?.name ?? '—';
  const packText = pack.weightG && pack.lengthMm && pack.widthMm && pack.heightMm ? `${pack.weightG} г · ${pack.lengthMm}×${pack.widthMm}×${pack.heightMm} см` : null;
  const draftLike = !status || status === 'draft' || status === 'rejected';

  return (
    <>
      <Link href="/supplier/products" className={f.back}>
        ← К товарам
      </Link>
      <div className={f.eyebrowRow}>
        <div className="eyebrow">Каталог поставщика</div>
        {status && <Badge status={status}>{product?.takenDown ? 'Снят модератором' : undefined}</Badge>}
        {product?.revision?.status === 'pending' && <Badge status="revision" />}
      </div>
      <div className={s.head} style={{ alignItems: 'center' }}>
        {/* ТЗ §12 п.9: у существующего товара — «Редактирование товара» */}
        <h1>{product ? 'Редактирование товара' : 'Добавить товар'}</h1>
        <div className={s.actions}>
          <Button variant="outline" className={f.btnOutline} onClick={() => router.push('/supplier/products')}>
            Отмена
          </Button>
          {status === 'published' && (
            <Button variant="outline" className={f.btnOutline} disabled={!!busy} onClick={() => run('hide', async () => apply(await api<Product>(`/supplier/products/${product!.id}/hide`, {})))}>
              Снять с витрины
            </Button>
          )}
          {status === 'hidden' && (
            <Button variant="outline" className={f.btnOutline} disabled={!!busy} onClick={() => run('unhide', async () => apply(await api<Product>(`/supplier/products/${product!.id}/unhide`, {})))}>
              Вернуть на витрину
            </Button>
          )}
          {draftLike && (
            <Button variant="outline" className={f.btnOutline} disabled={!!busy} onClick={() => save(false)}>
              {busy === 'save' ? 'Сохраняем…' : 'Сохранить черновик'}
            </Button>
          )}
          {draftLike ? (
            <Button className={f.btnSolid} disabled={!!busy} onClick={() => save(true)}>
              {busy === 'submit' ? 'Отправляем…' : 'Отправить на модерацию'}
            </Button>
          ) : (
            <Button className={f.btnSolid} disabled={!!busy} onClick={() => save(false)}>
              {busy === 'save' ? 'Сохраняем…' : 'Сохранить'}
            </Button>
          )}
        </div>
      </div>

      <div className={f.stack}>
        {message && <Alert tone={message.tone}>{message.text}</Alert>}
        <p className={f.progress} role="status">
          {progress}
        </p>
        {status === 'rejected' && product?.rejectReason && <Alert tone="error">{product.takenDown ? 'Модератор снял товар с витрины' : 'Модерация отклонила товар'}: {product.rejectReason.replace(/\.$/, '')}. Исправьте и отправьте снова.</Alert>}
        {status === 'pending' && <div className={f.note}>Товар на модерации — обычно до 24 часов. Правки можно вносить, они попадут к модератору.</div>}
        {live && <div className={f.note}>⚠&nbsp; Правки названия, фото, видео и описания уйдут на модерацию; цены и остатки обновляются сразу.</div>}
        {product?.revision?.status === 'rejected' && <Alert tone="error">Последние правки отклонены: {product.revision.rejectReason}. На витрине прежняя версия.</Alert>}

        <div className={f.stack} inert={saving}>
          <section className={f.card}>
            <div className={f.grid3}>
              <label className={f.field}>
                <span className={f.label}>Название товара</span>
                <input className={f.input} value={text.title} onChange={(e) => setText({ ...text, title: e.target.value })} placeholder="Хирург" />
                {errors.title && <em>{errors.title}</em>}
              </label>
              <label className={f.field}>
                <span className={f.label}>Бренд</span>
                <span className={f.withAdd}>
                  <select className={`${f.input} ${text.brandId ? '' : f.placeholder}`} value={text.brandId} onChange={(e) => setText({ ...text, brandId: e.target.value })}>
                    <option value="">Выберите из списка</option>
                    {brands.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className={f.addBtn}
                    title="Добавить бренд"
                    aria-label="Добавить бренд"
                    onClick={() =>
                      run('brand', async () => {
                        const name = prompt('Название нового бренда')?.trim();
                        if (!name) return;
                        const b = await api<Dictionaries['brands'][number]>('/supplier/brands', { name });
                        setBrands([...brands, b].sort((x, y) => x.name.localeCompare(y.name)));
                        setText((t) => ({ ...t, brandId: b.id }));
                      })
                    }
                  >
                    +
                  </button>
                </span>
                {errors.brandId && <em>{errors.brandId}</em>}
              </label>
              <label className={f.field}>
                <span className={f.label}>Категория</span>
                <select className={`${f.input} ${text.categoryId ? '' : f.placeholder}`} value={text.categoryId} onChange={(e) => setText({ ...text, categoryId: e.target.value })}>
                  <option value="">Выберите из списка</option>
                  {categoryOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.parentId ? `— ${c.name}` : c.name}
                    </option>
                  ))}
                </select>
                {errors.categoryId && <em>{errors.categoryId}</em>}
              </label>
              <label className={f.field}>
                <span className={f.label}>Пол</span>
                <select className={f.input} value={text.gender} onChange={(e) => setText({ ...text, gender: e.target.value as Text['gender'] })}>
                  <option value="unisex">Унисекс</option>
                  <option value="female">Женский</option>
                  <option value="male">Мужской</option>
                </select>
              </label>
              <label className={f.field}>
                <span className={f.label}>Состав ткани</span>
                <input className={f.input} value={text.fabric} onChange={(e) => setText({ ...text, fabric: e.target.value })} placeholder="65% ПЭ · 35% хлопок" />
              </label>
              <label className={f.field}>
                <span className={f.label}>Обработка</span>
                <input className={f.input} value={text.treatment} onChange={(e) => setText({ ...text, treatment: e.target.value })} placeholder="Антибактериальная" />
              </label>
              <label className={f.field}>
                <span className={f.label}>Стирка</span>
                <input className={f.input} value={text.washing} onChange={(e) => setText({ ...text, washing: e.target.value })} placeholder="до 60° · 600+ циклов" />
              </label>
              <div className={`${f.field} ${f.span2}`}>
                <span className={f.label}>Специальности</span>
                <div className={f.chips}>
                  {text.specialtyIds.map((id) => (
                    <button key={id} type="button" className={f.chip} onClick={() => setText({ ...text, specialtyIds: text.specialtyIds.filter((x) => x !== id) })} title="Убрать" aria-label={`Убрать специальность «${specName.get(id)}»`}>
                      {specName.get(id)} <span aria-hidden>×</span>
                    </button>
                  ))}
                  <button type="button" className={f.addChip} onClick={() => setSpecOpen(true)}>
                    + добавить
                  </button>
                </div>
              </div>
              {/* Премиум-коллекция: товар участвует в премиальном подборе /premium; у опубликованного — через модерацию */}
              <label className={`${f.field} ${f.span2}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
                <input type="checkbox" checked={text.premium} onChange={(e) => setText({ ...text, premium: e.target.checked })} style={{ width: 18, height: 18, accentColor: 'var(--c-primary)' }} />
                <span>
                  <span className={f.label}>Премиум-коллекция</span>
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--c-text-muted)' }}>Товар попадёт в премиальный подбор капсулы; в каталоге он продаётся как обычно.</span>
                </span>
              </label>
            </div>
            <label className={`${f.field} ${f.descr}`}>
              <span className={f.label}>Описание</span>
              <textarea className={f.textarea} rows={3} value={text.description} onChange={(e) => setText({ ...text, description: e.target.value })} placeholder="Добавьте краткое описание товара." />
              {errors.description && <em>{errors.description}</em>}
            </label>
          </section>

          <div className={f.cols}>
            <section className={f.box}>
              <div className={f.boxHead}>
                <span className={f.boxTitle}>
                  Фото<span> · {photos.length}</span>
                </span>
                <span className={f.boxHint}>
                  мин. {MIN_PHOTOS}, нейтральный фон, до {MAX_PHOTO_MB} МБ
                </span>
              </div>
              <MediaGrid
                live={live}
                items={photos}
                mainId={mainId}
                disabled={!!busy}
                onMain={setMainId}
                onRemove={(id) => {
                  setMedia(media.filter((m) => m.id !== id));
                  if (mainId === id) setMainId(photos.find((p) => p.id !== id)?.id ?? null);
                }}
                onDragStart={(id) => (dragId.current = id)}
                onDrop={move}
                addLabel="+ Фото"
                accept={PHOTO_ACCEPT}
                canAdd={photos.length < MAX_PHOTOS}
                onFiles={upload}
                busy={busy === 'upload'}
                colors={[...new Set(variants.map((v) => v.colorId))].map((id) => dict.colors.find((c) => c.id === id)).filter((c): c is (typeof dict.colors)[number] => !!c)}
                onColor={async (mediaId, colorId) => {
                  if (!product || isLocal(mediaId)) return;
                  try {
                    const p = await api<Product>(`/supplier/products/${product.id}/media/${mediaId}/color`, { colorId }, 'PUT');
                    setMedia(media.map((m) => ({ ...m, colorId: p.media.find((x) => x.id === m.id)?.colorId ?? m.colorId })));
                  } catch (e) {
                    setMessage({ tone: 'error', text: isApiError(e) ? e.message : 'Не удалось сохранить цвет фото' });
                  }
                }}
              />
              {!product && photos.length > 0 && <p className={f.boxHint}>Фото загрузятся вместе с товаром — по кнопке «Сохранить черновик» или «Отправить на модерацию».</p>}
              {variants.some((v) => v.colorId !== variants[0]?.colorId) && (
                <p className={f.boxHint}>
                  Укажите цвет у фото — покупатель увидит снимки выбранного цвета. Фото «для всех цветов» показываются, если своих нет. Сохранённые цвета вариантов — после «Сохранить».
                </p>
              )}
            </section>
            <section className={f.box}>
              <div className={f.boxHead}>
                <span className={f.boxTitle}>
                  Видео<span> · {videos.length}</span>
                </span>
                <span className={f.boxHint}>
                  mp4 или mov, до {MAX_VIDEO_MB} МБ, до {MAX_VIDEO_SECONDS} секунд
                </span>
              </div>
              <MediaGrid
                live={live}
                items={videos}
                mainId={null}
                disabled={!!busy}
                onRemove={(id) => setMedia(media.filter((m) => m.id !== id))}
                onDragStart={(id) => (dragId.current = id)}
                onDrop={move}
                addLabel="+ Видео"
                accept={VIDEO_ACCEPT}
                canAdd={videos.length < MAX_VIDEOS}
                onFiles={upload}
                busy={busy === 'upload'}
              />
              <p className={f.boxHint} role="status">
                {[
                  preparing && 'Готовим видео, чтобы оно открывалось на любом телефоне. Обычно это занимает несколько минут — товар можно сохранять и отправлять на модерацию.',
                  videos.some((m) => m.videoState === 'failed') && 'Видео не удалось обработать, покупатели его не видят. Уберите его и загрузите другой файл.',
                ].filter(Boolean).join(' ')}
              </p>
            </section>
          </div>

          <div className={f.cols}>
            <section className={f.box} style={{ gap: 16 }}>
              <div className={f.boxHead} style={{ alignItems: 'center' }}>
                <span className={f.boxTitle}>
                  Варианты<span> · {variants.length}</span>
                </span>
                <button type="button" className={f.linkBtn} onClick={() => setEditing('new')}>
                  + Добавить вариант
                </button>
              </div>
              <div className={f.vscroll}>
                <table className={f.vtable}>
                  <colgroup>
                    <col style={{ width: '19%' }} />
                    <col style={{ width: '17%' }} />
                    <col style={{ width: '13%' }} />
                    <col style={{ width: '15%' }} />
                    <col style={{ width: '14%' }} />
                    <col style={{ width: '22%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th scope="col">Размер-рост</th>
                      <th scope="col">Цвет</th>
                      <th scope="col">Цена, ₽</th>
                      <th scope="col">Старая, ₽</th>
                      <th scope="col">Ост., шт</th>
                      <th scope="col">SKU</th>
                    </tr>
                  </thead>
                  <tbody>
                    {variants.map((v, i) => (
                      <tr key={v.id ?? `new-${i}`}>
                        <td>
                          <button type="button" className={f.vEdit} onClick={() => setEditing(i)}>
                            {v.size}
                            {v.heightRange ? ` · ${v.heightRange}` : ''}
                          </button>
                        </td>
                        <td title={colorName(v.colorId)}>{colorName(v.colorId)}</td>
                        <td className={f.vPrice}>{v.price ? v.price.toLocaleString('ru-RU') : '—'}</td>
                        <td className={v.oldPrice ? f.vOld : undefined}>{v.oldPrice ? v.oldPrice.toLocaleString('ru-RU') : '—'}</td>
                        <td className={v.stock - (v.reserved ?? 0) <= 2 ? f.vLow : f.vOk}>
                          {v.stock}
                          {!!v.reserved && <small className={f.vNote}>{v.reserved} в заказах</small>}
                          {v.refusedStock != null && v.stock === 0 && <small className={f.vNote}>был отказ</small>}
                        </td>
                        <td title={v.sku}>{v.sku || '—'}</td>
                      </tr>
                    ))}
                    {!variants.length && (
                      <tr>
                        <td colSpan={6} className={f.vEmpty} />
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className={f.pack}>{packText ? `Вес и габариты для СДЭК: ${packText}` : 'Вес и габариты для СДЭК — укажите при создании варианта.'}</div>
              {variantErrors.length > 0 && (
                <ul className={f.errors}>
                  {variantErrors.map(([k, msg]) => (
                    <li key={k}>{describeVariantError(k, msg)}</li>
                  ))}
                </ul>
              )}
            </section>

            <div className={f.colStack}>
              {product && (status === 'published' || status === 'pending') && <ProductPromotions productId={product.id} />}
              <section className={`${f.box} ${f.boxSm}`}>
                <span className={f.boxTitle}>Источник данных</span>
                <div className={f.source}>
                  <span className={f.sourceIcon}>
                    <img src="/design/icons/sup-source.svg" alt="" width={16} height={16} />
                  </span>
                  <p>
                    {!product
                      ? 'Товар создаётся вручную — источник зафиксируется при сохранении.'
                      : product.source === 'manual'
                        ? `Создан вручную ${new Date(product.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' })} (МСК)`
                        : `Создан из ${product.source === 'yml' ? 'YML-фида' : 'файла импорта'} (артикул модели ${product.externalId}) · остатки и цены обновляются при каждом импорте`}
                    {product?.manualOverride && ' · медиа и описание отредактированы вручную и защищены от перезаписи (manual_override)'}
                  </p>
                </div>
              </section>
              {product && draftLike && status !== undefined && (
                <div>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      confirm('Удалить черновик без возможности восстановления?') &&
                      run('delete', async () => {
                        await api(`/supplier/products/${product.id}`, undefined, 'DELETE');
                        router.replace('/supplier/products');
                      })
                    }
                  >
                    Удалить черновик
                  </Button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {editing !== null && (
        <VariantModal
          productTitle={text.title}
          initial={editing === 'new' ? { ...emptyVariant(variants.at(-1)?.colorId ?? dict.colors[0]?.id ?? ''), price: variants.at(-1)?.price ?? 0, oldPrice: variants.at(-1)?.oldPrice ?? null } : variants[editing]}
          isNew={editing === 'new'}
          colors={dict.colors}
          sizing={{ ...sizeKind(dict.categories.find((c) => c.id === text.categoryId)?.slot, text.title, product?.variants.map((v) => v.size)), chart: brands.find((b) => b.id === text.brandId)?.clothes ?? null }}
          pack={pack}
          onClose={() => setEditing(null)}
          onDelete={() => {
            if (typeof editing === 'number') setVariants(variants.filter((_, j) => j !== editing));
            setEditing(null);
          }}
          onSave={(v, p) => {
            setVariants(editing === 'new' ? [...variants, { ...v, key: newId() }] : variants.map((x, j) => (j === editing ? v : x)));
            setPack(p);
            setEditing(null);
          }}
        />
      )}

      {specOpen && (
        <Drawer eyebrow="Товар" title="Специальности" onClose={() => setSpecOpen(false)}>
          <p className={s.muted}>Для каких специальностей подходит товар — от этого зависит попадание в капсулы.</p>
          {dict.specialtyGroups.map((g) => (
            <fieldset key={g.id} className={f.specGroup}>
              <legend>{g.name}</legend>
              {g.specialties.map((sp) => (
                <label key={sp.id} className={f.specItem}>
                  <input
                    type="checkbox"
                    checked={text.specialtyIds.includes(sp.id)}
                    onChange={(e) => setText((t) => ({ ...t, specialtyIds: e.target.checked ? [...t.specialtyIds, sp.id] : t.specialtyIds.filter((x) => x !== sp.id) }))}
                  />
                  {sp.name}
                </label>
              ))}
            </fieldset>
          ))}
          <Button block onClick={() => setSpecOpen(false)}>
            Готово
          </Button>
        </Drawer>
      )}
    </>
  );
}

/** crypto.randomUUID недоступен на http (локальная сеть, старый Safari) */
function newId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('');
}

function describeVariantError(key: string, msg: string) {
  const m = key.match(/^variants\.(\d+)\.(\w+)/);
  return m ? `Вариант ${Number(m[1]) + 1}: ${msg}` : msg;
}

/**
 * Окно варианта (кадр new-variant): размер и ростовка, цвет, цены, остаток, SKU, упаковка для СДЭК.
 * Упаковка общая для всех вариантов товара — как и раньше, она применяется ко всем при сохранении товара.
 * Изменения попадают в форму; на сервер — по кнопке «Сохранить» товара.
 */
function VariantModal(props: {
  productTitle: string; initial: Variant; isNew: boolean; colors: Dictionaries['colors']; sizing: SizeOptions; pack: Pack;
  onClose: () => void; onDelete: () => void; onSave: (v: Variant, pack: Pack) => void;
}) {
  const [v, setV] = useState<Variant>(props.initial);
  const [dims, setDims] = useState(() => (props.pack.lengthMm ? [props.pack.lengthMm, props.pack.widthMm, props.pack.heightMm].join('×') : ''));
  const [weight, setWeight] = useState(props.pack.weightG);
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<Variant>) => setV((x) => ({ ...x, ...patch }));
  // Что увидит покупатель: «48» и «рост 170» на витрине — L и 170–176. Тот же расчёт делает сервер
  const changed = props.isNew || v.size !== props.initial.size || (v.heightRange ?? '') !== (props.initial.heightRange ?? '');
  const known = v.size.trim() ? normalizeVariant(v.size, v.heightRange, props.sizing) : null;
  const sizeHint = !known
    ? null
    : 'error' in known
      ? known.error === 'height'
        ? 'Рост не понят. Подойдут 170–176 или «рост 170»'
        : `Такого размера нет в справочнике. ${sizeExample(props.sizing)}`
      : known.supplierSize
        ? `На сайте: ${[known.size, known.heightRange].filter(Boolean).join(' · ')}`
        : v.supplierSize && !changed
          ? `У вас: ${v.supplierSize}`
          : null;
  const reserved = v.reserved ?? 0;

  const submit = () => {
    const parts = dims.trim() ? dims.split(/\s*[x×х*]\s*/i).map((n) => n.replace(',', '.').trim()) : [];
    if (!v.size.trim()) return setErr('Укажите размер');
    if (known && 'error' in known && changed) return setErr(sizeHint!);
    if (!v.sku.trim()) return setErr('Укажите SKU');
    if (!(v.price > 0)) return setErr('Укажите цену');
    if (parts.length && (parts.length !== 3 || parts.some((n) => !(Number(n) > 0)))) return setErr('Размер посылки — три числа через «×», например 30×25×5');
    props.onSave(
      { ...v, size: v.size.trim(), sku: v.sku.trim() },
      parts.length ? { weightG: weight, lengthMm: parts[0], widthMm: parts[1], heightMm: parts[2] } : { ...props.pack, weightG: weight },
    );
  };

  return (
    <Modal eyebrow={props.productTitle || 'Новый товар'} title={props.isNew ? 'Добавить вариант' : 'Изменить вариант'} onClose={props.onClose}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <datalist id="sizes">
          {SIZES.map((x) => (
            <option key={x} value={x} />
          ))}
        </datalist>
        <div className={`${f.grid2} ${f.modalGrid}`}>
          <div className={f.field}>
            <span className={f.label}>Размер-рост</span>
            <span className={f.pair}>
              <input className={f.input} list="sizes" value={v.size} onChange={(e) => set({ size: e.target.value })} aria-label="Размер" placeholder="M или 48" autoFocus />
              <select className={f.input} value={v.heightRange ?? ''} onChange={(e) => set({ heightRange: e.target.value || null })} aria-label="Ростовка">
                <option value="">без роста</option>
                {[...new Set([...HEIGHT_RANGES, ...(props.initial.heightRange ? [props.initial.heightRange] : [])])].map((h) => (
                  <option key={h}>{h}</option>
                ))}
              </select>
            </span>
            <span className={f.hint} role="status">{sizeHint}</span>
          </div>
          <label className={f.field}>
            <span className={f.label}>Цвет</span>
            <select className={f.input} value={v.colorId} onChange={(e) => set({ colorId: e.target.value })}>
              {props.colors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className={f.field}>
            <span className={f.label}>Цена, ₽</span>
            <input className={f.input} type="number" min={0} inputMode="numeric" value={v.price || ''} onChange={(e) => set({ price: Number(e.target.value) })} placeholder="4590" />
          </label>
          <label className={f.field}>
            <span className={f.label}>Старая цена, ₽</span>
            <input className={f.input} type="number" min={0} inputMode="numeric" value={v.oldPrice ?? ''} onChange={(e) => set({ oldPrice: e.target.value ? Number(e.target.value) : null })} placeholder="5290" />
          </label>
          <label className={f.field}>
            <span className={f.label}>Остаток, шт</span>
            <input className={f.input} type="number" min={0} inputMode="numeric" value={v.stock} onChange={(e) => set({ stock: Number(e.target.value) })} />
            <span className={f.hint}>
              {v.refusedStock != null && v.stock === 0
                ? 'Вы отказали по этой вещи: «нет в наличии». Впишите, сколько есть на самом деле.'
                : reserved
                  ? `${reserved} ${plural(reserved, 'вещь', 'вещи', 'вещей')} в открытых заказах, к продаже ${Math.max(0, v.stock - reserved)}. Считайте всё, что лежит на складе.`
                  : 'Всё, что лежит на складе'}
            </span>
          </label>
          <label className={f.field}>
            <span className={f.label}>SKU</span>
            <input className={f.input} value={v.sku} onChange={(e) => set({ sku: e.target.value })} placeholder="MT-1101-TL-M" />
          </label>
          <label className={f.field}>
            <span className={f.label}>Размер посылки, Д×Ш×В см</span>
            <input className={f.input} value={dims} onChange={(e) => setDims(e.target.value)} placeholder="30×25×5" />
          </label>
          <label className={f.field}>
            <span className={f.label}>Вес посылки, г</span>
            <input className={f.input} type="number" min={1} inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} placeholder="600" />
          </label>
        </div>
        {err && <Alert tone="error">{err}</Alert>}
        <div className={f.modalActions}>
          <Button type="button" variant="outline" className={f.btnOutline} onClick={props.onClose}>
            Отмена
          </Button>
          {!props.isNew && !reserved && (
            <Button type="button" variant="outline" className={f.btnOutline} onClick={props.onDelete}>
              Удалить вариант
            </Button>
          )}
          <Button type="submit" className={f.btnSolid}>
            Сохранить
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Вместо кадра, пока его нет */
const VIDEO_TEXT = { processing: 'Готовим видео…', ready: 'Готовим постер…', failed: 'Не удалось обработать' };

function MediaGrid(props: {
  live: boolean;
  items: Media[]; mainId: string | null; disabled: boolean; onMain?: (id: string) => void; onRemove: (id: string) => void;
  onDragStart: (id: string) => void; onDrop: (id: string) => void; addLabel: string; accept: string; canAdd: boolean; onFiles: (list: File[]) => void; busy: boolean;
  colors?: { id: string; name: string; hex: string }[]; onColor?: (mediaId: string, colorId: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className={f.media}>
      {props.items.map((m) => (
        <div key={m.id} className={f.mediaCell}>
          <div
            className={`${f.tileMedia} ${m.id === props.mainId ? f.main : ''}`}
            draggable={!props.disabled}
            onDragStart={() => props.onDragStart(m.id)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => !props.disabled && props.onDrop(m.id)}
            onClick={() => !props.disabled && props.onMain?.(m.id)}
            title={[m.name, props.onMain ? 'Нажмите, чтобы сделать главным; перетащите, чтобы изменить порядок' : 'Перетащите, чтобы изменить порядок'].filter(Boolean).join('. ')}
          >
            {m.thumbUrl && m.videoState !== 'failed' ? <img src={m.thumbUrl} alt="" /> : <span className={f.processing}>{m.name ?? (m.type === 'video' ? VIDEO_TEXT[m.videoState ?? 'ready'] : '')}</span>}
            {m.type === 'video' && <span className={f.play}>▶ {m.durationS ? `${Math.round(m.durationS)} с` : ''}</span>}
            {m.id === props.mainId && <span className={f.mainTag}>Главное</span>}
            {props.live && !m.approved && <span className={f.pendingTag}>на модерации</span>}
            <button
              type="button"
              className={f.removeMedia}
              disabled={props.disabled}
              onClick={(e) => {
                e.stopPropagation();
                props.onRemove(m.id);
              }}
              aria-label={m.type === 'video' ? 'Убрать видео' : 'Убрать фото'}
            >
              <img src="/design/icons/circle-x.svg" alt="" width={36} height={36} />
            </button>
          </div>
          {props.onColor && props.colors && props.colors.length > 1 && !isLocal(m.id) && (
            <select className={f.mediaColor} value={m.colorId ?? ''} disabled={props.disabled} onChange={(e) => props.onColor!(m.id, e.target.value || null)} aria-label="Цвет на фото">
              <option value="">Все цвета</option>
              {props.colors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
        </div>
      ))}
      {props.canAdd && (
        <button type="button" className={f.addMedia} disabled={props.disabled || props.busy} onClick={() => input.current?.click()}>
          {props.busy ? 'Загружаем…' : props.addLabel}
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept={props.accept}
        multiple
        hidden
        onChange={(e) => {
          const list = [...(e.target.files ?? [])];
          if (list.length) props.onFiles(list);
          e.target.value = '';
        }}
      />
    </div>
  );
}
