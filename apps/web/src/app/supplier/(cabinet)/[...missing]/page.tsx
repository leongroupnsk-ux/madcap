import { notFound } from 'next/navigation';

/** Адрес, которому не отвечает ни одна страница кабинета: без этого файла вместо своей 404 с меню открылась бы витринная */
export default function MissingPage() {
  notFound();
}
