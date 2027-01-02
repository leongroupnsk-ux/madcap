# Выкладка и эксплуатация

## Сервер

- VPS в РФ (ТЗ §11: БД и хранилища — на серверах в РФ): от 4 vCPU, 8 ГБ RAM, 80 ГБ SSD. По нагрузочному тесту сайта целиком (docs/LOAD.md) такой сервер должен держать целевые 200 одновременных посетителей с запасом, ожидаемый предел — 250–350. Проверить прогоном на сервере перед пилотом.
- Ubuntu 24.04 или 26.04. Docker, файрвол, SSH только по ключу, fail2ban, обновления безопасности, подкачку, cron бэкапа и проверки диска ставит `ops/setup-server.sh` (ниже, «Боевой сервер с нуля»). Открыты только SSH, 80 и 443.
- DNS: A-запись домена и `www` на IP сервера.

## Боевой сервер с нуля

Порядок для боевого сервера (или нового демо-стенда). Шаги 1–4 и 6 — один раз, примерно час работы. Ключи и данные, которые нужны от владельца, — в разделе «Внешние сервисы».

1. **Сервер.** VPS в РФ, 4 vCPU / 8 ГБ / 80 ГБ, Ubuntu 24.04. При создании добавить свой SSH-ключ (или сразу после: `ssh-copy-id root@<IP>`). Пароль root больше не понадобится.
2. **Подготовка.** С машины разработчика:
   ```bash
   scp ops/setup-server.sh root@<IP>: && ssh root@<IP> 'SSH_PORT=22 bash setup-server.sh'
   ```
   `SSH_PORT=<другой>` переносит SSH на нестандартный порт, это меньше подбора паролей. Порт 22 остаётся открытым, пока не проверен вход по новому, потом закрывается повторным запуском с `CLOSE_PORT_22=1`. На Timeweb для их агента мониторинга нужен `EXTRA_PORTS=10050`. Запуск без SSH-ключа на сервере скрипт отклоняет, чтобы после отключения паролей не потерять доступ.
3. **Хост в `~/.ssh/config`** на машине разработчика, например `aesculap-live` (`HostName <IP>`, `User root`, `Port`). Хост `aesculap-prod` — это демо-стенд, `ops/deploy.sh` без аргумента выкладывает на него.
4. **DNS.** A-записи домена и `www` на IP сервера. Сертификат Caddy выпустит сам при первом запуске, но только когда записи разошлись.
5. **Настройки** — на сервере:
   ```bash
   mkdir -p /srv/aesculap && cd /srv/aesculap
   # .env.production — по образцу .env.production.example из репозитория; пароль базы: openssl rand -hex 24
   nano .env.production && chmod 600 .env.production
   # ключи хранилища для бэкапа — по образцу ops/backup.env.example (файл уже создан, права 600)
   nano /etc/aesculap/backup.env
   ```
6. **Выкладка** с машины разработчика: `ops/deploy.sh aesculap-live`. Затем на сервере проверка настроек, справочники и администратор:
   ```bash
   cd /srv/aesculap && ops/check-env.sh             # ошибки — что не заполнено или осталось от демо (значения не печатаются)
   docker compose -f docker-compose.prod.yml exec api npx tsx prisma/seed.ts
   docker compose -f docker-compose.prod.yml exec api npx tsx scripts/create-admin.ts admin@домен
   ```
   API сам не стартует без боевых ключей оплаты, доставки и почты (`docker compose logs api`). `check-env.sh` показывает то же заранее, а также домен, пароль базы, реквизиты оператора и бэкап.
7. **Проверка служебных сообщений и бэкапа:**
   ```bash
   ops/notify.sh "Проверка: сообщения с сервера доходят"          # приходит в ALERT_TELEGRAM_CHAT_ID
   ops/backup-cron.sh                                             # дамп и копия в хранилище; при ошибке — сообщение
   cd /srv/aesculap && PG_EXEC="docker compose -f docker-compose.prod.yml --env-file .env.production exec -T postgres" \
     DATABASE_URL=postgresql://aesculap@/aesculap ADMIN_URL=postgresql://aesculap@/postgres BACKUP_DIR=/var/backups/aesculap \
     ops/restore-check.sh                                         # восстановление последнего дампа во временную базу
   ```
8. **Внешний пинг** (раздел «Мониторинг») и чек-лист «Перед запуском».

## Первый запуск (вручную)

```bash
git clone <репозиторий> /srv/aesculap && cd /srv/aesculap
cp .env.production.example .env.production && chmod 600 .env.production   # заполнить ключи
docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build
docker compose -f docker-compose.prod.yml exec api npx tsx prisma/seed.ts          # справочники
docker compose -f docker-compose.prod.yml exec api npx tsx scripts/create-admin.ts admin@домен
```

