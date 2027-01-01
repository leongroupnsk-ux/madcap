/** Значение справочника из адреса. Незнакомое — как будто параметра нет: список без фильтра, а не ошибка базы */
export const known = <T extends string>(values: Record<string, T>, v: string | undefined): T | undefined => Object.values(values).find((x) => x === v);
