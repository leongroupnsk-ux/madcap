/**
 * Реестр писем системы. Каждое письмо — ключ, группа, описание, переменные с подсказками и текст по умолчанию.
 * В админке («Сотрудники и настройки» → «Шаблоны писем») владелец может переопределить тему и текст:
 * обычный текст с подстановками {{order.number}}, без HTML и без логики — условные куски и списки
 * (позиции заказа, товары акции) приходят готовым текстом в одной переменной.
 *
 * Глобальные переменные {{brand}} и {{site}} доступны во всех шаблонах.
 * Обязательные переменные (ссылка подтверждения, отписка в рассылке) из текста удалить нельзя.
 */

type Def = {
  group: string;
  title: string;
  description: string;
  /** Переменная → что в ней (для подсказки в админке) */
  vars: Record<string, string>;
  /** Переменные, без которых письмо теряет смысл или нарушает закон (ссылка отписки) */
  required: readonly string[];
  /** Тестовые значения для предпросмотра и тестового письма */
  sample: Record<string, string>;
  subject: string;
  text: string;
  /** Письмо своим сотрудникам: без контактов поддержки, а ответ на него не попадает в её ящик */
  internal?: true;
  /** В письме одноразовая ссылка входа: ответ с цитатой переслал бы её поддержке, поэтому отвечать на такое письмо не зовём */
  secretLink?: true;
};

export const GLOBAL_VARS = { brand: 'Название площадки', site: 'Адрес сайта (https://…)' } as const;

const def = <V extends Record<string, string>>(d: Omit<Def, 'vars' | 'sample'> & { vars: V; sample: { [K in keyof V]: string } }) => d;