Владельцу (и ролям, отмеченным в «Сотрудники и настройки» → «Настройки платформы» → «Безопасность») вход в админку разрешён только с 2FA: после первого входа по паролю админка открывает лишь страницу «Профиль и безопасность», пока не подключено приложение-аутентификатор. Потерян телефон с кодами — сброс 2FA и всех сессий пользователя (запись `auth.2fa.reset` в журнале действий), после чего он входит по паролю и настраивает 2FA заново:

```bash
docker compose -f docker-compose.prod.yml exec api npx tsx scripts/reset-2fa.ts admin@домен
```

`pnpm db:demo` выключает обязательную 2FA только на локальной машине разработки (NODE_ENV≠production). На серверах, включая демо-стенд, правило действует всегда: демо-админу `demo.admin@example.ru` там тоже нужна 2FA.

Prisma CLI настраивается `apps/api/prisma.config.ts` (схема, миграции, seed); `.env` он читает сам через dotenv, в контейнере `DATABASE_URL` берётся из окружения.

API не стартует, если в продакшене остались заглушки оплаты, почты или доставки, `WEB_ORIGIN` не https или нет адреса поддержки (`SUPPORT_EMAIL` или `OPERATOR_EMAIL`) — список проблем печатается в лог (`docker compose logs api`). Для демо-стенда без ключей — `ALLOW_TEST_PROVIDERS=1` в `.env.production`.

## Внешние сервисы

| Сервис | Что настроить |
| --- | --- |
| ЮKassa | HTTP-уведомления: `https://<домен>/api/payments/webhook`, события `payment.succeeded`, `payment.canceled`, `refund.succeeded`. Подключить «Чеки от ЮKassa» и сплитование. Каждому поставщику — онбординг, его `account_id` админ вносит в `/admin/payouts`. |
| СДЭК | Боевые ключи интеграции; вебхук `ORDER_STATUS` на `https://<домен>/api/delivery/cdek-webhook` (подписка через API `POST /v2/webhooks`). Без вебхука статусы обновляются опросом раз в час. Сверить коды формы собственности продавца (137/63) со справочником. |
| Почта | SMTP транзакционного сервиса; SPF, DKIM, DMARC на домене отправителя. Отдельно — ящик поддержки `SUPPORT_EMAIL` (не заполнен — `OPERATOR_EMAIL`): он указан на сайте и в письмах, и на него приходят ответы на письма сайта (Reply-To), поэтому его должен кто-то читать. Телефон и часы — `SUPPORT_PHONE`, `SUPPORT_HOURS`. Владелец меняет контакты и в админке: «Сотрудники и настройки» → «Настройки платформы». |
| Telegram | Бот через @BotFather, токен и имя — в `.env.production`. |
| Яндекс SmartCaptcha (необязательно) | Консоль Yandex Cloud → SmartCaptcha → создать капчу, в списке хостов — домен сайта. Ключ сервера → `SMARTCAPTCHA_SERVER_KEY`, ключ клиента → `SMARTCAPTCHA_CLIENT_KEY` (оба в `.env.production`, задаются парой). Без ключей лимиты входа, регистрации, сброса пароля и заявки поставщика отвечают 429; с ключами после порога чуть ниже лимита форма показывает капчу. |
| Яндекс Карты (необязательно) | Кабинет разработчика developer.tech.yandex.ru → «JavaScript API и HTTP Геокодер» → ключ; в настройках ключа ограничить HTTP Referer доменом сайта. Ключ → `YMAPS_API_KEY`. Без ключа в окне выбора ПВЗ — заглушка со списком. |
| Яндекс Метрика (необязательно) | metrika.yandex.ru → «Добавить счётчик»: адрес сайта, **вебвизор выключить** (на страницах есть ПДн), карта кликов, внешние ссылки и точный показатель отказов — включить. Номер счётчика → `METRIKA_ID`. Цели (тип «JavaScript-событие»): `quiz_done` — анкета пройдена, `capsule_to_cart` — капсула в корзину, `order_placed` — заказ оформлен, `premium_request` — премиум-заявка. Счётчик грузится только после «Разрешить все» в cookie-баннере; без номера скрипт не подключается и запросов к Метрике нет. Домены Метрики уже в CSP (`apps/web/next.config.ts`). |
| DaData (необязательно) | dadata.ru → Личный кабинет → «API-ключ» (тариф с «Подсказками»). Ключ → `DADATA_API_KEY`. Без ключа поле «Улица и дом» работает без подсказок. |

