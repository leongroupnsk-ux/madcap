/**
 * Справочники из прототипа Figma. Идемпотентно: повторный запуск обновляет, а не дублирует.
 * Списки подспециальностей — стартовые, правятся в админке (E1-10). Место раздела и состав капсулы пишем только новым
 * записям: их владелец настраивает сам, и повторный запуск не должен возвращать всё назад.
 */
import { PrismaClient } from '@prisma/client';
import { CAPSULE_PLACES } from '@aesculap/shared';
import { CATEGORIES, COLORS, SPECIALTIES, WITH_HEADWEAR } from './dictionaries';

const prisma = new PrismaClient();

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[ё]/g, 'е')
    .replace(/[а-я]/g, (c) => 'a b v g d e zh z i y k l m n o p r s t u f h ts ch sh sch  y  e yu ya'.split(' ')['абвгдежзийклмнопрстуфхцчшщъыьэюя'.indexOf(c)] ?? '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

async function main() {
  let pos = 0;
  for (const c of CATEGORIES) {
    const parent = await prisma.category.upsert({
      where: { slug: slug(c.name) },
      update: { name: c.name, position: pos },
      create: { name: c.name, slug: slug(c.name), slot: c.slot, position: pos },
    });
    pos += 1;
    for (const [i, child] of (c.children ?? []).entries()) {
      await prisma.category.upsert({
        where: { slug: slug(child.name) },
        update: { name: child.name, parentId: parent.id, position: i },
        create: { name: child.name, slug: slug(child.name), parentId: parent.id, slot: child.slot, position: i },
      });
    }
  }

  for (const [name, hex, colorFamily] of COLORS) {
    await prisma.color.upsert({ where: { name }, update: { hex, colorFamily }, create: { name, hex, colorFamily } });
  }

  let g = 0;
  for (const [groupName, names] of Object.entries(SPECIALTIES)) {
    const group = await prisma.specialtyGroup.upsert({
      where: { name: groupName },
      update: { position: g },
      create: { name: groupName, position: g },
    });
    g += 1;
    for (const [i, name] of names.entries()) {
      await prisma.specialty.upsert({
        where: { slug: slug(name) },
        update: { name, groupId: group.id, position: i },
        create: { name, slug: slug(name), groupId: group.id, position: i, ...(WITH_HEADWEAR.includes(name) ? { rules: { slots: [...CAPSULE_PLACES] } } : {}) },
      });
    }
  }

  const counts = await Promise.all([prisma.category.count(), prisma.color.count(), prisma.specialty.count()]);
  console.log(`Категорий: ${counts[0]}, цветов: ${counts[1]}, специальностей: ${counts[2]}`);
}

main().finally(() => prisma.$disconnect());
