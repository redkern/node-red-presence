# ТЗ: @redkern/node-red-presence

Статус: підготовка 1.0.0; командна перевірка на dev-master ще потрібна. Формат як у ТЗ інших пакетів redkern, вимоги `PRS-*`.

## 1. Мета

Видимість спільної роботи в редакторі Node-RED, де кілька розробників правлять один master: хто в якому tab,
у кого незадеплоєні зміни в якому tab, і м'який claim на tab. Мета: побачити конфлікт до deploy, а не в merge-діалозі.

## 2. Рішення

- Editor plugin + невелика рантайм-частина. Стан у пам'яті master: на кожен тип інстансу один master, Redis не
  потрібен; після рестарту стан відновлюється з heartbeat-ів.
- Передаються лише імена користувачів, ID tabs і мітки часу. Вміст флоу і змін не передається.
- Без adminAuth плагін вимкнений: анонімна присутність не має сенсу і не є безпечною.
- М'який claim за замовчуванням нічого не блокує, лише попереджає і фіксує.

## 3. Неймінг

| Що | Значення |
| --- | --- |
| npm / GitHub | `@redkern/node-red-presence` / `redkern/node-red-presence` |
| Тип пакета | Node-RED plugin (runtime + editor), node types не реєструє |
| Env | `REDKERN_PRESENCE_ENABLED`, `REDKERN_PRESENCE_CLAIM_TTL_HOURS`, `REDKERN_PRESENCE_MODE` |
| Роути | `/redkern/presence/*` через kit, права `redkern.presence.read`, `redkern.presence.write` |
| Comms topic | `redkern/presence` |
| Логи | `[redkern:presence]` |

Node.js ^22, ^24 or >=26; Node-RED >= 4.1.0 < 6.0.0.

## 4. Налаштування

| Env | Дефолт | Зміст |
| --- | --- | --- |
| `REDKERN_PRESENCE_ENABLED` | `true` | Вимикає плагін |
| `REDKERN_PRESENCE_CLAIM_TTL_HOURS` | `4` | TTL claim-у, 1-24 |
| `REDKERN_PRESENCE_MODE` | `warn` | У 1.0.0 доступний лише `warn`; `enforce` відкладено до підтвердження pre-deploy hook |

- PRS-CFG-1. Без adminAuth у settings.js плагін не реєструє роути, sidebar показує причину. *Перевірка:* integration.

## 5. Присутність

- PRS-HB-1. Editor надсилає heartbeat `POST /redkern/presence/heartbeat` кожні 10 с і при зміні активного tab-а:
  `{ sessionId, activeTab, dirtyTabs: [id...] }`. `sessionId` випадковий на вкладку браузера. *Перевірка:* unit.
- PRS-HB-2. Користувач визначається на сервері з `req.user` adminAuth; поле користувача від клієнта ігнорується.
  *Перевірка:* integration (підміна імені в тілі не діє).
- PRS-HB-3. `dirtyTabs` рахується в редакторі з `RED.nodes`: tabs, у яких є змінені, додані, видалені або переміщені
  ноди, і змінені властивості самого tab-а. Список обмежений 500 ID. *Перевірка:* unit на фікстурі.
- PRS-HB-4. Сесія без heartbeat 30 с вважається закритою. Сервер тримає не більше 200 сесій; понад ліміт
  найстаріші витісняються з `warnOnce`. *Перевірка:* unit.
- PRS-HB-5. Після кожної зміни стану сервер публікує повний знімок через `RED.comms.publish('redkern/presence', ...)`
  не частіше ніж раз на секунду (злиття змін). *Перевірка:* unit.

## 6. Claim

- PRS-CL-1. `POST /redkern/presence/claim { tab, reason, ticket? }` ставить claim; на tab один claim. Повторний claim
  власником продовжує TTL; claim на чужий tab дає 409 `CLAIMED` з власником. *Перевірка:* unit.
- PRS-CL-2. Claim знімається вручну (`DELETE`), після deploy власника, що містить зміни в цьому tab-і (за опцією,
  дефолт увімкнено), або за TTL. Користувач із правом `redkern.presence.admin` може зняти чужий claim з обов'язковою причиною.
  *Перевірка:* unit, integration.
- PRS-CL-3. Claims зберігаються в `<userDir>/.redkern-presence/claims.json` (атомарний запис), щоб пережити рестарт
  master; сесії присутності не зберігаються. Файл поза проєктом, у Git не потрапляє. *Перевірка:* integration.
- PRS-CL-4. `ticket` відповідає `^[A-Z][A-Z0-9]+-\d+$`; невалідний дає 400. *Перевірка:* unit.