Ключи интеграций читает только сервис `api` (`env_file: .env.production`); браузер получает ключ клиента капчи (`GET /api/auth/captcha-config`) и ключ карт (`GET /api/delivery/config`) от API, поэтому после правки `.env.production` достаточно `docker compose -f docker-compose.prod.yml --env-file .env.production up -d api` — пересобирать `web` не нужно. Заголовок CSP (`apps/web/next.config.ts`) уже разрешает домены SmartCaptcha и Яндекс Карт.

## Обновление

С машины разработчика (хост `aesculap-prod` в `~/.ssh/config`):

```bash
ops/deploy.sh
```

Скрипт заливает текущий коммит в `/srv/aesculap`, собирает образы на сервере и перезапускает сервисы; `.env.production` не трогается.

Миграции применяются при старте контейнера API. Откат: `git checkout <предыдущий тег>` и та же команда; миграции в проекте только добавляют столбцы и таблицы, поэтому старая версия работает на новой схеме.

Исключение — миграция `20270101120100_shipping_and_returns`: она меняет смысл прежних статусов и добавляет новые, которых старая версия не знает. Откатываясь на версию до неё, остановите API и выполните:

```sql
-- Принятые СДЭК посылки: их вещи уже списаны, а прежняя версия у «передан в СДЭК» списала бы их второй раз
UPDATE shipments SET status = 'in_transit' WHERE status = 'handed_over' AND "handedOverAt" IS NOT NULL;
DROP INDEX return_requests_one_open_per_shipment;
-- Согласованные, отправленные и спорные возвраты снова ждут решения; завершённые прежде назывались «одобрен»
UPDATE return_requests SET status = 'requested' WHERE status IN ('approved', 'sent', 'received', 'disputed');
UPDATE return_requests SET status = 'approved' WHERE status = 'refunded';
UPDATE return_requests SET status = 'rejected', "rejectReason" = 'Отменён покупателем' WHERE status = 'cancelled';
CREATE UNIQUE INDEX return_requests_one_open_per_shipment ON return_requests ("shipmentId") WHERE status = 'requested';
UPDATE shipments SET status = 'handed_over' WHERE status = 'packed' AND "cdekUuid" IS NOT NULL;
-- Невручённые: их список сохраните заранее, старая версия покажет их «в пути»
UPDATE shipments SET status = 'in_transit' WHERE status IN ('returning', 'returned', 'lost');
```

После запуска прежней версии уберите расписания, которых она не знает, — иначе каждую минуту придёт сообщение «Нет обработчика задачи»:

```bash
docker compose -f docker-compose.prod.yml exec api node -e "const {Queue}=require('bullmq'); const q=new Queue('aesculap-orders',{connection:{url:process.env.REDIS_URL}}); Promise.all(['shipping.sweep','returns.sweep','news.sweep'].map((n)=>q.removeJobScheduler(n))).then((r)=>{console.log(r); return q.close()})"
```

При повторном обновлении миграция уже отмечена применённой. Верните смысл статусов сами, пока API остановлен, — иначе покупателям уйдут письма о том, что было при прежней версии:

```sql
UPDATE return_requests SET status = 'refunded' WHERE status = 'approved';
DROP INDEX return_requests_one_open_per_shipment;
CREATE UNIQUE INDEX return_requests_one_open_per_shipment ON return_requests ("shipmentId") WHERE status IN ('requested', 'approved', 'sent', 'received', 'disputed');
UPDATE shipments SET status = 'packed' WHERE status = 'handed_over' AND "handedOverAt" IS NULL;
UPDATE shipment_events e SET status = 'waybill' FROM shipments s
  WHERE s.id = e."shipmentId" AND e.status = 'handed_over' AND e.note = 'Создана накладная СДЭК' AND s."handedOverAt" IS NULL;
UPDATE shipment_events SET "notifiedAt" = at WHERE "notifiedAt" IS NULL;
UPDATE shipments SET "shipBy" = (date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') + interval '3 days' - interval '1 second') AT TIME ZONE 'Europe/Moscow' AT TIME ZONE 'UTC'
  WHERE status IN ('confirmed', 'packed') AND "shipBy" IS NULL;
```

Ещё одно исключение — миграция `20261230150000_stock_and_import`: после неё `stock` — это всё, что лежит у поставщика, вместе с проданным и ещё не принятым СДЭК, а прежняя версия считает его доступным к продаже. Откатываясь на версию до неё, остановите API и верните прежний смысл **до** запуска старой версии — иначе она успеет продать уже проданное:

