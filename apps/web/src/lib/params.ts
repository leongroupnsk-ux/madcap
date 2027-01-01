/** Параметры адреса страницы. Повторённый (?next=a&next=b) Next.js отдаёт списком */
export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Одно значение параметра: из повторённого берём первое, как и API */
export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