export const MAIL_TEMPLATES = {
  // ─── вход и аккаунт ────────────────────────────────────────────────────
  'auth.verify_email': def({
    group: 'Вход и аккаунт',
    title: 'Подтверждение email',
    description: 'После регистрации и по кнопке «подтвердить email» в профиле.',
    vars: { link: 'Ссылка подтверждения', hours: 'Сколько часов действует ссылка' },
    required: ['link'],
    sample: { link: 'https://example.ru/verify-email?token=TEST', hours: '48' },
    subject: 'Подтвердите email — {{brand}}',
    text: 'Чтобы подтвердить email, перейдите по ссылке:\n{{link}}\n\nСсылка действует {{hours}} ч.',
  }),
  'auth.password_reset': def({
    group: 'Вход и аккаунт',
    title: 'Сброс пароля',
    secretLink: true,
    description: 'По запросу «Забыли пароль?». Ответ сайта одинаков для существующего и несуществующего email.',
    vars: { link: 'Ссылка на страницу нового пароля', minutes: 'Сколько минут действует ссылка' },
    required: ['link'],
    sample: { link: 'https://example.ru/reset-password?token=TEST', minutes: '30' },
    subject: 'Восстановление пароля — {{brand}}',
    text: 'Чтобы задать новый пароль, перейдите по ссылке:\n{{link}}\n\nСсылка одноразовая и действует {{minutes}} минут. Если вы не запрашивали сброс, просто проигнорируйте письмо.',
  }),
  'auth.account_created': def({
    group: 'Вход и аккаунт',
    title: 'Заказ оформил менеджер — задайте пароль',
    secretLink: true,
    description: 'Менеджер оформил заказ из премиум-заявки, а аккаунта у покупателя не было или почта в нём не подтверждена.',
    vars: { name: 'Имя покупателя', link: 'Ссылка, по которой задаётся пароль (7 дней)', 'order.number': 'Номер заказа' },
    required: ['link'],
    sample: { name: 'Елена', link: 'https://example.ru/reset-password?token=TEST', 'order.number': '100123' },
    subject: 'Ваш аккаунт — {{brand}}',
    text:
      'Здравствуйте, {{name}}!\n\nМы оформили для вас заказ № {{order.number}}. Его статус и доставка видны в аккаунте на этот email.\n' +
      'Чтобы входить в аккаунт, задайте пароль по ссылке:\n{{link}}\n\nСсылка действует 7 дней. Если вы уже регистрировались у нас, но почту не подтвердили, прежний пароль больше не действует. Если пароль не нужен, просто проигнорируйте письмо — оплатить заказ можно и без входа.',
  }),
  'auth.staff_invite': def({
    group: 'Вход и аккаунт',
    internal: true,
    title: 'Приглашение сотрудника админки',
    description: '«Сотрудники и настройки» → «Пригласить».',
    vars: { role: 'Роль сотрудника', link: 'Ссылка, по которой задаётся пароль (7 дней)' },
    required: ['link'],
    sample: { role: 'Модератор', link: 'https://example.ru/reset-password?token=TEST' },
    subject: 'Доступ в админку — {{brand}}',
    text: 'Вас пригласили в админку {{brand}} с ролью «{{role}}».\nЧтобы задать пароль, перейдите по ссылке:\n{{link}}\n\nПосле этого войдите на {{site}}/admin. Ссылка действует 7 дней. Если у вас уже есть аккаунт на сайте, новый пароль заменит прежний.',
  }),
  'auth.twofa_changed': def({
    group: 'Вход и аккаунт',
    title: 'Изменился вход с кодом',
    description: 'Хозяину аккаунта, когда вход с кодом из приложения включён или выключен и когда код сбросили, потому что потерян телефон.',
    vars: { change: 'Что изменилось', ifNotYou: 'Что делать, если это был кто-то другой' },
    required: ['change', 'ifNotYou'],
    sample: { change: 'В вашем аккаунте выключен вход с кодом: теперь для входа хватает пароля.', ifNotYou: 'задайте новый пароль по ссылке «Забыли пароль?» на странице входа и включите вход с кодом снова.' },
    subject: 'Изменился вход в аккаунт — {{brand}}',
    text: 'Здравствуйте!\n\n{{change}}\n\nЕсли это были не вы — {{ifNotYou}}',
  }),

  // ─── поставщики ────────────────────────────────────────────────────────
  'supplier.application_received': def({
    group: 'Поставщики',
    title: 'Заявка поставщика получена',
    description: 'Компании сразу после отправки заявки на подключение.',
    vars: { contactName: 'Контактное лицо', company: 'Название компании', consentVersion: 'Версия согласия на обработку ПДн' },
    required: [],
    sample: { contactName: 'Ирина', company: 'ООО «МедТекс»', consentVersion: '2026-10-01' },
    subject: 'Заявка на подключение получена — {{brand}}',
    text: 'Здравствуйте, {{contactName}}!\nМы получили заявку компании «{{company}}». Менеджер свяжется с вами в течение 2 часов в рабочее время.\nСогласие на обработку данных: версия {{consentVersion}}.',
  }),
  'supplier.application_rejected': def({
    group: 'Поставщики',
    title: 'Заявка поставщика отклонена',
    description: 'Когда админ отклоняет заявку с причиной.',
    vars: { contactName: 'Контактное лицо', company: 'Название компании', reason: 'Причина отказа' },
    required: ['reason'],
    sample: { contactName: 'Ирина', company: 'ООО «МедТекс»', reason: 'ассортимент не относится к медицинской одежде' },
    subject: 'Заявка на подключение — {{brand}}',
    text: 'Здравствуйте, {{contactName}}!\nК сожалению, сейчас мы не можем подключить компанию «{{company}}».\nПричина: {{reason}}',
  }),
  'supplier.invite': def({
    group: 'Поставщики',
    title: 'Приглашение в кабинет поставщика',
    secretLink: true,
    description: 'При одобрении заявки (владельцу) и когда поставщик добавил сотрудника: новому пользователю и покупателю, у которого уже есть аккаунт.',
    vars: { 'supplier.name': 'Юрлицо поставщика', link: 'Ссылка, по которой задаётся пароль (7 дней)' },
    required: ['link'],
    sample: { 'supplier.name': 'ООО «МедТекс»', link: 'https://example.ru/supplier/invite?token=TEST' },
    subject: 'Доступ в кабинет поставщика — {{brand}}',
    text: 'Вас пригласили в кабинет поставщика «{{supplier.name}}».\nЧтобы задать пароль и войти, перейдите по ссылке:\n{{link}}\n\nСсылка действует 7 дней. Если у вас уже есть аккаунт на сайте, новый пароль заменит прежний: на других устройствах войдите заново, а вход по коду, если он был, включите ещё раз.',
  }),
  'supplier.approved_existing': def({
    group: 'Поставщики',
    title: 'Кабинет открыт (аккаунт уже был)',
    description: 'При одобрении заявки, если контактный email уже у сотрудника другого поставщика: пароль у него есть.',
    vars: { 'supplier.name': 'Юрлицо поставщика', loginUrl: 'Страница входа поставщика' },
    required: [],
    sample: { 'supplier.name': 'ООО «МедТекс»', loginUrl: 'https://example.ru/supplier/login' },
    subject: 'Кабинет поставщика открыт — {{brand}}',
    text: 'Компания «{{supplier.name}}» подключена. Войдите со своим паролем: {{loginUrl}}',
  }),
  'supplier.member_access': def({
    group: 'Поставщики',
    title: 'Доступ к кабинету (аккаунт уже был)',
    description: 'Поставщик добавил сотрудника, который уже работает в кабинете другого поставщика: пароль у него есть.',
    vars: { 'supplier.name': 'Юрлицо поставщика', loginUrl: 'Страница входа поставщика' },
    required: [],
    sample: { 'supplier.name': 'ООО «МедТекс»', loginUrl: 'https://example.ru/supplier/login' },
    subject: 'Доступ в кабинет поставщика — {{brand}}',
    text: 'Вам открыли доступ к кабинету «{{supplier.name}}». Войдите: {{loginUrl}}',
  }),
  'supplier.notification': def({
    group: 'Поставщики',
    title: 'Уведомление поставщику (копия колокольчика)',
    description: 'Email-копия события из центра уведомлений: новый заказ, просрочка, модерация, импорт, акции, отзывы. Уходит, если email включён в настройках сотрудника.',
    vars: { title: 'Заголовок события', body: 'Текст события', link: 'Ссылка в кабинет (может быть пустой)' },
    required: ['title'],
    sample: { title: 'Новый заказ № 100123-1', body: 'Оплачено отправление на 4 590 ₽: Костюм «Классика», M × 1. Подтвердите его в течение 48 ч.', link: 'https://example.ru/supplier/orders/TEST' },
    subject: '{{title}}',
    text: '{{body}}\n\n{{link}}',
  }),
  'supplier.status_changed': def({
    group: 'Поставщики',
    title: 'Продажи приостановлены, возобновлены или кабинет заблокирован',
    description: 'Владельцам кабинета, когда сотрудник площадки меняет статус поставщика. В настройках его не выключить: кабинет может быть закрыт.',
    vars: { title: 'Что случилось', 'supplier.name': 'Юрлицо поставщика', reason: 'Строка «Причина: …» (пусто, когда продажи возобновлены)', effects: 'Что теперь с товарами, заказами и деньгами (строки)', cabinetUrl: 'Ссылка на кабинет (пусто, если он закрыт)' },
    required: ['title', 'reason', 'effects'],
    sample: {
      title: 'Продажи приостановлены', 'supplier.name': 'ООО «МедТекс»', reason: 'Причина: не подтверждаете заказы вовремя',
      effects: 'Товары не видны покупателям, новых заказов не будет.\nТекущие заказы отправляйте как обычно.', cabinetUrl: 'https://example.ru/supplier',
    },
    subject: '{{title}}: «{{supplier.name}}» — {{brand}}',
    text: '{{title}}: «{{supplier.name}}».\n{{reason}}\n\n{{effects}}\n\n{{cabinetUrl}}\n\nЕсли есть вопросы, напишите в поддержку.',
  }),
  'supplier.terms_changed': def({
    group: 'Поставщики',
    title: 'Изменились комиссия или НДС',
    description: 'Владельцам кабинета, когда владелец площадки меняет условия поставщика.',
    vars: { 'supplier.name': 'Юрлицо поставщика', changes: 'Что изменилось: было → стало (строки)', since: 'С какого момента (по Москве)' },
    required: ['changes', 'since'],
    sample: { 'supplier.name': 'ООО «МедТекс»', changes: 'Комиссия площадки: 10% → 8%', since: '05.11.2026, 12:04' },
    subject: 'Новые условия для «{{supplier.name}}» — {{brand}}',
    text: 'Изменились условия для «{{supplier.name}}»:\n{{changes}}\n\nОни действуют для заказов, оформленных после {{since}} по Москве. В заказах, оформленных раньше, комиссия и НДС прежние.\n\nЕсли есть вопросы, напишите в поддержку.',
  }),
  'supplier.payout_details_changed': def({
    group: 'Поставщики',
    title: 'Новые реквизиты выплат отправлены на проверку',
    description: 'Всем владельцам кабинета, когда из него отправили новые реквизиты выплат. До проверки платим на прежний счёт. В настройках его не выключить.',
    vars: {
      'supplier.name': 'Юрлицо поставщика', account: 'Последние 4 цифры нового счёта', author: 'Почта того, кто отправил реквизиты', effects: 'Куда идут выплаты, пока реквизиты проверяются', link: 'Ссылка на раздел «Выплаты»',
    },
    required: ['account'],
    sample: {
      'supplier.name': 'ООО «МедТекс»', account: '•••• 0001', author: 'owner@example.ru',
      effects: 'Пока мы проверяем новые реквизиты, выплаты идут на прежний счёт •••• 4321, с товарами и заказами ничего не меняется.', link: 'https://example.ru/supplier/payouts',
    },
    subject: 'Новые реквизиты выплат «{{supplier.name}}» на проверке — {{brand}}',
    text: 'Из кабинета «{{supplier.name}}» отправлены новые реквизиты выплат. Счёт: {{account}}. Отправитель: {{author}}.\n{{effects}}\n\nЕсли это сделали не вы, отзовите заявку в разделе «Выплаты», смените пароль и сразу напишите в поддержку.\n\n{{link}}',
  }),
  'supplier.payout_request_closed': def({
    group: 'Поставщики',
    title: 'Реквизиты выплат проверены, не приняты или отозваны',
    description: 'Всем владельцам кабинета, когда по новым реквизитам принято решение или заявку отозвали. В настройках его не выключить.',
    vars: {
      title: 'Что случилось', 'supplier.name': 'Юрлицо поставщика', account: 'Последние 4 цифры счёта из заявки', reason: 'Строка «Причина: …» (пусто, когда реквизиты проверены или отозваны)', effects: 'Куда теперь идут выплаты',
      link: 'Ссылка на раздел «Выплаты» (пусто, если кабинет закрыт)',
    },
    required: ['title', 'account', 'reason', 'effects'],
    sample: {
      title: 'Реквизиты выплат не приняты', 'supplier.name': 'ООО «МедТекс»', account: '•••• 0001', reason: 'Причина: счёт открыт на другую организацию',
      effects: 'Сейчас выплаты идут на прежний счёт •••• 4321, с товарами и заказами ничего не меняется.', link: 'https://example.ru/supplier/payouts',
    },
    subject: '{{title}}: «{{supplier.name}}» — {{brand}}',
    text: '{{title}}: «{{supplier.name}}», счёт {{account}}.\n{{reason}}\n\n{{effects}}\n\n{{link}}\n\nЕсли вы об этом не знаете, смените пароль и напишите в поддержку.',
  }),

  // ─── заказы ────────────────────────────────────────────────────────────
  'order.paid': def({
    group: 'Заказы',
    title: 'Заказ оплачен',
    description: 'Покупателю после подтверждения оплаты платёжкой.',
    vars: { 'order.number': 'Номер заказа', 'order.total': 'Сумма заказа', shipments: '«2 отправления»', eta: 'Ориентировочная дата доставки', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['order.number'],
    sample: { 'order.number': '100123', 'order.total': '12 480 ₽', shipments: '2 отправления', eta: '05.11.2026', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Заказ № {{order.number}} оплачен — {{brand}}',
    text: 'Спасибо! Заказ № {{order.number}} на {{order.total}} оплачен.\n{{shipments}}, доставим ориентировочно {{eta}}.\nДетали: {{orderUrl}}',
  }),
  'order.shipment_cancelled': def({
    group: 'Заказы',
    title: 'Отправление отменено',
    description: 'Отмена покупателем, поставщиком, поддержкой или автоотмена: поставщик не подтвердил вовремя или заблокирован.',
    vars: { 'shipment.number': 'Номер отправления «100123-1»', reason: 'Причина', refundNote: 'Фраза о возврате денег (пусто, если заказ не был оплачен)' },
    required: ['shipment.number'],
    sample: { 'shipment.number': '100123-1', reason: 'Поставщик не подтвердил заказ за 48 ч', refundNote: 'Деньги вернутся на карту или счёт СБП, обычно в течение нескольких дней.' },
    subject: 'Отправление № {{shipment.number}} отменено',
    text: 'Отправление № {{shipment.number}} отменено: {{reason}}.\n{{refundNote}}',
  }),
  'order.handed_over': def({
    group: 'Заказы',
    title: 'Посылка передана в СДЭК',
    description: 'СДЭК принял посылку у поставщика.',
    vars: { 'shipment.number': 'Номер отправления «100123-1»', trackNo: 'Трек-номер СДЭК', trackUrl: 'Ссылка на отслеживание', address: 'Куда едет', eta: 'Ориентировочная дата доставки', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number'],
    sample: { 'shipment.number': '100123-1', trackNo: '1234567890', trackUrl: 'https://www.cdek.ru/ru/tracking?order_id=1234567890', address: 'Москва, ул. Ленина, 12 (MSK12)', eta: '05.11.2026', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Отправление № {{shipment.number}} в пути — {{brand}}',
    text: 'СДЭК принял посылку по отправлению № {{shipment.number}}.\nТрек-номер: {{trackNo}}\nОтследить: {{trackUrl}}\n\nКуда: {{address}}\nОриентировочно: {{eta}}\n\nЗаказ: {{orderUrl}}',
  }),
  'order.ready_for_pickup': def({
    group: 'Заказы',
    title: 'Посылка ждёт в пункте выдачи',
    description: 'Посылка приехала в пункт выдачи СДЭК.',
    vars: { 'shipment.number': 'Номер отправления', address: 'Адрес пункта выдачи', keepUntil: 'До какого дня посылка ждёт (пусто, если СДЭК не сообщил)', trackNo: 'Трек-номер СДЭК', trackUrl: 'Ссылка на отслеживание', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number', 'trackNo'],
    sample: { 'shipment.number': '100123-1', address: 'Москва, ул. Ленина, 12 (MSK12)', keepUntil: 'Посылка ждёт вас до 12.11.2026, потом уедет обратно.', trackNo: '1234567890', trackUrl: 'https://www.cdek.ru/ru/tracking?order_id=1234567890', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Отправление № {{shipment.number}} можно забирать — {{brand}}',
    text: 'Посылка ждёт вас: {{address}}.\nТрек-номер для получения: {{trackNo}}\n{{keepUntil}}\n\nЧасы работы пункта: {{trackUrl}}\nЗаказ: {{orderUrl}}',
  }),
  'order.delivered': def({
    group: 'Заказы',
    title: 'Посылка вручена',
    description: 'Покупатель получил посылку. Условия возврата обязательны по закону: без них вернуть вещь можно не семь дней, а три месяца.',
    vars: {
      'shipment.number': 'Номер отправления', trackNo: 'Трек-номер СДЭК', trackUrl: 'Ссылка на отслеживание', orderUrl: 'Ссылка на заказ в профиле',
      rest: 'Что с вещами, которые покупатель не забрал (обычно пусто)', returnDays: 'Сколько дней на возврат', returnUntil: 'Последний день возврата', seller: 'Продавец: название и ИНН', returnAddress: 'Куда отправлять возврат',
    },
    required: ['shipment.number', 'returnUntil', 'returnAddress', 'orderUrl'],
    sample: {
      'shipment.number': '100123-1', trackNo: '1234567890', trackUrl: 'https://www.cdek.ru/ru/tracking?order_id=1234567890', orderUrl: 'https://example.ru/account/orders/100123',
      rest: '', returnDays: '7', returnUntil: '12.11.2026', seller: 'ООО «Медстиль», ИНН 7700000000', returnAddress: 'Москва, ул. Складская, 1',
    },
    subject: 'Отправление № {{shipment.number}} вручено — {{brand}}',
    text:
      'Вы получили отправление № {{shipment.number}} (трек-номер {{trackNo}}). Носите с удовольствием!{{rest}}\n\n' +
      'Если вещь не подошла, её можно вернуть в течение {{returnDays}} дней — по {{returnUntil}} включительно. Сохраните товарный вид и потребительские свойства, а также чек или письмо о заказе. Обратную дорогу в этом случае оплачиваете вы.\n' +
      'Если нашли брак или прислали не то, срок больше: до двух лет. Тогда дорогу оплачивает продавец, а вместе с ценой вещи вернётся и доставка заказа.\n\n' +
      'Как вернуть: откройте заказ и нажмите «Оформить возврат» — {{orderUrl}}\nПродавец: {{seller}}\nАдрес для возврата: {{returnAddress}}\nДеньги вернём не позже чем через 10 дней со дня заявки.',
  }),
  'order.delivery_failed': def({
    group: 'Заказы',
    title: 'Посылку не вручили',
    description: 'Покупатель не забрал посылку, отказался от неё или СДЭК её утратил.',
    vars: { 'shipment.number': 'Номер отправления', what: 'Что случилось', reason: 'Причина от СДЭК (может быть пустой)', trackNo: 'Трек-номер СДЭК', trackUrl: 'Ссылка на отслеживание', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number', 'what'],
    sample: { 'shipment.number': '100123-1', what: 'СДЭК не смог вручить посылку, она едет обратно к поставщику', reason: 'Не вручен: истёк срок хранения', trackNo: '1234567890', trackUrl: 'https://www.cdek.ru/ru/tracking?order_id=1234567890', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Отправление № {{shipment.number}} не вручено — {{brand}}',
    text: '{{what}}. Отправление № {{shipment.number}}, трек-номер {{trackNo}}.\n{{reason}}\n\nМы уже знаем об этом и вернём деньги. Если вещи всё ещё нужны или это ошибка, ответьте на это письмо.\nЗаказ: {{orderUrl}}',
  }),
  'order.return_address': def({
    group: 'Заказы',
    title: 'Возврат согласован: как отправить вещь',
    description: 'Поставщик или поддержка согласовали возврат и указали, как и куда отправить вещь.',
    vars: { 'shipment.number': 'Номер отправления', method: 'Способ отправки', instructions: 'Куда отправить и кто платит (строки)', note: 'Комментарий поставщика или поддержки (может быть пустым)', next: 'Что нажать в заказе, когда вещь отправлена', moneyWhen: 'Когда вернутся деньги', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number', 'instructions', 'orderUrl'],
    sample: {
      'shipment.number': '100123-1', method: 'Через СДЭК', instructions: 'Отправьте вещь через СДЭК на адрес: Москва, ул. Складская, 1.\nДорогу оплачиваете вы. Если удобнее отправить иначе, можно и так: главное, чтобы вещь дошла.',
      note: 'Комментарий поставщика: вложите записку с номером заказа', next: 'Когда отправите, откройте заказ, нажмите «Вещь отправлена» и укажите трек-номер', moneyWhen: 'не позже 15.11.2026', orderUrl: 'https://example.ru/account/orders/100123',
    },
    subject: 'Возврат по отправлению № {{shipment.number}}: как отправить вещь — {{brand}}',
    text: 'Возврат по отправлению № {{shipment.number}} согласован.\n\n{{instructions}}\n{{note}}\n\n{{next}}: {{orderUrl}}\nДеньги вернём {{moneyWhen}}.',
  }),
  'order.return_disputed': def({
    group: 'Заказы',
    title: 'Возврат решает поддержка',
    description: 'Поставщик не ответил на заявку вовремя или заблокирован, или покупатель не согласился с отказом.',
    vars: { 'shipment.number': 'Номер отправления', reason: 'Почему решает поддержка', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number'],
    sample: { 'shipment.number': '100123-1', reason: 'Поставщик не ответил за 3 дня', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Возврат по отправлению № {{shipment.number}} решает поддержка — {{brand}}',
    text: 'Возвратом по отправлению № {{shipment.number}} занялась поддержка: {{reason}}.\nМы сами разберёмся с поставщиком и напишем вам. Если есть фото или детали, ответьте на это письмо.\nЗаказ: {{orderUrl}}',
  }),
  'order.return_approved': def({
    group: 'Заказы',
    title: 'Деньги за возврат отправлены',
    description: 'Вещь получена или её не нужно возвращать — деньги отправлены покупателю.',
    vars: { 'shipment.number': 'Номер отправления', amount: 'Сумма возврата', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number'],
    sample: { 'shipment.number': '100123-1', amount: '4 590 ₽', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Возврат по отправлению № {{shipment.number}} принят — {{brand}}',
    text: 'Заявка на возврат по отправлению № {{shipment.number}} принята. Возвращаем {{amount}} — деньги придут на карту или счёт СБП, обычно в течение нескольких дней.\nДетали: {{orderUrl}}',
  }),
  'order.return_rejected': def({
    group: 'Заказы',
    title: 'Возврат отклонён',
    description: 'Поставщик или поддержка отклонили заявку на возврат с причиной.',
    vars: { 'shipment.number': 'Номер отправления', reason: 'Причина отказа', next: 'Что делать, если покупатель не согласен', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['reason'],
    sample: { 'shipment.number': '100123-1', reason: 'на изделии следы носки', next: 'Если вы не согласны, нажмите в заказе «Оспорить отказ» или ответьте на это письмо — разберёмся.', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Возврат по отправлению № {{shipment.number}} — {{brand}}',
    text: 'Заявка на возврат по отправлению № {{shipment.number}} отклонена: {{reason}}.\n{{next}}\nДетали: {{orderUrl}}',
  }),
  'order.refund_sent': def({
    group: 'Заказы',
    title: 'Поддержка вернула деньги',
    description: 'Возврат из карточки заказа, без заявки покупателя: посылку не вручили, утеряли или решили спор.',
    vars: { 'shipment.number': 'Номер отправления', amount: 'Сумма возврата', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number', 'amount'],
    sample: { 'shipment.number': '100123-1', amount: '4 590 ₽', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Возвращаем деньги по отправлению № {{shipment.number}} — {{brand}}',
    text: 'Возвращаем {{amount}} по отправлению № {{shipment.number}}. Деньги придут на карту или счёт СБП, обычно в течение нескольких дней. Делать ничего не нужно.\nДетали: {{orderUrl}}',
  }),
  'order.return_delayed': def({
    group: 'Заказы',
    title: 'Возврат денег задерживается',
    description: 'Покупателю уже написали, что деньги возвращаются, а платёжный сервис отклонил возврат.',
    vars: { 'shipment.number': 'Номер отправления', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['shipment.number'],
    sample: { 'shipment.number': '100123-1', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'Возврат денег по отправлению № {{shipment.number}} задерживается — {{brand}}',
    text: 'Мы писали, что возвращаем деньги по отправлению № {{shipment.number}}, но платёжный сервис отклонил возврат.\nПоддержка уже занимается этим, подавать заявку ещё раз не нужно. Напишем, когда деньги уйдут.\nЗаказ: {{orderUrl}}',
  }),
  'order.recipient_changed': def({
    group: 'Заказы',
    title: 'Поддержка изменила данные получателя',
    description: 'Владельцу аккаунта, когда сотрудник поправил в заказе имя, телефон, email или адрес. Самих данных в письме нет: адрес письма мог оказаться чужим.',
    vars: { 'order.number': 'Номер заказа', what: 'Что изменилось: «имя, телефон»', orderUrl: 'Ссылка на заказ в профиле' },
    required: ['order.number', 'what'],
    sample: { 'order.number': '100123', what: 'телефон', orderUrl: 'https://example.ru/account/orders/100123' },
    subject: 'В заказе № {{order.number}} изменены данные получателя — {{brand}}',
    text: 'Поддержка изменила данные получателя в заказе № {{order.number}}: {{what}}.\nПроверьте их в заказе: {{orderUrl}}\n\nЕсли это были не вы, ответьте на это письмо.',
  }),
  'order.payment_link': def({
    group: 'Заказы',
    title: 'Ссылка на оплату заказа от менеджера',
    description: 'Заказ, который менеджер оформил из премиум-заявки: состав, доставка и ссылка на оплату.',
    vars: {
      name: 'Имя получателя', 'order.number': 'Номер заказа', 'order.total': 'Сумма к оплате', items: 'Состав заказа (строки)', delivery: 'Доставка по отправлениям (строки)',
      paymentUrl: 'Ссылка на оплату', payUntil: 'До какого времени держим резерв', orderUrl: 'Ссылка на заказ в профиле',
    },
    required: ['paymentUrl'],
    sample: {
      name: 'Елена', 'order.number': '100123', 'order.total': '24 900 ₽', items: '• Топ «Уют», M — 4 590 ₽\n• Брюки «Уют», L — 4 230 ₽', delivery: '• Отправление 1: ПВЗ СДЭК, Москва, ул. Ленина, 1 — 390 ₽',
      paymentUrl: 'https://example.ru/pay/test/TEST', payUntil: '28.10.2026, 18:00', orderUrl: 'https://example.ru/account/orders/100123',
    },
    subject: 'Заказ № {{order.number}}: ссылка на оплату — {{brand}}',
    text:
      'Здравствуйте, {{name}}!\n\nМы собрали ваш заказ № {{order.number}}:\n{{items}}\n\nДоставка:\n{{delivery}}\n\nК оплате: {{order.total}}.\n' +
      'Оплатить картой или через СБП: {{paymentUrl}}\n\nВещи зарезервированы до {{payUntil}}. После оплаты статус заказа виден в профиле: {{orderUrl}}',
  }),

  // ─── отзывы ────────────────────────────────────────────────────────────
  'review.invite': def({
    group: 'Отзывы',
    title: 'Приглашение оставить отзыв',
    description: 'Через 7 дней после доставки отправления, один раз на отправление. Не уходит отписавшимся, удалённым и заблокированным, без действующего согласия на обработку ПДн.',
    vars: { name: 'Имя из анкеты (или «покупатель»)', 'order.number': 'Номер заказа', products: 'Товары отправления (строки)', orderUrl: 'Ссылка на заказ, где оставляется отзыв', unsubscribeUrl: 'Ссылка отписки от таких писем' },
    required: ['orderUrl', 'unsubscribeUrl'],
    sample: { name: 'Елена', 'order.number': '100123', products: '• Костюм «Классика», M\n• Сабо «Light», 38', orderUrl: 'https://example.ru/account/orders/100123', unsubscribeUrl: 'https://example.ru/review-invites/unsubscribe?token=TEST' },
    subject: 'Как вам покупка? — {{brand}}',
    text:
      'Здравствуйте, {{name}}!\n\nНеделю назад вы получили заказ № {{order.number}}:\n{{products}}\n\nРасскажите, как сидит и носится, — оценка и пара слов помогут коллегам выбрать размер. ' +
      'Оставить отзыв: {{orderUrl}}\n\n—\nОтписаться от писем с просьбой об отзыве: {{unsubscribeUrl}}',
  }),
  'review.rejected': def({
    group: 'Отзывы',
    title: 'Отзыв не опубликован',
    description: 'Модератор отклонил или снял отзыв с причиной.',
    vars: { 'product.title': 'Товар', reason: 'Причина', profileUrl: 'Ссылка на «Мои отзывы»' },
    required: ['reason'],
    sample: { 'product.title': 'Костюм «Классика»', reason: 'в тексте ссылка на другой магазин', profileUrl: 'https://example.ru/account#reviews' },
    subject: 'Отзыв не опубликован — {{brand}}',
    text: 'Ваш отзыв о товаре «{{product.title}}» не прошёл модерацию: {{reason}}.\nИсправить и отправить снова можно в профиле: {{profileUrl}}',
  }),

  // ─── «Сообщить о поступлении» ──────────────────────────────────────────
  'restock.confirm': def({
    group: 'Сообщить о поступлении',
    title: 'Подписка оформлена (гостю)',
    description: 'Гостю после подписки — если email ввёл кто-то другой, владелец адреса отпишется в один клик.',
    vars: { 'product.title': 'Товар', variant: 'Цвет, размер, рост', productUrl: 'Ссылка на товар', unsubscribeUrl: 'Ссылка отписки' },
    required: ['unsubscribeUrl'],
    sample: { 'product.title': 'Халат «Классика»', variant: 'белый, размер XXL', productUrl: 'https://example.ru/product/halat-klassika', unsubscribeUrl: 'https://example.ru/restock/unsubscribe?token=TEST' },
    subject: 'Сообщим о поступлении — {{brand}}',
    text:
      'Вы подписались на уведомление о поступлении: «{{product.title}}», {{variant}}.\nПришлём одно письмо, когда товар снова появится в наличии.\n\n' +
      'Товар: {{productUrl}}\nЕсли это были не вы или уведомление больше не нужно — отписаться: {{unsubscribeUrl}}',
  }),
  'restock.available': def({
    group: 'Сообщить о поступлении',
    title: 'Товар снова в наличии',
    description: 'Фоновая задача при пополнении остатка, одно письмо на подписку.',
    vars: { 'product.title': 'Товар', variant: 'Цвет, размер, рост', productUrl: 'Ссылка на товар', unsubscribeUrl: 'Ссылка отписки' },
    required: ['productUrl', 'unsubscribeUrl'],
    sample: { 'product.title': 'Халат «Классика»', variant: 'белый, размер XXL', productUrl: 'https://example.ru/product/halat-klassika', unsubscribeUrl: 'https://example.ru/restock/unsubscribe?token=TEST' },
    subject: '«{{product.title}}» снова в наличии — {{brand}}',
    text:
      'Здравствуйте!\n\nТовар, о котором вы просили сообщить, снова в наличии: «{{product.title}}», {{variant}}.\nКупить: {{productUrl}}\n\n' +
      'Остатки ограничены — это письмо приходит один раз, подписка на этот вариант закрыта.\n—\nОтписаться от уведомлений о поступлении: {{unsubscribeUrl}}',
  }),

  // ─── рассылка ──────────────────────────────────────────────────────────
  'newsletter.promotion': def({
    group: 'Рассылка',
    title: 'Рассылка по акции',
    description: 'Кнопка «Разослать покупателям» в акциях: покупателям с согласием на рассылку. Ссылка отписки обязательна (38-ФЗ, ТЗ §11).',
    vars: {
      'promotion.name': 'Название акции', when: '«Акция идёт до 3 ноября» или «Акция пройдёт с … по …»', minDiscount: 'Минимальная скидка, %', description: 'Описание акции (может быть пустым)',
      products: 'Товары по акции с ценами — с заголовком; пусто, если товаров нет', catalogLine: 'Строка со ссылкой на каталог акции', unsubscribeUrl: 'Ссылка отписки', profileUrl: 'Ссылка на профиль',
    },
    required: ['unsubscribeUrl'],
    sample: {
      'promotion.name': 'Неделя хирурга', when: 'Акция идёт до 3 ноября', minDiscount: '15', description: 'Скидки на хирургические костюмы и шапочки.',
      products: 'Товары по акции:\n• Костюм «Классика» — 3 900 ₽ вместо 4 590 ₽ (−15%)\n  https://example.ru/product/kostyum-klassika', catalogLine: 'Все товары по акции: https://example.ru/catalog?sale=1',
      unsubscribeUrl: 'https://example.ru/unsubscribe?token=TEST', profileUrl: 'https://example.ru/account',
    },
    subject: '{{promotion.name}}: скидки от {{minDiscount}}% — {{brand}}',
    text:
      'Здравствуйте!\n\n{{promotion.name}}. {{when}}, скидки от {{minDiscount}}%.\n\n{{description}}\n\n{{products}}\n\n{{catalogLine}}\n\n—\n' +
      'Вы получили это письмо, потому что согласились получать рассылку {{brand}} об акциях.\nОтписаться: {{unsubscribeUrl}}\nСогласия можно изменить в профиле: {{profileUrl}}',
  }),

  // ─── премиум и стилист ─────────────────────────────────────────────────
  'premium.lead_manager': def({
    group: 'Премиум и стилист',
    internal: true,
    title: 'Премиум-заявка менеджеру',
    description: 'Сотрудникам раздела «Заявки премиум» при новой заявке. Если их нет — на ALERT_EMAIL.',
    vars: { 'lead.name': 'Имя', 'lead.phone': 'Телефон', 'lead.contact': 'Как связаться', capsule: 'Капсула, вариант, размер', items: 'Вещи с ценами (строки)', total: 'Итого', adminUrl: 'Заявка в админке' },
    required: ['adminUrl'],
    sample: {
      'lead.name': 'Елена', 'lead.phone': '+79991234567', 'lead.contact': 'WhatsApp', capsule: 'Тёмно-синяя капсула, вариант 1, размер M',
      items: '• Топ: Топ «Уют» (МедТекс), Тёмно-синий, M — 4 590 ₽', total: '24 900 ₽', adminUrl: 'https://example.ru/admin/premium/TEST',
    },
    subject: '[{{brand}}] Заявка премиум: {{lead.name}}',
    text: '{{lead.name}}, {{lead.phone}} — связаться: {{lead.contact}}\n\n{{capsule}}\n{{items}}\nИтого: {{total}}\n\nЗаявка в админке: {{adminUrl}}',
  }),
  'premium.lead_telegram': def({
    group: 'Премиум и стилист',
    title: 'Премиум-заявка: ссылка на Telegram',
    description: 'Покупателю с аккаунтом, если в заявке выбран Telegram: ссылка привязывает чат с менеджером.',
    vars: { name: 'Имя', 'lead.no': 'Номер заявки', telegramUrl: 'Ссылка «Открыть Telegram»', days: 'Сколько дней действует ссылка' },
    required: ['telegramUrl'],
    sample: { name: 'Елена', 'lead.no': '№ 12', telegramUrl: 'https://t.me/example_bot?start=lead_TEST', days: '7' },
    subject: 'Заявка {{lead.no}}: менеджер ответит в Telegram',
    text: 'Здравствуйте, {{name}}!\n\nЗаявка {{lead.no}} на премиум-капсулу принята. Менеджер ответит в Telegram — откройте чат с ботом {{brand}} и нажмите «Запустить»:\n\nОткрыть Telegram: {{telegramUrl}}\n\nСсылка одноразовая и действует {{days}} дн.',
  }),
  'premium.lead_message': def({
    group: 'Премиум и стилист',
    internal: true,
    title: 'Премиум-заявка: сообщение клиента',
    description: 'Сотрудникам раздела «Заявки премиум», когда клиент написал в Telegram (одно письмо, пока сообщения не прочитаны). Если их нет — на ALERT_EMAIL.',
    vars: { 'lead.name': 'Имя клиента', 'lead.no': 'Номер заявки', text: 'Текст сообщения', adminUrl: 'Заявка в админке' },
    required: ['adminUrl'],
    sample: { 'lead.name': 'Елена', 'lead.no': '№ 12', text: 'А можно халат на размер больше?', adminUrl: 'https://example.ru/admin/premium/TEST' },
    subject: '[{{brand}}] Сообщение по заявке {{lead.no}}: {{lead.name}}',
    text: '{{lead.name}} написал(а) в Telegram по заявке {{lead.no}}:\n\n{{text}}\n\nОтветить: {{adminUrl}}',
  }),
  'stylist.answer': def({
    group: 'Премиум и стилист',
    title: 'Ответ стилиста',
    description: 'Покупателю, когда стилист ответил на вопрос из профиля.',
    vars: { answer: 'Текст ответа', profileUrl: 'Ссылка на профиль' },
    required: ['answer'],
    sample: { answer: 'Вам подойдут холодные оттенки синего и графит.', profileUrl: 'https://example.ru/account' },
    subject: 'Стилист ответил на ваш вопрос',
    text: 'Ответ стилиста:\n\n{{answer}}\n\nВсе ответы — в профиле: {{profileUrl}}\nДоступ стилиста к вашей анкете и фото закрыт.',
  }),

  // ─── персональные данные и система ─────────────────────────────────────
  'privacy.account_deleted': def({
    group: 'Персональные данные',
    title: 'Аккаунт удалён',
    description: 'После удаления аккаунта покупателем или администратором.',
    vars: {},
    required: [],
    sample: {},
    subject: 'Аккаунт удалён — {{brand}}',
    text: 'Ваш аккаунт и персональные данные профиля удалены. Сведения о заказах хранятся для бухгалтерского учёта.',
  }),
  'privacy.photos_deleted': def({
    group: 'Персональные данные',
    title: 'Фото удалены по сроку хранения',
    description: 'Раз в сутки: фото анкеты удаляются у неактивных больше 12 месяцев.',
    vars: {},
    required: [],
    sample: {},
    subject: 'Фото удалены — {{brand}}',
    text: 'Вы не заходили в аккаунт больше года, поэтому фото из анкеты удалены, как обещано в согласии. Профиль и заказы сохранены.',
  }),
  'staff.signal': def({
    group: 'Сотрудники',
    internal: true,
    title: 'Сигнал сотруднику',
    description: 'Новая заявка поставщика, товары на модерации, возврат, смена реквизитов и другое. Сотрудникам, которым открыт раздел; если их нет — на ALERT_EMAIL.',
    vars: { title: 'Что случилось', body: 'Подробности (может быть пусто)', link: 'Раздел или карточка в админке', settingsUrl: 'Где выключить лишние сигналы' },
    required: ['title', 'link'],
    sample: {
      title: 'Новая заявка поставщика: ООО «МедТекс»', body: 'Ассортимент: медицинские костюмы и халаты.\nКонтакты — в заявке.',
      link: 'https://example.ru/admin/applications', settingsUrl: 'https://example.ru/admin/security#notifications',
    },
    subject: '[{{brand}}] {{title}}',
    text: '{{title}}\n\n{{body}}\n\nОткрыть: {{link}}\n\n—\nКакие письма получать: {{settingsUrl}}',
  }),
  'system.alert': def({
    group: 'Система',
    internal: true,
    title: 'Алерт дежурному',
    description: 'На ALERT_EMAIL: сбои вебхуков оплаты, расхождения сверки и т. п.',
    vars: { subject: 'Тема алерта', text: 'Подробности' },
    required: ['subject', 'text'],
    sample: { subject: 'Сверка платежей: 1 расхождение', text: '100123: оплачен в платёжке, у нас «ждёт оплаты» — потерян вебхук' },
    subject: '[{{brand}}] {{subject}}',
    text: '{{text}}',
  }),
} as const;

export type MailTemplateKey = keyof typeof MAIL_TEMPLATES;
/** Значения переменных шаблона K (числа приводятся к строке) */
export type MailVars<K extends MailTemplateKey> = { [V in keyof (typeof MAIL_TEMPLATES)[K]['vars']]: string | number | null | undefined };

const TOKEN = /\{\{\s*([\w.]+)\s*\}\}/g;

/** Переменные, встречающиеся в строке */
export function tokensOf(s: string): string[] {
  return [...s.matchAll(TOKEN)].map((m) => m[1]);
}

/**
 * Проверка темы и текста: неизвестные переменные, незакрытые скобки и удалённые обязательные переменные — ошибки
 * по полям (как у форм: { subject?: string, text?: string }).
 */
export function validateTemplate(key: MailTemplateKey, subject: string, text: string): Record<string, string> {
  const d = MAIL_TEMPLATES[key] as Def;
  const known = new Set([...Object.keys(d.vars), ...Object.keys(GLOBAL_VARS)]);
  const errors: Record<string, string> = {};
  for (const [field, value] of [['subject', subject], ['text', text]] as const) {
    const unknown = [...new Set(tokensOf(value).filter((t) => !known.has(t)))];
    if (unknown.length) errors[field] = `Неизвестные переменные: ${unknown.map((t) => `{{${t}}}`).join(', ')}`;
    else if (/\{\{|\}\}/.test(value.replace(TOKEN, ''))) errors[field] = 'Незакрытая подстановка — переменная пишется как {{имя}}';
  }
  const used = new Set([...tokensOf(subject), ...tokensOf(text)]);
  const missing = d.required.filter((r) => !used.has(r));
  if (missing.length && !errors.text) errors.text = `Обязательные переменные нельзя удалить: ${missing.map((t) => `{{${t}}}`).join(', ')}`;
  return errors;
}

/** Подстановка: неизвестное и пустое — пустая строка; тройные переводы строк от пустых блоков схлопываются. */
export function renderTemplate(subject: string, text: string, vars: Record<string, string | number | null | undefined>) {
  const sub = (s: string) => s.replace(TOKEN, (_, name: string) => (vars[name] == null ? '' : String(vars[name])));
  return {
    // В теме переводы строк недопустимы (заголовок письма): название товара или причина могли их содержать
    subject: sub(subject).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim(),
    text: sub(text)
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  };
}

export type MailTemplateDef = Def;