```sql
UPDATE product_variants SET stock = GREATEST(stock - reserved, 0), reserved = 0, "refusedStock" = NULL, "saidStock" = NULL, "stockAt" = NULL;
```

При повторном обновлении миграция уже отмечена применённой, поэтому резерв и даты отгрузки восстановите сами, пока API остановлен:

```sql
UPDATE product_variants v SET reserved = o.qty, stock = v.stock + o.qty
FROM (SELECT i."variantId" AS id, SUM(i.qty)::int AS qty FROM shipment_items i JOIN shipments s ON s.id = i."shipmentId"
      WHERE s.status IN ('awaiting_payment', 'new', 'confirmed', 'packed', 'handed_over') AND i."variantId" IS NOT NULL GROUP BY 1) o
WHERE v.id = o.id;
UPDATE shipments s SET "handedOverAt" = (SELECT MIN(e.at) FROM shipment_events e WHERE e."shipmentId" = s.id AND e.status IN ('in_transit', 'ready_for_pickup', 'delivered'))
WHERE s."handedOverAt" IS NULL;
UPDATE product_variants v SET "fromFeed" = true FROM products p WHERE p.id = v."productId" AND p.source = 'yml';
```

Если старая версия успела загрузить фиды, часть проданного после этого окажется в продаже: сразу после запуска попросите поставщиков обновить остатки (кнопка синхронизации в разделе «Импорт»).

Второе исключение — миграция `20270101100000_capsule_rules`: у капсул появились места «костюм», «платье» и «головной убор», которых прежняя версия не знает. Откатываясь на версию до неё, остановите API и верните разделам прежние места, а капсулам — пересборку при первом открытии (анкеты и ответы о цвете формы остаются):

```sql
UPDATE categories SET slot = NULL WHERE slot = 'suit';
UPDATE categories SET slot = 'pants' WHERE slot = 'dress';
UPDATE categories SET slot = 'accessory' WHERE slot = 'headwear';
UPDATE categories SET slot = 'top' WHERE slug IN ('tolstovki', 'zhilety') AND slot IS NULL;
-- состав, который вписала миграция, убираем целиком; в составе, заданном владельцем, — только неизвестное место
UPDATE specialties SET rules = CASE WHEN rules::jsonb -> 'slots' = '["top","pants","gown","shoes","headwear","accessory"]'::jsonb THEN '{}'::jsonb
  ELSE jsonb_set(rules::jsonb, '{slots}', (rules::jsonb -> 'slots') - 'headwear') END
WHERE rules::jsonb -> 'slots' ? 'headwear';
UPDATE capsules SET engine = 1, "builtAt" = '2000-01-01';
```

При повторном обновлении миграция уже отмечена применённой — места разделов верните в админке («Справочники → Категории» и «Специальности»); капсулы пересоберутся сами.

Третье исключение — миграция `20270102100000_supplier_paused`: у поставщика появился статус «Приостановлен», которого прежняя версия не знает — она не прочитает такого поставщика, и его кабинет, заказы и списки админки перестанут открываться. Откатываясь на версию до неё, остановите API и **до** запуска старой версии решите, кем станут приостановленные:

```sql
SELECT id, "legalName", "statusReason" FROM suppliers WHERE status = 'paused';   -- сохраните список: он понадобится при повторном обновлении
UPDATE suppliers SET status = 'blocked' WHERE status = 'paused';
```

- `blocked` — товары останутся скрытыми, но поставщик потеряет кабинет и API: его текущие заказы и возвраты до возвращения новой версии ведёт поддержка.
- `active` — кабинет продолжит работать, но товары снова начнут продаваться. Годится, если причина приостановки уже не важна; выбирайте по каждому поставщику (`… WHERE id = '<id>'`).

При повторном обновлении верните статус тем, кого перевели, пока API остановлен. Иначе новая версия в первую же минуту отменит неоплаченные и новые заказы заблокированных и вернёт покупателям деньги:

```sql
UPDATE suppliers SET status = 'paused' WHERE id IN ('<id из сохранённого списка>');
```

То же случится при первом обновлении с теми, кто уже заблокирован: прежняя версия их заказы не закрывала. Если какие-то из этих заказов нужно выполнить, разберите их в админке до обновления.

С этого же обновления кабинет поставщика и админка открываются только с подтверждённой почтой. Кто работал с неподтверждённой, увидит экран «Подтвердите почту» и получит доступ, задав новый пароль по ссылке. Предупредите их заранее:

```sql
SELECT u.email, u.role, s."legalName" FROM users u LEFT JOIN supplier_members m ON m."userId" = u.id LEFT JOIN suppliers s ON s.id = m."supplierId"
WHERE u."emailVerifiedAt" IS NULL AND u."deletedAt" IS NULL AND (u.role = 'admin' OR m."userId" IS NOT NULL);
```