## 7. Попередження і фіксація

- PRS-WARN-1. Відкриття tab-а з чужими незадеплоєними змінами або чужим claim-ом показує банер над canvas з іменем
  і часом. *Перевірка:* рев'ю.
- PRS-WARN-2. Перша зміна в такому tab-і показує повідомлення `RED.notify` один раз на сесію і tab.
  *Перевірка:* рев'ю.
- PRS-WARN-3. Після кожного deploy (`flows:started`) рантайм визначає змінені tabs і користувача deploy (подія
  `flows.set` audit-логу Node-RED, як у splitter). Якщо змінено tab під чужим claim-ом, власник claim-у отримує
  повідомлення в редакторі, а подія `CLAIM_OVERRIDDEN` пишеться в лог (і в audit splitter-а, якщо встановлений).
  *Перевірка:* integration.
- PRS-WARN-4. Режим `enforce`: deploy зі змінами в чужому claimed tab вимагає підтвердження з причиною, або
  відхиляється рантаймом, залежно від результату spike. *Перевірка:* integration (лише якщо режим реалізовано).

## 8. Editor

- PRS-UI-1. Sidebar «Presence»: користувачі, їхній активний tab, tabs з незадеплоєними змінами, claims з TTL;
  кнопки claim/release для активного tab-а. Клік відкриває tab. *Перевірка:* рев'ю.
- PRS-UI-2. Мітки на tab bar (ініціали, значок claim-у) лише як необов'язкова декорація без зміни структури DOM;
  якщо елемент tab-а не знайдено, нічого не відбувається. Основний інтерфейс у sidebar. *Перевірка:* рев'ю на NR 4.1 і 5.x.
- PRS-UI-3. Інтеграція з `flow-folders`, якщо встановлено: у sidebar групування за папками. *Перевірка:* рев'ю.
- PRS-UI-4. Вигляд за дизайн-кодом; рядки в message catalog (en-US, uk). *Перевірка:* `check:editor`.

## 9. Відповідність стандартам

- PRS-NR-1. Правила [Node-RED Creating Nodes](https://nodered.org/docs/creating-nodes/) за переліком KIT-NR-1..17
  стандарту kit; `npx node-red-dev validate` у CI без помилок. Роути лише через kit. *Перевірка:* CI.

## 10. Критерії приймання

1. Два користувачі в одному tab-і бачать один одного протягом 10 с; закрита вкладка зникає за 30 с.
2. Незадеплоєна зміна користувача A показується в B як «зміни в tab X» без передачі вмісту.
3. Підміна імені користувача в тілі heartbeat не впливає на результат.
4. Deploy користувача B у tab під claim-ом A дає повідомлення A і `CLAIM_OVERRIDDEN` у лозі.
5. Claim переживає рестарт master; сесії ні.
6. Без adminAuth плагін вимкнений, роутів немає.

## 11. Spike перед alpha.1 — результат

1. `flows:starting` виникає після прийняття deploy, тому це не pre-deploy hook. Безпечного runtime hook для
   відхилення deploy не підтверджено; обгортання `core:deploy-flows` не використовується. `enforce` не входить у 1.0.0.
2. Audit-подія `flows.set` доступна через `RED.log.addHandler` і містить `req.user`; користувач зіставляється з
   наступним `flows:starting` за типом deploy.
3. Перевірено `node.changed`, `workspace.changed`, базове порівняння ID/`z` для доданих, видалених і переміщених нод.
4. Tab DOM IDs залежать від внутрішньої структури редактора; опційні позначки на tab bar не використовуються.
   Основний інтерфейс і попередження реалізовані в sidebar та над canvas.

## 12. Етапи

| Версія | Обсяг |
| --- | --- |
| 1.0.0-alpha.1 | heartbeat, присутність, sidebar |
| 1.0.0-beta.1 | незадеплоєні зміни, claims, банери, PRS-WARN-3 |
| 1.0.0-rc.1 | перевірка командою на dev-master |
| 1.0.0 | після командної перевірки: scope вимог, перевірки NR 4.1/5.x, режим `warn` |
| 1.1.0 | `enforce`, лише якщо з'явиться підтверджений pre-deploy hook |

## 13. Відступи (KIT-NR-17)

Адміністративне зняття claim-а додатково перевіряє scope токена через middleware
`RED.auth.needsPermission` перед маршрутом kit: kit не передає scope в обробник.

## 14. Відкриті питання

1. Хто отримує `redkern.presence.admin`: лише Tech Lead чи всі сеньйори?
2. Чи дублювати `CLAIM_OVERRIDDEN` у Slack-канал команди?
