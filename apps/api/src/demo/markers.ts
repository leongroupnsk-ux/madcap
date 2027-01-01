/**
 * По этим признакам prisma/demo.ts создаёт демо-данные, а demo-clean.ts находит их, чтобы удалить. Список один на двоих:
 * иначе новое демо-имя однажды осталось бы на боевом сайте.
 */
export const DEMO_SUPPLIERS = {
  msk: { inn: '7710000008', legalName: 'ООО «МедТекс» (демо)', yookassaAccountId: 'demo-medteks' },
  spb: { inn: '7810000002', legalName: 'ООО «Форма+» (демо)', yookassaAccountId: 'demo-formaplus' },
};

export const DEMO_ADMIN = 'demo.admin@example.ru';
export const DEMO_STAFF = { msk: 'demo.msk@example.ru', spb: 'demo.spb@example.ru' };
export const demoBuyer = (n: number) => `demo.buyer${n}@example.ru`;
export const DEMO_EMAILS = [DEMO_ADMIN, ...Object.values(DEMO_STAFF), ...[1, 2, 3, 4, 5].map(demoBuyer)];

/** Бренды демо-каталога. Настоящий товар такого же бренда оставляет бренд на месте */
export const DEMO_BRANDS = ['МедТекс', 'Форма+', 'ПрофиМед', 'Аврора Мед', 'LITTO', 'ART MED', 'AVEMED'];

export const DEMO_PROMOTIONS = {
  running: { slug: 'nedelya-hirurga-demo', name: 'Неделя хирурга' },
  applying: { slug: 'osenniy-stomatolog-demo', name: 'Осенний стоматолог' },
};

/** Материалы редакции: у них нет поставщика, вместе с ним они не удалятся */
export const DEMO_EDITORIAL_SLUGS = ['uhod-za-formoy-stirka-pri-60-demo'];