У кого до приглашения уже был аккаунт покупателя, кабинет или админка откроются после нового пароля по ссылке из приглашения (`users.accessPendingAt`): аккаунт на эту почту мог завести кто-то другой. У приглашённого в кабинет поставщика покупки и рассылка работают как прежде. Приглашённый в админку сразу становится сотрудником: рассылка ему не приходит и отзывы недоступны, пока доступ не отозван; покупателя с заказами в админку не пригласить.

Исключение и для миграции `20270104100000_payout_details_check`: реквизиты, которые ещё никто не проверил, теперь лежат заявками в таблице `payout_requests`, а у поставщика остаётся только проверенный счёт. Прежняя версия заявок не знает и первых реквизитов не увидит. Откатываясь на версию до неё, остановите API и верните их на место:

```sql
-- Эти поставщики меняли действующий счёт. Прежняя версия продолжит платить на него, а новые реквизиты им придётся прислать ещё раз
SELECT s."legalName" FROM payout_requests r JOIN suppliers s ON s.id = r."supplierId" WHERE r.status = 'pending' AND s."payoutStatus" = 'active';
UPDATE suppliers s SET "payoutLegalName" = r."legalName", "payoutInn" = r.inn, "payoutAccount" = r.account, "payoutBik" = r.bik, "payoutRequestedAt" = r."createdAt"
FROM payout_requests r WHERE r."supplierId" = s.id AND r.status = 'pending' AND s."payoutStatus" = 'in_review';
UPDATE payout_requests SET status = 'withdrawn', "decidedAt" = now() AT TIME ZONE 'UTC' WHERE status = 'pending';
```

При повторном обновлении миграция уже отмечена применённой. Пока API остановлен, снова сделайте заявками то, что прислали при прежней версии, — иначе проверять будет нечего:

```sql
INSERT INTO payout_requests (id, "supplierId", "legalName", inn, account, bik, "createdAt")
SELECT gen_random_uuid(), id, "payoutLegalName", "payoutInn", "payoutAccount", "payoutBik", COALESCE("payoutRequestedAt", "updatedAt") FROM suppliers WHERE "payoutStatus" = 'in_review' AND "payoutAccount" IS NOT NULL;
UPDATE suppliers SET "payoutLegalName" = NULL, "payoutInn" = NULL, "payoutAccount" = NULL, "payoutBik" = NULL, "payoutRequestedAt" = NULL WHERE "payoutStatus" = 'in_review';
```

С этого же обновления реквизиты выплат отправляют с паролем и кодом из приложения. У кого из владельцев кабинетов вход по коду выключен, раздел «Выплаты» сам отправит в настройки.

Остатки миграция переводит в новый смысл так: заказ, оформленный после последней загрузки поставщика, прибавляется к `stock` (прежняя версия его уже вычла), а оформленный до неё — нет (загрузка записала полный остаток). Файл и фид касались только товаров с внешним кодом. По каким SKU приходили остатки через API, журнал не хранит, поэтому считается, что по всем: у товара, которого в запросе не было, доступный остаток выйдет меньше настоящего на число открытых заказов — до следующего обновления остатков.

После первого обновления с этой миграцией приведите старые размеры товаров («48-50», «2XL», «рост 170») к справочнику — сначала посмотрите, что изменится:

```bash
docker compose -f docker-compose.prod.yml exec api npx tsx scripts/sizes-backfill.ts --dry-run
docker compose -f docker-compose.prod.yml exec api npx tsx scripts/sizes-backfill.ts
```

Копии фото по ширине (320/640/1200 для `srcset` витрины) создаются при загрузке, а для загруженных раньше — при первом запросе. Чтобы первые посетители не ждали их создания, после выкладки, где они появились, можно один раз досоздать всё заранее (повторный запуск безопасен):

```bash
docker compose -f docker-compose.prod.yml exec api npx tsx scripts/thumbs-backfill.ts
```

## Бэкапы (ТЗ §11)

Ежедневно в 03:30 (`/etc/cron.d/aesculap`, ставит `ops/setup-server.sh`) — `ops/backup-cron.sh`: дамп базы внутри контейнера postgres (pg_dump той же версии, что база), файлы из тома `storage`, копия в S3-хранилище в РФ, локально — `/var/backups/aesculap`, `KEEP_DAYS` дней. Загрузка в хранилище — `curl` с подписью AWS SigV4, отдельные утилиты не нужны. Ключи хранилища — в `/etc/aesculap/backup.env` (образец `ops/backup.env.example`), не в `.env.production`: тот целиком получает контейнер api. Срок хранения в бакете — правилом жизненного цикла (30 дней). Если дамп не снялся или не задано хранилище вне сервера, приходит сообщение в Telegram (`ops/notify.sh`). Лог — `/var/log/aesculap-backup.log`.

