import type { SupplierStatusId } from '@aesculap/shared';

export type Dictionaries = {
  categories: { id: string; name: string; slug: string; parentId: string | null; slot: string | null }[];
  colors: { id: string; name: string; hex: string }[];
  specialtyGroups: { id: string; name: string; specialties: { id: string; name: string }[] }[];
  /** clothes — своя таблица размеров бренда */
  brands: { id: string; name: string; slug: string; clothes?: { columns: string[]; rows: string[][] } }[];
};

export type SupplierMe = {
  user: { id: string; email: string; totpEnabled: boolean };
  role: 'owner' | 'catalog' | 'warehouse';
  supplier: {
    id: string; legalName: string; inn: string; kpp: string; contact: { name: string; phone: string; email: string }; vatCode: number; status: SupplierStatusId; /** Почему продажи приостановлены */ statusReason: string | null; payoutStatus: 'not_connected' | 'in_review' | 'active';
    commissionBp: number; description: string; warehouseAddress: string; returnAddress: string; cdekCityCode: number | null; shipDays: number; cdekShipmentPoint?: string; ymlFeedUrl: string | null;
  };
};

export type Media = { id: string; type: 'photo' | 'video'; url: string; thumbUrl: string | null; posterUrl: string | null; isMain: boolean; approved: boolean; durationS: number | null; /** Готовность ролика; null — фото или ролик, загруженный до проверки */ videoState?: 'processing' | 'ready' | 'failed' | null; colorId?: string | null; /** Файл ещё не загружен: показываем имя */ name?: string };

export type Variant = {
  id?: string;
  /** Номер нового варианта, который придумала форма */
  key?: string;
  sku: string; size: string; heightRange: string | null; colorId: string; price: number; oldPrice: number | null;
  /** Сколько вещей у поставщика, включая проданные, но не отгруженные */
  stock: number; weightG: number | null; lengthMm: number | null; widthMm: number | null; heightMm: number | null;
  /** В открытых заказах; к продаже — available */
  reserved?: number; available?: number;
  /** Остаток, по которому поставщик отказал «нет в наличии» */
  refusedStock?: number | null;
  /** Размер и рост, как их пишет поставщик */
  supplierSize?: string | null;
};

export type Product = {
  id: string; slug: string; title: string; brandId: string; categoryId: string; gender: 'female' | 'male' | 'unisex';
  fabric: string; treatment: string; washing: string; description: string; specialtyIds: string[]; premium: boolean;
  moderationStatus: 'draft' | 'pending' | 'published' | 'rejected' | 'hidden'; rejectReason: string | null;
  /** Отклонён после публикации: товар сняли с витрины */
  takenDown: boolean;
  source: 'manual' | 'file' | 'yml'; manualOverride: boolean; externalId: string | null; createdAt: string; updatedAt: string;
  revision: { id: string; status: 'pending' | 'rejected'; rejectReason: string | null; createdAt: string } | null;
  variants: Variant[]; media: Media[];
};

export type MappingKind = 'category' | 'color' | 'size' | 'height';
/** Соответствие значения поставщика справочнику площадки */
/** Чей размер: «38» у обуви и у халата — разные размеры; пусто — одежда */
export type SizeOf = 'shoes' | 'accessory' | 'kids' | null;
export type Mapping = { id: string; kind: MappingKind; of: SizeOf; key: string; label: string; skip: boolean; categoryId: string | null; colorId: string | null; value: string | null; target: string | null; hex: string | null };

export type ImportJob = {
  id: string; source: 'file' | 'yml'; fileName: string | null; status: 'queued' | 'checking' | 'checked' | 'applying' | 'applied' | 'failed';
  totalRows: number; newProducts: number; updates: number; errorRows: number; failReason: string | null;
  warningRows: number; skippedRows: number; photoErrors: number;
  /** Фид на паузе: в нём нет большой части товаров (missing) или под прежними SKU другие товары (replaced) */
  holdReason: string | null;
  holdKind: 'missing' | 'replaced' | null;
  createdAt: string; checkedAt: string | null; appliedAt: string | null; errors: { row: number; field: string; label: string; message: string }[];
  /** Только у открытого импорта */
  summary?: { level: 'error' | 'warning'; field: string; label: string; message: string; count: number; rows: number[] }[];
  unknown?: { kind: MappingKind; of?: SizeOf; key: string; label: string; count: number; example?: string }[];
};
