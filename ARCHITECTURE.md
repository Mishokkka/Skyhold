# ARCHITECTURE.md — Контракт простоты FBL Skyhold Manager

Этот документ — главный архитектурный контракт модуля `fbl-skyhold` (Foundry VTT V13/V14, система `forbidden-lands`). Он обязателен для ИИ-разработчиков и ревьюеров (включая CodeRabbit) и дополняет операционные правила из `AGENTS.md`.

---

## 1. Игровая реальность и базовые ограничения

Skyhold — клиентский модуль Foundry VTT без собственного сервера и без серверных транзакций.

* **Один стол, одна основная вкладка ГМа.** В обычной игре активный ГМ ведёт сессию в одной вкладке браузера. Вторичные ГМы поддерживаются существующим маршрутом `gm-write-authority.js`, но развивать распределённую многомастерную синхронизацию запрещено.
* **Модель доверенного стола.** Игроки не взламывают модуль через DevTools и не подделывают пакеты `game.socket`. Защита от преднамеренного взлома, приватные серверные хранилища и криптографическая верификация вне области задач.
* **Настоящие дефекты, с которыми мы боремся:**
  1. Потеря или порча сохранений поселения.
  2. Дублирование или исчезновение предметов, партий еды и серебра при операциях со складом, торговлей и `Actor`/`Item`.
  3. Рассинхрон фаз времени (`Calendaria` ↔ десятник ↔ `sharedMarkets` ↔ `transportV2`).
  4. Случайная утечка скрытых GM-данных (`visibility: "gm"`, `gmOnly`) в обычных окнах игроков или в общем чате.
* **Совместимость и нулевые runtime-зависимости:**
  * Основной рабочий таргет — Foundry `13.351` / Forbidden Lands `13.0.5`, с сохранением совместимости с Foundry V14 (`14.364` / `14.0.4`).
  * Любые различия API V13/V14 изолируются строго в `scripts/integrations/foundry-runtime.js`.
  * Новые production-зависимости и `socketlib` запрещены (транспорт — нативный `game.socket`, канал `module.fbl-skyhold`).

---

## 2. Принцип простоты: «Заморозка сложности + Fail-Fast»

### Что НЕ ломаем (существующий фундамент)
Уже реализованные и покрытые тестами механизмы сохраняются как есть, без переписывания ради рефакторинга:
* Разделённое хранилище настроек мира: `skyholdMeta`, `skyholdHoldings`, `skyholdCatalog` + резервный снимок `skyholdData` (`split-storage.js`, `storage-commit.js`) и проверка версии схемы без тихих миграций на чтении (`assertSupportedWorldData`).
* Единая локальная очередь записи `write-queue.js` на стороне `activeSkyholdGm()`.
* Текущие контракты сокетов (`socket.js`, `ship-socket.js`, `politics-socket.js`) с `operationId`, `expectedRevision` и идемпотентностью обменов `Actor`/`Item` через `flags["fbl-skyhold"].storageOperationId`.

### Что ЗАПРЕЩЕНО добавлять (потолок сложности)
* Распределённые блокировки в настройках мира или БД Foundry.
* Новые журналы автовосстановления, фоновые демоны дозаписи и циклические ретраи.
* Хранение состояния сверки/очередей в `localStorage`, `sessionStorage` или `IndexedDB` браузера.
* Новую бизнес-логику в старом diff-валидаторе `scripts/data/player-write-guard.js`: его правим только при багах в существующих путях; все новые действия игрока реализуем строго как типизированные команды через `scripts/apps/*-operation-executor.js`.
* «Тихое» проглатывание ошибок с подменой результата или автоматической перезаписью пользовательских данных.

### Единый протокол сбоев (игровые сценарии)
Когда операция затрагивает несколько шагов (например, передача снаряжения со склада в инвентарь персонажа или проведение десятника с обновлением `Calendaria` и перевозок), действуем по трём правилам:

1. **Локальная сериализация и проверка до записи (Fail-Fast).**
   Все мутации на стороне authority-GM проходят через `write-queue.js`. Если не сходятся `expectedRevision`, права доступа, остаток ресурса или казна — операция отклоняется сразу, до любых изменений.
2. **Подтверждённый частичный сбой → явный whisper ГМу в чат.**
   *Пример:* предметы уже созданы на `Actor`, но списание со склада не удалось (или компенсация вернула ошибку). Модуль не запускает скрытые циклы починки — он фиксирует факт и отправляет подробный whisper ГМу через `createHoldingChatMessage` (что именно успело примениться, что упало и что ГМу нужно проверить/поправить руками).
3. **Неизвестный исход (`OUTCOME_UNKNOWN`) → явное предупреждение в UI.**
   *Пример:* игрок нажал «купить/передать», а сокет отвалился по таймауту (8 с) — неизвестно, успел ли ГМ применить операцию. Модуль не повторяет операцию вслепую сверх штатного контракта с `operationId` и показывает пользователю понятное предупреждение в интерфейсе: *«Статус операции неизвестен — проверьте склад/казну перед повторной отправкой»*.

---

## 3. Карта двух зон ответственности

### Зона А — Критичная игровая логика (строгий контроль)
Ошибка здесь ломает экономику, сохранения, время мира или раскрывает секреты ГМа.