Вручную, без cron (например, на машине разработчика): `DATABASE_URL=… BACKUP_DIR=… [S3_…] ops/backup.sh`.

Проверка восстановления — раз в квартал и после каждого изменения схемы бэкапа:

```bash
cd /srv/aesculap && PG_EXEC="docker compose -f docker-compose.prod.yml --env-file .env.production exec -T postgres" \
  DATABASE_URL=postgresql://aesculap@/aesculap ADMIN_URL=postgresql://aesculap@/postgres BACKUP_DIR=/var/backups/aesculap \
  ops/restore-check.sh
```

Скрипт разворачивает последний дамп во временную базу, сверяет контрольную сумму, миграции, строки в ключевых таблицах и согласованность выплат, затем удаляет временную базу. С `PG_EXEC` psql и pg_restore работают внутри контейнера, и их версии совпадают с базой: в Ubuntu 24.04 клиент PostgreSQL 16, он не прочтёт дамп 17-й версии. Проверено 2026-10-23 на dev-базе. 2026-11-17 цепочка «дамп в контейнере PostgreSQL 17 → копия в S3-совместимое хранилище → восстановление и сверка» проверена локально (RustFS вместо облака).

## Мониторинг

- `GET /api/healthz` — БД и Redis; используется healthcheck контейнеров. **Внешний пинг** — сервис вне сервера, иначе о падении самого сервера никто не узнает: UptimeRobot (бесплатно, проверка раз в 5 минут, уведомления в Telegram и на почту) или Яндекс Мониторинг. Проверка: HTTP(S) `https://<домен>/api/healthz`, ответ 200 с `{"ok":true}` (в UptimeRobot — тип «Keyword», слово `true`). Заводит владелец, на свою почту.
- Падение вебхука ЮKassa — письмо на `ALERT_EMAIL` (не чаще раза в 10 минут) и ошибка в логе; ЮKassa повторяет уведомление.
- **Сигналы сотрудникам** — письма о том, что ждёт решения: заявки поставщиков, реквизиты, модерация, возвраты, премиум-заявки.
  - Получает каждый сотрудник, которому по роли открыт раздел, на почту своей учётной записи. Нужна подтверждённая почта: принятое приглашение подтверждает её само, а владельцу, назначенному старой версией `create-admin.ts`, запустите скрипт ещё раз с тем же адресом — он подтвердит почту и выдаст новый временный пароль, вход по коду нужно будет включить заново.
  - Если раздел не открыт никому или все его сигнал выключили, письмо уходит на `ALERT_EMAIL` — кроме случая, когда это адрес сотрудника, который сам этот сигнал выключил.
  - Новое ищет задача `staff.sweep` раз в 20 секунд, в своей очереди. Пока недоступен Redis, она не идёт и после возвращения продолжает с того же места; письмо, которое не приняли ни очередь, ни почта, досылается до трёх суток.
  - После первой выкладки письма придут только о том, что появилось за последние сутки; остальное видно по счётчикам в меню.
  - В Telegram эти сигналы не уходят: чат `ALERT_TELEGRAM_CHAT_ID` — только для сбоев.
- **Ошибки в Telegram** (`ALERT_TELEGRAM_CHAT_ID` и `TELEGRAM_BOT_TOKEN` в `.env.production`, тот же чат, что у `ops/notify.sh`; без них ошибки — только в логе `api`). Сообщения:
  - **API:** непойманное исключение или ответ 5xx — метод и шаблон маршрута (`GET /api/catalog/products/:slug`) и текст ошибки. Ошибки клиента (4xx) не сообщаются. Код: `apps/api/src/monitoring`.
  - **Фоновые задачи:** только когда все попытки исчерпаны.
  - **Сайт, сервер:** ошибки рендера — `apps/web/src/instrumentation.ts`. Сообщение идёт напрямую в API по сети docker (`/api/internal/errors`); снаружи этот адрес закрыт: Caddy отвечает 404, а API принимает его только без `X-Forwarded-For`.
  - **Сайт, браузер:** экран «Не получилось загрузить страницу» из-за сбоя в самом браузере (`/api/client-errors`, не больше 10 за 10 минут с адреса; текст в сообщении — из браузера, не проверен).

  Чтобы не засыпать чат:
  - первая ошибка каждого вида приходит сразу;
  - её повторы за 30 минут — сводкой раз в 10 минут («ещё N ошибок»);
  - больше 20 отдельных сообщений в час не бывает, дальше только сводка.

  Счётчики хранятся в Redis, поэтому перезапуск не вызывает повторной рассылки. Если недоступен сам Redis, сообщение уходит напрямую, раз в 10 минут. Персональных данных в сообщениях нет: почта, телефоны, длинные числа, идентификаторы, ссылки и строки запроса заменяются метками, потому что Telegram — сервис вне РФ. Полный текст с трассировкой — в `docker compose logs api`.
