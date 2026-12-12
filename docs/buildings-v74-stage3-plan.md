# FBL Skyhold v74 — Детальный план Этапа 3 (3А → 3А+ → 3Б → 3В), Этапа 4 и живого смоук-теста

Опорный дизайн-контракт: `docs/buildings-v74-design-contract.md` (Этапы 1, 2 и 3А завершены и влиты в `main`: PR #34, PR #35, PR #36).

## Общий принцип разбивки

Этап 3 выполняется последовательными шагами (**3А → 3А+ → 3Б → 3В**), из которых **только `3В` переключает живой runtime мира**:
- **3А *(завершён, PR #36)* — Базовые команды и стыки (параллельно, `v73` жив и зелёный):** единый командный фасад `building-operation-executor.js` (5 команд без регистрации в `v73`) + 3 системных стыка (нормализатор журнала склада, чистое правило «Бюро кадров», реальный адаптер стройбригад).
- **3А+ — Полное покрытие команд ГМа, каталог чертежей и чистая модель карточки (параллельно, `v73` жив и зелёный):** закрывает разрыв между 3А и 3Б до написания UI — расширяет `gm-building-modify`, добавляет GM-команду каталога `gm-template-modify`, выносит единый дескриптор редактируемых полей (для сервера и UI) и лёгкую чистую модель чтения карточки `describeBuildingCardV74`.
- **3Б — Новый тонкий UI зданий (параллельно, без записи и без включения в `v73`):** новые `ApplicationV2` окна и шаблоны в `scripts/apps/buildings/` и `templates/buildings/`, порты `dispatch(command)` и навигации (DI вместо прямого импорта `store.js`/executor), генерация фикстур из реальных пресетов Этапа 2 + `tenday-v74`, ленивый CSS редактора, проверка ГМ/игрока и запрет техжаргона.
- **3В — Атомарное переключение (Cutover на `v74`, сабстек `3В-1`..`3В-4` в одной интеграционной ветке → одно слияние в `main`):** переключение схемы, каталога, пресетов, импорта, десятника, труда, всех входов UI/уникальных окон и синхронное удаление веток зданий из `player-write-guard.js`, `perf:budget`, затем живой смоук-тест в Foundry V13/V14.
- **Этап 4 — Чистка недостижимого мёртвого кода, финальный полиш и `perf:budget`.**

---

## Таблица покрытия записей (v73 → v74)

Каждое действие старого редактора зданий, браузера шаблонов и уникальных окон привязано к конкретному каналу в `v74`:

| Источник / группа полей | Роль | Целевой канал в `v74` | Шаг | Примечания |
|---|---|---|---|---|
| Публичное описание (`name`, `notes`, `description`, `icon`, `img`), настройки операций в рамках ГМа, `preferredRoomId` | Игрок (`playersCanEditBuildings`) / ГМ | `instance-edit` (`patch`), `production` (`configure`, `setCraftMode`, `startSowing`, `cancelCraftBatch`, `cancelAllCraftBatches`) | 3А | Allowlist выносится в общий дескриптор в 3А+ |
| Порядок карточек зданий во владении (`reorder`) | Игрок (`playersCanEditBuildings`) / ГМ | `instance-edit` (`reorder`) | 3А+ | Перестановка только видимых отправителю зданий (или полный список для ГМа) |
| Планирование, отмена стройки, бросок стройбригады, старт ремонта (ГМ) | Игрок / ГМ | `construction` (`plan`, `cancel`, `roll`, `startRepair`) | 3А | Готово в PR #36 |
| Снос здания (с превью партий, посевов, стада, резервов и труда) | Игрок / ГМ | `demolition` (`demolish`) | 3А | Готово в PR #36 |
| Вместимость склада/жилья (`0 = безлимит`), лимит труда (`labor.capacityQd`), состав `operations` | Только ГМ | `gm-building-modify` (`patch`) | 3А | Готово в PR #36 |
| ГМ-поля экземпляра: `visibility`, `audioTrack`, `contents`, `constructionCrewId`, `repeatSettlementEffects`, `lifecycle`/`condition`/`buildProgress`/`buildTarget`/`buildDifficulty`/`materialCosts`/`repair`, `baseUpkeepMonthlyCopper`, `operatingUpkeepMonthlyCopper`, `wageDailyCopper`, `bonuses`, `requirements`, `requiredBuildingIds`, `requiredAnyBuildingIds`, `prerequisiteModes`, `defense`, `storage` (`profileId`/`preservationMultiplier`), `functions`, `activation`, `workerProfile`, `workerAdmissionOverrideIds`, `special` | Только ГМ | `gm-building-modify` (`patch`, расширение) | 3А+ | При деактивации/разрушении или сужении допуска — пересчёт и подтверждение отзыва труда |
| Каталог чертежей: создание, правка, удаление, блокировка/видимость шаблонов (`data.catalog.buildings`) | Только ГМ | `gm-template-modify` (`create`, `patch`, `delete`, `toggleUnlock`) | 3А+ | `scope: "catalog"`, валидация `v74` (`normalizeBuildingProduction` + `validateBuildingContentPackV74`) |
| Назначение/снятие работников и планы труда в окне здания и уникальных окнах | Игрок / ГМ | `requestWorkforceOperation` (`workforce-plan-executor.js`) | 3В | Без изменений протокола; обновление целей на `describeBuildingWorkTargets` |
| Уникальные окна (`medical-app.js`, `fasti-shop-app.js`, `unique-buildings/base-app.js`): описание/поля здания | Игрок / ГМ | Адаптер поверх `instance-edit` / `gm-building-modify` | 3В | Особые предметные действия (лечение, покупки у Фасти) остаются в своих транзакциях |
| Ручной сбор (`collect-production-line`), `serviceProjects`, `building-editor-layout.js`, `building-catalog-migration.js` | — | **Снимается в `v74`** | 3В / 4 | В `v74` выпуск идёт на склад автоматически в десятнике; старая миграция каталога снимается в 3В |

---

## Шаг 3А *(завершён, PR #36)* — Команды и стыки

Реализовано и влито в `main` (`499a049`):
- `scripts/apps/building-operation-executor.js` и 5 доменных обработчиков (`construction`, `production`, `instance-edit`, `gm-building-modify`, `demolition`) + `resident-links.js`;
- нормализация опциональных `sourceId`/`functionId`/`visibility` в `scripts/data/normalizers/storage.js` и флаг `partialCommit` в `scripts/data/split-storage.js`;
- чистое правило «Бюро кадров» (`scripts/engines/economy/personnel-office.js`) и реальный адаптер стройбригад (`scripts/engines/production/construction.js`);
- контрактный тест `scripts/dev/production-v74-stage3a-check.mjs` (все 5 команд + 11 регрессий аудита и CodeRabbit).

---

## Шаг 3А+ — Полное покрытие ГМ-команд, каталог чертежей и модель карточки (ветка `feat/buildings-v74-stage-3a-plus`)

### Состав
1. **Расширение `gm-building-modify` и `instance-edit` (`reorder`):**
   - Поддержка всех оставшихся ГМ-полей экземпляра из таблицы покрытия (видимость, `audioTrack`, `contents`, `constructionCrewId`, `lifecycle`/`condition`/стройка/ремонт, финансы, бонусы/требования/пререквизиты, `defense`, параметры профиля хранения, `functions`, `activation`, `workerProfile`, `workerAdmissionOverrideIds`, `special`).
   - Любое изменение `lifecycle`/`condition`/`workerProfile`/`functions`, делающее текущие назначения труда недействительными, должно рассчитывать и подтверждать отзыв труда через `planBuildingLaborWithdrawal` (как и при уменьшении `labor.capacityQd` / правке `operations`).
   - `instance-edit` (`action: "reorder"`): безопасная перестановка порядка карточек зданий без раскрытия и без перемещения скрытых ГМ-зданий для не-ГМа.
2. **GM-команда каталога чертежей `gm-template-modify`:**
   - 6-й обработчик в `scripts/apps/building-operation-executor.js` (`scope: "catalog"`, только ГМ; `holdingId` необязателен для каталожных команд; идемпотентность через журнал метаданных/операций или `meta.catalogOperations`, проверка `expectedRevision`, `OUTCOME_UNKNOWN` + GM whisper).
   - Действия: `create`, `patch`, `delete` (с `confirmation()`), `toggleUnlock` (`unlocked`/`visibility`).
   - Обязательная валидация нового/изменённого шаблона через `normalizeBuildingProduction` и `validateBuildingContentPackV74` (запрет legacy-полей, дублей ID и дублей `fulfillsFunctions`).
3. **Общий дескриптор редактируемых полей (`scripts/apps/domains/building-commands/field-policy.js`):**
   - Единый декларативный список полей экземпляра и операций, доступных игроку (`playersCanEditBuildings`) и ГМу — используется одновременно в `instance-edit.js`, `production.js`, `gm-building-modify.js` и будущем UI 3Б.
   - Симметричный тест: каждое поле, объявленное доступным для роли в дескрипторе, реально принимается сервером, а любое поле вне allowlist игрока — отклоняется.
4. **Лёгкая чистая модель чтения карточки здания (`scripts/apps/domains/building/card-model-v74.js`):**
   - Чистая функция `describeBuildingCardV74(holding, building, user, { workTargets, lastReport })` — **без** импорта тяжёлых движков (`tenday-v74.js`, `cycle.js`, `craft.js`, `livestock.js`, `agriculture.js`), допустимая в стартовом графе загрузки.
   - Проверяет `canReadWorkTarget` до сборки строк; возвращает проекцию для вкладки «Здания»: показатели «Запланировано / Выделено QD / Сработало / Не хватает», статус «выполняется сейчас» vs «в плане на десятник», следующий срок, человеческую причину простоя, бейджи функций/состояния и доступные контекстные действия для роли.

### Строгие границы безопасности 3А+
- `SKYHOLD_SCHEMA_VERSION` остаётся **`73`**, `TEMPLATE_CATALOG_VERSION` остаётся **`20`**.
- `building-operation-executor.js` по-прежнему **не** регистрируется в живых сокетах/UI `v73`.
- Не трогать `approved.js`, `default-skyhold-data.js`, `content-packs.js`, `normalizers/building.js`, `player-write-guard.js` и живой UI зданий.

### Приёмка 3А+
- Расширенный тест `scripts/dev/production-v74-stage3a-check.mjs` (или `production-v74-stage3a-plus-check.mjs`):
  - все новые ГМ-поля `gm-building-modify` (вкл. отзыв труда при деактивации/сужении `workerProfile`), `instance-edit.reorder` (ГМ и игрок со скрытыми зданиями), все 4 действия `gm-template-modify` (права, валидация, `confirmation` на удалении, повтор `operationId`, `expectedRevision`);
  - симметрия `field-policy.js` между UI-политикой и командным исполнителем;
  - `describeBuildingCardV74` на реальных прогонах пресетов Этапа 2 (`Laputa`, `Restoration`, `Magnific`) + скрытая операция в публичном здании, плюс проверка отсутствия импорта тяжёлых движков.
- Проверки: `npm run production:v74:stage3a:check`, `npm run production:v74-stage1:check`, `npm run production:v74:stage2:check`, `npm run suite:structure`, `npm run suite:data`, `npm run suite:storage`, `npm run suite:economy`, `npm run workforce:check`, `npm run content:check`, `npm run lazy:check`, `npm run compat:check`, `npm run docs:check`, `npm run lint`, `git diff --check`.

---

## Шаг 3Б — Новый тонкий UI зданий без записи (ветка `feat/buildings-v74-stage-3b`)

### Состав
1. **Тонкие `ApplicationV2` окна + чистые view-model + шаблоны:**
   - `scripts/apps/buildings/` и `templates/buildings/` (используя существующий `scripts/apps/domains/building/` для чистых моделей, без создания третьего параллельного каталога):
     - вкладка «Здания» поверх лёгкого `describeBuildingCardV74` (привычный облик; карточки с «Запланировано / Выделено QD / Сработало / Не хватает», «выполняется сейчас» vs «в плане на десятник», следующий срок, человеческая причина простоя);
     - единое окно экземпляра здания с **одной вкладкой «Производство»** вместо 4 старых (секции «Рецепты и партии», «Поле и урожай», «Стадо и уход», «Услуги и доход»; единый 4-позиционный переключатель режима рецепта; кнопки «Доделать / Прервать партию / Прервать все» с предпросмотром возврата, потерь и труда; предупреждение о закрытии окна уборки в многодесятниковом пакете; полноценные ГМ-секции на базе `field-policy.js` и `gm-building-modify`);
     - браузер шаблонов, «Паспорт чертежа» (`124 + 2` шаблона с возможностями в QD и всеми 4 секциями) и ГМ-редактор чертежа поверх `gm-template-modify`.
   - Никакого технического жаргона в UI для игрока (§6.1 контракта) и никакого `building-editor-layout.js`.
2. **Порты команд и навигации (DI, без прямого импорта `store.js` / executor):**
   - Все новые окна получают `{ dispatch, openWorkforcePlanner, openUniqueBuilding }` через внедрение зависимостей. В 3Б это тестовые заглушки / локальный фикстурный runner, в 3В — маршрутизация через `store`/`socket` и живые окна.
   - Статический запрет импорта `building-operation-executor.js` и `store.js` из `scripts/apps/buildings/**`.
   - Единый клиентский протокол команд:
     - действия с подтверждением (`demolition`, `construction.cancel`, `cancelCraftBatch`, `cancelAllCraftBatches`, `gm-template-modify.delete`, трудозатратные правки `gm-building-modify`) сначала вызывают `preview: true`, затем те же `args` с `confirmed: true` и полученным `token`;
     - на каждое намерение генерируется новый `operationId`; кнопка блокируется на время выполнения (защита от двойного клика);
     - на `CONFLICT` окно перерисовывается, черновик формы сохраняется; новый предпросмотр — только по явному повторному действию пользователя;
     - на `OUTCOME_UNKNOWN` автоповтор запрещён (только явный ручной повтор с тем же `operationId` и предупреждение без технических кодов).
3. **Навигация, фокус и загрузка/CSS:**
   - Сохранение владельца окна, вкладки, скролла и фокуса при перерисовке, закрытии дочернего окна и возврате из `openWorkforcePlanner({ holdingId, sourceId, functionId, returnTo })` (`window-focus-keeper.js`).
   - Разделение на лёгкую стартовую часть (`card-model-v74.js` и карточный рендер без тяжёлых движков) и ленивые окна (экземпляр, браузер/паспорт/редактор чертежей).
   - Отдельная группа частичных шаблонов в `scripts/apps/template-preload.js` и ленивый CSS редактора по правилам `styles/README.md` (ноль `!important`, только `--fbls-*`, файлы < 700 строк; **не** добавлять в `styles/parts/skyhold-current-owners.css` и `styles/skyhold.css`).
   - Обновить `scripts/dev/lazy-boundary-check.mjs`: запретить статическое попадание в startup-граф всех модулей `scripts/apps/buildings/**` (кроме лёгкого рендера карточек) и тяжёлых движков `tenday-v74`/`cycle`/`craft`/`livestock`/`agriculture`.

### Строгие границы безопасности 3Б
- Никакой кнопки, GM-настройки или публичного API для запуска нового runtime в `v73`; живые маршруты `v73` и их тесты остаются зелёными.

### Приёмка 3Б
- Фикстуры для тестов **генерируются из реальных v74-пресетов Этапа 2** (`Laputa`, `Restoration`, `Magnific`) + прогон 1–2 десятников через `prepareTendaysV74`, плюс явный сценарий скрытой ГМ-операции внутри публичного здания.
- Автоматические проверки:
  - симметрия редактируемости с `field-policy.js` (ГМ и игрок);
  - отсутствие техжаргона (`операция`, `runLimit`, `drainOnly`, `functionId`, `fulfillsFunctions`, `sourceId`) в отрисованном HTML игрока;
  - отсутствие скрытых строк, предпросмотр отмены партии/сноса, обработка `CONFLICT` (с сохранением черновика) и `OUTCOME_UNKNOWN`, защита от двойного клика, восстановление вкладки и фокуса.
- Проверки: `npm run ui:check`, `npm run suite:ui`, `npm run css:check`, `npm run compat:check`, `npm run lazy:check`, `npm run perf:budget` (если затронут стартовый граф), `npm run lint`, `git diff --check`.

---

## Шаг 3В — Атомарное переключение (Cutover на `v74`) (интеграционная ветка `feat/buildings-v74-stage-3c`)

Работа ведётся **4 последовательными подшагами (`3В-1` → `3В-2` → `3В-3` → `3В-4`)** внутри одной интеграционной ветки `feat/buildings-v74-stage-3c` (с промежуточной проверкой каждого подшага) и **вливается в `main` одним атомарным PR**, чтобы `main` ни на один коммит не оставался в смешанном состоянии `v73/v74`.

### Подшаг 3В-1 — Схема, каталог, пресеты и импорт
1. `scripts/data/schema-version.js` → `74`; `scripts/data/building-template-version.js` → `21`.
2. Проверка `assertSupportedWorldData` **до** нормализации в `split-storage.js`, `storage-format.js`, `commit-preparation.js`: холодный старт, чтение и запись отвергают `v73` (и в split, и в `skyholdData`) с **нулём записей** во все 4 ключа; настоящий пустой мир отличается от старого сохранения; сохранены forward/rollback для `v74` и запрет восстановления из несовместимого снимка.
3. Развязать декларативный вход и активный экспорт в `building-templates.js` / `v74/building-catalog.js` (без цикла импорта). Переключить 3 пресета (`Laputa`, `Restoration`, `Magnific`), `default-skyhold-data.js`, `normalizers.js`, `normalizers/building.js`, `laputa-service.js`, `laputa-import.js`, `store.js:252`.
4. `content-packs.js` + `content-pack-importer.js`: отклонять legacy-здания на preview и Apply; сохранять паки без зданий. Снять с маршрута записывающий UI `building-catalog-migration.js` / `workflows/buildings/catalog-migration.js`.
5. **Обновление тестов на 3В-1:** обновить `split-storage-characterization-check.mjs`, `building-catalog-migration-characterization-check.mjs`, `build-building-catalog-reference.mjs` и `content-pack-characterization-check.mjs` под схему `74` / каталог `21`.

### Подшаг 3В-2 — Живой десятник
   - Часы и порча принадлежат одному циклу: не вкладывать `tenday-v74` в старый расчёт. Перенести обработку учреждений и резолюций, сохранить `residentPresenceDaysById` (`economy-domain.js:1592, 1620`) и форму `transportReview`, которую читает `tenday-app.js`.
   - В `ledger.js` сохранять `functionId` и историческую `visibility`; сериализовать `production` в `operation-payload.js` и `change-set.js`. В `economy-events.js:440` строить публичную проекцию до подсчёта строк и итогов чата.
   - Сквозной тест: 40/80 QD → Apply → reload → история, чат и склад у ГМа и игрока. Повторить просмотр после удаления скрытой платной службы публичного здания, включая погашение перенесённого долга.

1. Подключить `v74` производственный цикл в `scripts/workflows/tenday/prepare-single.js` и `scripts/apps/domains/events/economy-events.js`, сохранив readiness, calendar gate, сдвиг каждого периода, выздоровление/возраст, отложенные события, форму транспортного стопа и контракт `transport-operation-executor.js`.
2. Обновить `sequential.js`, `change-set.js`, `operation-payload.js`, `tenday-app.js`: preview, Apply и исторический отчёт показывают одинаковый результат с корректной проекцией ГМ/игрок; на Apply проверяются календарь, `sourceHash`, `dependencyHash`, отсутствие пересимуляции и дублей чата; при стопе на периоде №2 — ноль записей периода №1, рынков, перевозок и чата.
3. **Обновление тестов на 3В-2:** обновить `scripts/dev/transport-tenday-check.mjs:264` под `D1` на живом адаптере (привоз `startQd + 4`, прямой корм, цепочка «зерно → мельница → корм → стадо», без изменения ожиданий для еды, стройки и торговли); сохранить `finance-runtime-characterization-check.mjs:611`.

### Подшаг 3В-3 — Труд, соседние системы и журнал склада
1. `work-allocations.js` (ставки и OT) → `describeBuildingWorkTargets`; обновить `scripts/apps/domains/workforce-planner.js` **и** `workforce-task-state.js`; сверить `workforce-plan-executor.js`, `workforce-socket.js`, `workforce-plan.js`, `labor-mutations.js`. `WorkforcePlannerApp.open` принимает `{ sourceId, functionId, returnTo }` и обновляет цель и возврат даже у уже открытого окна.
2. Перевести реальные чтения legacy-полей в `politics-decision-context.js`, `settlement/control.js`, `mass-combat/targets.js`, `random-events.js`, `building/rows-domain.js`.
   В `politics-decision-context.js` исключить двойное начисление культуры от службы и старой функции.
3. `scripts/apps/domains/finance/storage-domain.js`: вызвать `projectStorageLogV74` до обрезки до 80 строк, группировки, названий и итогов; учитывать `(sourceId, functionId, visibility)` даже после сноса скрытого здания. В `scripts/apps/domains/finance/treasury-domain.js` заменить старый финансовый адаптер и дотянуть проекцию/итоги с учётом скрытых функций публичных зданий.
4. **Обновление тестов на 3В-3:** `workforce:check`, `workers:check`, `events:check`, `suite:combat`, `suite:economy`.

### Подшаг 3В-4 — Маршруты UI, сокет команд, уникальные окна и удаление старого guard
   - В `socket.js` разделить транспортный `requestId` каждого запроса и логический `operationId` действия: запоздалый preview не закрывает commit. На commit преобразовать `TIMEOUT` в `OUTCOME_UNKNOWN`. Второй, неавторитетный ГМ также отправляет команды authority-GM, без локальной записи.
   - Перевести `unique-buildings/base-app.js:175` на команды до удаления веток `player-write-guard.js:424`; сохранить проверки стройбригад (`:1160`). Обновить подключение в `scripts/main.js:38`, снять безусловную загрузку `buildingEditor` в `ui-review-app.js:96`.

1. Подключить `building-operation-executor.js` к authority-GM сокет-маршруту (`store.js` / `socket.js`) и передать реальный `dispatch` / `openWorkforcePlanner` / `openUniqueBuilding` в окна из 3Б.
2. Переключить все маршруты `skyhold-app.js`, `skyhold-tab-buildings.hbs`, `skyhold-tab-gm.hbs`, `building-events.js`, `child-window-domain.js`, `lazy-apps.js`, `template-preload.js`, `lazy-styles.js` (контекстное меню, стройка/отмена/бросок, создание из шаблона, назначение работников, порядок карточек, снос).
3. `template-browser.js`: переключить на новый браузер/паспорт/ГМ-редактор шаблонов (`gm-template-modify`) и dispatch уникальных окон.
4. Уникальные окна (`scripts/apps/unique-buildings/builtins.js`, `base-app.js`, `medical-app.js`, `fasti-shop-app.js`): подключить адаптер команд (см. таблицу покрытия) для изменяемых полей здания, сохранив лечение и покупки у Фасти.
5. GM-стенд (`ui-review-app.js`, `ui-review-editor-*`, `ui-review-building-samples.js`, `templates/ui-review-app.hbs`): заменить или снять **только** старые образцы зданий, сохранив корабли и прочие несвязанные образцы.
6. **Синхронно** с переключением последнего вызывающего UI удалить ветки зданий/стройки из `player-write-guard.js` (сохранив жителей, склад, оборону и пр.).
7. **Обновление тестов и полная приёмка 3В:**
   - Обязательны также `npm run production:v74:stage3b:check` и `npm run compat:check`.
   - Перенести проверки из `repository-contracts.mjs` (CSS, уникальные окна, точное покрытие action, Apply, нормализация и guard) и обновить `building-editor-*`, `unique-building-editor-check.mjs`.
   - Полный прогон: `npm run check`, `npm run ui:check`, `npm run css:check`, `npm run tenday:check`, `npm run content:check`, `npm run workforce:check`, `npm run lazy:check`, `npm run perf:budget`, `npm run docs:check`, `npm run lint`, `npm run production:v74-stage1:check`, `npm run production:v74:stage2:check`, `npm run production:v74:stage3a:check`.

---

## Этап 4 — Чистка недостижимого кода и финальный полиш

Рекомендуемая разбивка после мержа PR #39: **PR 4A-1** (недостижимый UI/HBS/CSS) → **PR 4A-2** (отцепление v73-якорей и удаление legacy-циклов) → **PR 4B** (финальный UI-полиш v74).

### 4A-1. Чистка полностью недостижимого UI, шаблонов и CSS (0 живых импортеров)
1. **Сначала перенести живые CSS-классы из старых файлов (критично — не ломать живые окна!):**
   - Из `styles/parts/current/skyhold-current-building-editor.css` вынести в собственные владельцы **14 живых классов** редактора аудиодорожки (`templates/building-audio-track-editor.hbs`: `.fbl-skyhold-building-audio-editor`, `.fbls-building-audio-*`) и уникальных окон `medical`/`fasti-shop` (`.fbls-editor-hero`, `.fbls-building-editor-card`, `.fbls-icon-button`).
   - Из `styles/parts/current/skyhold-current-building-editor-workers.css` вынести **8 живых классов** (`templates/unique-buildings/parts/medical-effective-types.hbs`: `.fbls-effective-type-line`, `.fbls-worker-profile-*`) в `styles/parts/unique-buildings/medical.css`.
   - Сохранить живые классы: весь `styles/parts/current/skyhold-current-building-toolbar.css` (10/10 живые — панель стройбригад в `skyhold-tab-buildings.hbs`), `.fbls-building-context-menu` и `.fbls-construction-card-actions` из `skyhold-current-building.css`, а также `styles/parts/unique-buildings/{medical,fasti-shop}.css`.
2. **Удалить 19 недостижимых runtime JS-файлов:**
   - Старый редактор зданий: `scripts/apps/editors/building-editor.js`, `scripts/apps/domains/building-editor-layout.js`, `scripts/apps/domains/building-editor-pickers.js`, `scripts/apps/domains/building-editor-tabs.js`, `scripts/apps/editors/production-economics-preview.js`, `scripts/apps/editors/worker-profile-editor.js` (если отдельный ГМ-редактор профилей не нужен сверх JSON-поля `workerProfile`).
   - Старый браузер шаблонов и мигратор каталога: `scripts/apps/editors/template-browser.js`, `scripts/apps/domains/building/template-browser-model.js`, `scripts/apps/editors/helpers.js`, `scripts/apps/editors/building-catalog-migration.js`, `scripts/workflows/buildings/catalog-migration.js`.
   - Отцепленные образцы `ui-review`: `scripts/apps/domains/ui-review-building-samples.js`, `scripts/apps/domains/ui-review-editor-layout.js`, `scripts/apps/domains/ui-review-editor-samples.js`.
   - Старые исполнители операций стройки/производства: `scripts/apps/construction-operation-executor.js`, `scripts/apps/production-operation-executor.js`, `scripts/workflows/economy/construction-cancellation.js`, `scripts/engines/economy/production-cancellation.js`, `scripts/engines/economy/production-economics.js`.
3. **Удалить 24 недостижимых HBS-шаблона:**
   - `templates/building-editor.hbs` и вся папка `templates/parts/building-editor/` (18 файлов);
   - `templates/building-template-browser.hbs`, `templates/building-catalog-migration.hbs`;
   - `templates/parts/ui-review-building-current.hbs`, `templates/parts/ui-review-building-proposed.hbs`, `templates/unique-buildings/parts/editor-tabs.hbs`.
4. **Удалить/подчистить старые CSS-владельцы:**
   - Убрать из `styles/parts/skyhold-current-owners.css` и удалить мёртвые файлы старого редактора (`skyhold-current-building-editor*.css`, `skyhold-current-production-editor.css`, `skyhold-current-building-cards.css`, `skyhold-current-building-card-details.css`), а также неподключённый `styles/skyhold-template-browser.css` + 4 файла `styles/template-browser/*.css`.
   - Подчистить мёртвые классы в `building-development.css`, `building-subsystems.css`, `skyhold-current-building.css`; убрать `.fbl-skyhold-building-editor` из `skyhold-foundry-bridge.css` и allowlist в `scripts/dev/css-audit.mjs`.
5. **Синхронно обновить тесты UI/редактора и `lazy-boundary-check.mjs`** (`building-editor-persistence-check.mjs`, `building-editor-window-check.mjs`, `template-browser-characterization-check.mjs`, `building-catalog-preview-check.mjs`, `building-catalog-migration-characterization-check.mjs`, `ui-behavior-characterization-check.mjs`, `resource-picker-characterization-check.mjs`, `save-status-characterization-check.mjs`, `repository-contracts.mjs`).

### 4A-2. Отцепление v73-якорей и удаление legacy-циклов
1. **Отцепить `unique-buildings/base-app.js` от `manager._prepareBuildingRow(...)`** (дать компактный проектор для уникальных окон):
   - После этого удалить `scripts/apps/domains/building/agriculture-domain.js`, `scripts/apps/domains/building/livestock-domain.js`, мёртвые методы `_prepareBuildingRows` / `_prepareBuildingTabs` (+ self-only старой карточки) в `rows-domain.js` и legacy-методы `_prepareProductionLines` / `_pendingProductionRows` / `_productionLinesText` / `_buildingIncomeSummary` / `_productionLine` / `_buildingProductionSummary` в `building/production-domain.js`.
2. **Убрать legacy v73-фоллбэки (`productionLines` / `building.agriculture` / `building.livestock`)** в `scripts/apps/domains/workforce-task-state.js` и `scripts/data/work-allocations.js`:
   - После этого удалить `scripts/engines/economy/production-capacity.js` и `scripts/engines/economy/production-timing.js`.
3. **Удалить мёртвый v73-цикл из `scripts/apps/domains/finance/economy-domain.js`** (~40+ методов: 13 уже невызываемых `_runEconomyForQd`, `_runTradeForQd`, `_runTreasuryCostsForQd`, `_collectProductionLine`, `_summarize*` + их self-only хелперы) и `_runInternalDemandTrade` из `internal-demand-domain.js`, а также мёртвый `_workerPlannerDependencies` из `building-events.js`:
   - После этого удалить `scripts/apps/domains/finance/agriculture-domain.js`, `scripts/apps/domains/finance/livestock-domain.js`, `scripts/apps/domains/finance/trade-domain.js`, а также legacy-циклы `scripts/engines/economy/production-cycle.js`, `production-batch-life.js`, `production-goals.js`, `production-inputs.js`, `agriculture-period.js`, `livestock-period.js`.
4. **Запрет на удаление живых одноимённых/смежных файлов и методов (ловушки!):**
   - **НЕ удалять живые модули `v74`:** `scripts/data/agriculture.js`, `scripts/data/livestock.js`, `scripts/data/building-legacy-fields.js`, `scripts/data/building-development-tree.js`, `scripts/engines/economy/building-service.js`, `agriculture.js`, `livestock.js`, `construction*.js`, `finance-*.js`, `ledger.js`, `perishable-storage.js`, `personnel-office.js`, `internal-demand.js`, `trade.js`.
   - **НЕ удалять живые методы:** `_onOpenBuildingEditor` в `building-events.js` (вызывается из `templates/parts/storage/rooms.hbs`), `_internalDemandSatisfactionFactor` в `internal-demand-domain.js` (вызывается из `_runTendayCycleV74`), живые 20 методов `economy-domain.js` (`_runTendayCycleV74`, `_tendayReadinessContext`, `_projectTendayFood`, `_financePlanInputs`, `_financeExecutionContext`, `_economyWorkerContext`, `_recordHiringAgencyResolution`, `_summarizeEconomyReport` и др.), живые методы `rows-domain.js` (`_medicalCapacityForBuilding`, `_medicalAssignments`, `_buildingStatus`, `_holdingIndexForBuilding`, `_findHoldingForBuilding`), `production-domain.js` (`_reputationSummary`, `_defenseSummary`, `_buildingMoneyIncome`, `_isMoneyResource`), `meta-domain.js`, `development-domain.js`, `worker-domain.js`.
   - **Оставить вне Этапа 4:** `scripts/data.js` (фасад 24 dev-тестов), `scripts/data/gm-rolls.js`, `scripts/data/laputa-import.js`, `scripts/engines/workers/assignment-planner.js` (тесты экипажей кораблей).
   - `lazy-apps.js`, `store.js`, `socket.js` уже без мёртвых экспортов — не трогать.
5. **Синхронно обновить тесты циклов и документацию** (`production-capacity-check.mjs`, `production-time-check.mjs`, `production-review-regression-check.mjs`, `agriculture-characterization-check.mjs`, `livestock-runtime-characterization-check.mjs`, `economy-characterization-check.mjs`, `README.md`, `docs/production-contract.md`).

### 4B. Финальный UI-полиш новых окон v74
- **Карточки зданий** (`templates/buildings/tab-cards.hbs`, `styles/parts/buildings-v74/cards.css`): выделить `idleReason` как `fbls-callout info`; оформить `<details><summary>Действия со зданием</summary>`; проверить перенос длинных заголовков (`min-inline-size: 0`) и расширить колонку метрик `.fbls-v74-metrics dl` (`minmax(min(100%, 7.5rem), 1fr)` + `overflow-wrap: anywhere`) для русских подписей на узких окнах.
- **«Паспорт чертежа»** (`templates/buildings/blueprint-passport.hbs`, `template-model-v74.js`): добавить краткую сводку стройки (этапы, сложность, материалы), содержания (базовое/рабочее) и требований развития/построек; улучшить читаемость строк работ.
- **Вкладка «Производство», предупреждения и возврат из планировщика** (`production.hbs`, `notice.hbs`, `window.css`, `building-window.js`): скрывать/дизейблить `runLimit`, когда режим не `"runLimit"`; улучшить перенос `<form class="fbls-toolbar">` на узкой ширине (`~520px`); визуально сгруппировать баннер `OUTCOME_UNKNOWN` и кнопку «Повторить отправку»; проверить `scrollIntoView({ block: "nearest" })` после возврата из `WorkforcePlanner`.
- **Финальная приёмка Этапа 4:** `npm run check`, `npm run ui:check`, `npm run css:check`, `npm run compat:check`, `npm run lazy:check`, `npm run perf:budget`, `npm run lint`, `npm run docs:check`, все `production:v74` чеки (`npm run package` — только по явному запросу на релизный архив).

---

## Чеклист живого смоук-теста в Foundry V13/V14 (после 3В, на одноразовых копиях мира)

> Никаких миграций, импортов Actors или Apply в рабочем игровом мире — только одноразовые тестовые копии для Foundry `13.351` / Forbidden Lands `13.0.5` и контрольной пары V14 (`14.364` / `14.0.4`), отдельные клиенты ГМа и игрока.

Дополнительные проверки на обеих версиях:
- Два ГМа: отправить действие от неавторитетного, задержать ответ preview до commit; проверить одну запись у authority-GM и предупреждение при таймауте commit.
- Изменить одно поле без отзыва труда одновременно у двух ГМов. После конфликта проверить черновик и отсутствие записи до повторного нажатия «Сохранить».
- После десятника удалить скрытую службу публичного здания. Перезагрузить мир и заново открыть историю: списание и последующая оплата долга видны ГМу, но не игроку в истории, чате и складском журнале.
- Разделить лот на резерв и остаток; отменить партию на границе 40 QD. Сравнить возраст обеих частей и одновременную порчу при сроке 40 QD.

1. **Схема и старт:**
   - Свежий мир `v74` открывается со всеми 3 пресетами (`Laputa`, `Restoration`, `Magnific`) и каталогом `124 + 2`.
   - Отдельная копия мира `v73` получает понятный отказ; все 4 ключа настроек (`skyholdMeta`, `skyholdHoldings`, `skyholdCatalog`, `skyholdData`) не изменены.
2. **Окна, фокус и видимость:**
   - Открыть `inn`, `apothecary`, медицинское окно и `fasti-shop` из вкладки «Здания» и через «Паспорт чертежа».
   - Одна вкладка «Производство», переход в конкретную строку `WorkforcePlannerApp`, возврат фокуса (мышью и клавиатурой), обновление окна без сброса вкладки.
   - Скрытая ГМ-операция внутри публичного здания не видна игроку ни в карточке, ни в труде, ни в журнале склада (включая после перезагрузки!), ни в отчёте, ни в публичном чате; ГМ её видит.
3. **Команды ГМа и игрока:**
   - ГМ включает/выключает `playersCanEditBuildings`.
   - Игрок меняет публичное описание, порядок карточек и разрешённую настройку операции, проверяет стройку/отмену/бросок и снос с preview; устаревшее подтверждение после правки вторым клиентом отклоняется без потери черновика формы.
   - ГМ редактирует ГМ-поля экземпляра, пробует уменьшить лимит ниже занятого жилья / зарезервированного склада (отказ) и выставить `0` («безлимит» для склада/жилья), а также создаёт/редактирует/удаляет чертёж в каталоге.
   - Двойной клик даёт один эффект; при обрыве связи UI предупреждает о неизвестном исходе (`OUTCOME_UNKNOWN`) без автоповтора.
4. **Десятник (40 и 80 QD):**
   - Прогнать 40 и 80 QD с `Calendaria` и без неё; сверить показанный preview, сохранённый результат и исторический отчёт после перезагрузки.
   - Проверить смешанные `inn`/`apothecary`, «Бюро кадров» (10% кешбэк), стройбригаду с должником по зарплате, ранний привоз корма (`D1`), отмену партии на границе порчи и пакетное предупреждение об уборке.
   - При стопе перевозки на 2-м периоде проверить склад, казну, календарь, общие рынки/перевозки и чат: ничего из 1-го периода не записано; после разрешения стопа — один Apply и одна карточка чата.