| Подсистема | Пути в репозитории | Главные инварианты |
|---|---|---|
| Хранилище и нормализация | `scripts/data/{store,split-storage,storage-commit,commit-preparation,write-queue,storage-format,normalizers}.js`, `scripts/data/normalizers/**` | Атомарность коммита разделов; нормализация не стирает пользовательские настройки; нет тихих миграций на чтении |
| Сокеты, authority и права | `scripts/data/{authority,gm-write-authority,socket,ship-socket,politics-socket,socket-auth,holding-permissions,politics-permissions,access-guard,player-write-guard,entity-identity,operations}.js` | Игрок никогда не пишет в world settings напрямую; `activeSkyholdGm()` детерминирован; GM-only данные не попадают в ответы/чат игроков |
| Исполнители операций и `Actor`/`Item` | `scripts/apps/*-operation-executor.js` (для зданий — `scripts/apps/building-operation-executor.js` и `scripts/apps/domains/building-commands/**`), `scripts/apps/domains/finance/storage/item-document-domain.js` | Идемпотентность по `operationId` / `storageOperationId`; fail-fast; явный whisper ГМу при подтверждённом частичном сбое |
| Оркестрация и чистые расчёты | `scripts/workflows/**`, `scripts/core/**`, `scripts/engines/**` (включая `scripts/engines/production/**` для v74) | Чистые функции без зависимости от DOM и `ApplicationV2`; предпросмотр (preview) никогда не мутирует состояние мира; пакет десятников считается последовательно и пишется атомарно |
| Финансовые и боевые расчёты в доменах | `scripts/apps/domains/events/economy-events.js`, `scripts/apps/domains/finance/economy-domain.js`, `scripts/apps/mass-combat/{calculator,round-resolution,casualties,damage,supplies}.js` | Корректность FIFO-партий, казны, зарплат, перевозок `transportV2` и потерь в массовом бою; не раздувать `economy-domain.js` новой логикой |
| Интеграции | `scripts/integrations/foundry-runtime.js`, `scripts/integrations/calendaria-bridge.js` | Совместимость V13/V14; мягкая деградация при отсутствии модуля `Calendaria` (фолбэк на `gm.calendaria.lastQd`, 1 десятник = 40 QD) |

### Зона Б — Обычный UI и отображение (лёгкий контроль)
Ошибка здесь портит удобство или вёрстку, но не искажает данные мира.

* **Файлы:** `scripts/apps/{skyhold-app,lazy-apps,lazy-styles,template-preload,ui-review-app,ships-view-state}.js`, вторичные `*-app.js`, `scripts/apps/editors/**`, `scripts/apps/common/**`, `scripts/apps/events/**`, `scripts/apps/buildings/**`, `scripts/apps/building-routes.js`, `scripts/apps/domains/{ui-domain,building/rows-domain}.js`, `scripts/generators/**`, `templates/**`, `styles/**`.
* **Правила зоны:**
  * Бизнес-расчёты и мутации данных не пишутся прямо в render/DOM-хендлерах — вызываются функции из `engines/`, `workflows/` или `*-operation-executor.js`.
  * Сохраняем границы ленивой загрузки (`lazy-apps.js`): тяжёлые вторичные окна (рынок, десятник, массовый бой, редактор графа маршрутов) не должны попадать в стартовый граф импортов.
  * При перерисовке `ApplicationV2` сохраняем состояние вкладок, скролл и фокус; удалённые обновления откладываются только при фокусе в редактируемом поле (`input`/`select`/`textarea`) и автоматически дорисовываются на `focusout` (`render-scheduler.js`); скрытые владения и GM-строки не рендерятся игроку.
  * Для CSS действуют контракты `npm run css:check`: 0 `!important`, цвета только через `--fbls-*` из `styles/parts/skyhold-variables.css`, файлы не больше 700 строк, без «заплаточных» файлов `fix`/`patch`/`final`.

---

## 4. Правила роста кодовой базы (против монолитов)

1. **Не кормить крупные файлы.** В модуле есть исторически крупные файлы (`economy-domain.js`, `route-graph-editor.js`, `player-write-guard.js`, `resident-domain.js`, `skyhold-app.js`). При добавлении новой механики выделяй чистый расчёт в `scripts/engines/` или отдельный хелпер, а в крупном файле оставляй только тонкую связку.
2. **Не расширять `this`-магию.** Новые модули не должны зависеть от неявных полей `this` через `assignDomainGroup` — передавайте зависимости явно параметрами.
3. **Каталоги данных — отдельно от логики.** Гигантские справочники (`scripts/data/building-template-catalog/approved.js`, `building-worker-profile-data.js`, `random-events.js`, `examples/content-packs/*.json`) содержат только данные; логику обработки держим в `core/` и `engines/`.
4. **Проверка перед завершением.** Каждое изменение в Зоне А сопровождается узким профильным прогоном тестов (`suite:storage`, `suite:economy`, `tenday:check`, `transport:check`, `compat:check` и т.д. — см. `AGENTS.md`), а при затрагивании живых окон/сокетов — коротким чек-листом ручной проверки в Foundry V13/V14.