- **Сайт не отвечает целиком** (API, сайт или Caddy упали) — само приложение об этом сообщить не может. Это ловит `ops/health-alert.sh`: раз в минуту по cron он запрашивает `/api/healthz` и главную через Caddy на этом же сервере. После двух провалов подряд приходит сообщение, напоминание — раз в 30 минут, после восстановления — «снова отвечает». Сервер целиком отсюда не виден — для этого нужен внешний пинг.
- Логи: `docker compose logs -f api web`. Каждый контейнер хранит не больше 5 × 10 МБ логов (`x-logging` в `docker-compose.prod.yml`, действует после пересоздания контейнеров — обычной выкладкой). Централизованный сбор (Loki / Яндекс Cloud Logging) — при подключении наблюдаемости.
- **Сбои внешних сервисов** — что происходит без вмешательства:
  - **Redis недоступен** — сайт работает без кэша, каталог и вход открываются; `/api/healthz` отвечает 500, поэтому придёт сообщение. Письма уходят мимо очереди, фоновые задачи продолжаются, когда Redis вернётся.
  - **Почта недоступна** — письма ждут в очереди и повторяются около часа, затем приходит сообщение об ошибке. Рассылки останавливаются после трёх отказов подряд и продолжаются с того же места.
  - **ЮKassa недоступна** — решение о возврате сохраняется, деньги отправляются повторно автоматически. Состояние видно в карточке заказа в админке, блок «Деньги»; там же кнопка «Повторить». Об отказе приходит письмо сотрудникам, которым открыты заказы. Если деньги возвращали вручную в кабинете ЮKassa, оформляйте каждый возврат отдельной суммой: такую сумму сайт узнаёт сам. Возврат на другую сумму он не засчитает и остановит отправку, пока сотрудник не выберет в карточке заказа «Деньги уже вернули» или «Отправить».
  - **СДЭК недоступен** — накладную можно создать повторно через полторы минуты: сначала ищется уже созданный заказ с этим номером.
- **Пределы памяти** (`docker-compose.prod.yml`): API — 1,8 ГБ, сайт — 1 ГБ, Redis — 1 ГБ (данных — до 512 МБ). Контейнер, превысивший предел, перезапускается сам. API в худшем случае одновременно разбирает файл импорта (до 768 МБ) и декодирует снимок iPhone в HEIC (до 500 МБ, по одному; пределы — `apps/api/src/import/parse-worker.ts` и `apps/api/src/common/heic.ts`); декодер на секунду-две занимает одно ядро. Видео, которое не откроется на iPhone, преобразует `ffmpeg` внутри того же контейнера — по одному ролику, на одном ядре, с самым низким приоритетом, до 500 МБ: если памяти не хватит, система остановит его, а не API, и ролик пойдёт в работу ещё раз. После первой выкладки так же, по десять штук каждые десять минут, проверяются ролики, загруженные раньше; до проверки они видны как прежде. Посмотреть расход: `docker stats --no-stream`.
- **Размер загрузок** (`ops/Caddyfile`): 110 МБ — только для видео товара, для остального — 25 МБ.
- Диск: выкладка удаляет старые образы и кэш сборки старше 3 дней. `ops/disk-alert.sh` по cron раз в 15 минут шлёт в Telegram предупреждение, когда занято ≥ 85% (повтор раз в 6 часов, затем «диск в норме»). Бот — `TELEGRAM_BOT_TOKEN`, получатель — `ALERT_TELEGRAM_CHAT_ID` в `.env.production`; без них — только syslog. На новых серверах cron ставит `ops/setup-server.sh`; на демо-стенде (подготовлен раньше) — вручную:

```bash
( crontab -l 2>/dev/null; echo '*/15 * * * * /srv/aesculap/ops/disk-alert.sh >> /var/log/aesculap-disk-alert.log 2>&1' ) | crontab -
( crontab -l 2>/dev/null; echo '* * * * * /srv/aesculap/ops/health-alert.sh >> /var/log/aesculap-health.log 2>&1' ) | crontab -
DRY_RUN=1 THRESHOLD=1 /srv/aesculap/ops/disk-alert.sh   # проверка без отправки
THRESHOLD=1 STATE=/tmp/t /srv/aesculap/ops/disk-alert.sh # пробное сообщение в Telegram
```

## Демо-стенд (с 2026-10-23)

- Сервер Timeweb Cloud, Новосибирск: 201.24.63.39, Ubuntu 26.04, 2 vCPU / 4 ГБ (+4 ГБ swap) / 48 ГБ. Для боевого запуска — поднять до 4 vCPU / 8 ГБ.
- Адрес https://201-24-63-39.sslip.io (временный, сертификат Let's Encrypt); свой домен — сменить `DOMAIN` в `.env.production` и перезапустить.
- `ALLOW_TEST_PROVIDERS=1`, `SITE_NOINDEX=1`: тестовые оплата и доставка, письма в лог `api`, закрыт от поисковиков. Демо-данные — `prisma/demo.ts`, пароль демо-входов — `DEMO_PASSWORD` в `.env.production` на сервере.
- Файрвол ufw: 22, 80, 443, 10050 (агент мониторинга Timeweb).
- SSH только по ключу (`/etc/ssh/sshd_config.d/00-aesculap-hardening.conf`, с 2026-10-26: до этого шёл подбор паролей ~6000 попыток в сутки), fail2ban банит подбор (`fail2ban-client status sshd`). Запасной вход — консоль в панели Timeweb.
- Выкладка `ops/deploy.sh` собирает образы на сервере в фоне (лог `/srv/aesculap/deploy.log`), обрыв SSH её не прерывает; `REVISION` пишется после успешного запуска.
- Бэкап: `/usr/local/bin/aesculap-backup` по cron в 03:30, `/var/backups/aesculap`; копии вне сервера (S3) пока нет. Восстановление проверено 2026-10-23.

### Демо-данные: проверить и удалить

Боевой сервер поднимается без демо: `prisma/demo.ts` там не запускается (нужна строка `ALLOW_TEST_PROVIDERS=1`). Если боевым становится стенд или база перенесена с него:

1. Создайте настоящего владельца (`scripts/create-admin.ts`), войдите и включите вход по коду. Без него команда ничего не удалит: вместе с демо-администратором пропал бы последний вход в админку.
2. Заполните боевые ключи, уберите `ALLOW_TEST_PROVIDERS`, `SITE_NOINDEX` и `DEMO_PASSWORD` из `.env.production`, выложите.
3. Проверьте и удалите:

```bash
ops/demo-clean.sh          # что есть и что мешает удалить; ничего не меняет, код выхода 0 — демо-данных нет
ops/demo-clean.sh --yes    # копия базы и файлов, удаление, повторная проверка
```

Удаляются демо-поставщики с товарами и файлами, их статьи и подборки, демо-акции, отзывы, демо-покупатели, `demo.admin@example.ru` и все их заказы; с главной убираются закреплённые демо-товары. Всё — одной транзакцией: при любой ошибке база остаётся прежней. Заказ с настоящей оплатой команда не удалит никогда, а заказы других покупателей с демо-товарами и тестовой оплатой — только с ключом `--with-test-orders`. В конце печатается, что проверить самим: оставшиеся сотрудники, опустевшие подборки, остатки после тестовых отгрузок. Остальные тестовые заказы (настоящие товары, тестовая оплата) команда не трогает.

## Перед запуском (ТЗ §11, §13)

- [ ] Уведомление Роскомнадзора об обработке ПДн подано
- [ ] Юридические тексты (`/legal/*`) проверены юристом, реквизиты оператора заполнены
- [ ] Боевые ключи ЮKassa, СДЭК, SMTP; вебхуки настроены
- [ ] `ops/check-env.sh` на сервере — без ошибок
- [ ] Демо-данных нет: `ops/demo-clean.sh` отвечает «Демо-данных нет»
- [ ] Контакты поддержки видны в подвале; на тестовое письмо (админка → «Шаблоны писем») ответили, и ответ пришёл в ящик поддержки
- [ ] Бэкап по cron работает, копия появилась в S3, `restore-check.sh` пройден на сервере
- [ ] Служебные сообщения доходят (`ops/notify.sh`), внешний пинг `/api/healthz` настроен
- [ ] Нагрузочный тест на сервере (docs/LOAD.md, «На боевом сервере перед пилотом»): нормы выполнены на 200 посетителях, тестовые покупатели удалены, данные сброшены
- [ ] Реальный заказ оплачен, отгружен и доставлен (критерий приёмки этапа 6)
