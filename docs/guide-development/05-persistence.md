# 05. Персистентность

Sprout сохраняет состояние выполнения и долговременную память в разных SQLite-базах. При изменении хранения важно определить, какие записи должны появляться атомарно, кто владеет транзакцией и как новая схема будет применена к уже существующей установке.

## Стек

TypeORM поверх **better-sqlite3**. Две отдельные базы:

- `storage.path` (по умолчанию `data/tasks.sqlite`) — запуски, очереди, подключения и другое операционное состояние;
- `memory.storage.path` (по умолчанию `data/memory.sqlite`) — граф памяти, свой стек (drizzle + `@nicia-ai/typegraph`). См. [18](18-memory.md).

Ключевые файлы: [`platform/persistence/schema.ts`](../../src/platform/persistence/schema.ts) (`DB_ENTITIES`), `data-source.ts`, `typeorm-options.service.ts`, `database.module.ts`.

`synchronize: false` всегда. Схема меняется только миграциями.

## Сериализатор транзакций

Основная база использует одно соединение better-sqlite3. Независимые асинхронные операции не должны открывать на нём пересекающиеся транзакции: сериализатор ставит их в очередь.

[`platform/persistence/sqlite-transaction-serializer.ts`](../../src/platform/persistence/sqlite-transaction-serializer.ts) патчит `manager.transaction` и `dataSource.transaction`: верхнеуровневые транзакции выстраиваются в очередь, вложенные подцепляются к «хвосту» текущего `AsyncLocalStorage`-контекста. Отдельно сериализуются окна `queryRunner.startTransaction/commit/rollback`.

Подключается в `DatabaseModule` через `SqliteTransactionSerializerInitializer.onModuleInit()`. Диагностика — переменная `SPROUT_SQLITE_TX_TRACE=1`.

Практическое следствие: **не пытайтесь распараллеливать запись**. Она всё равно будет сериализована, а вы получите менее понятный код.

## Соглашение `*WithManager`

Сервисы состояния принимают `DataSource` и оборачивают работу в `dataSource.transaction(async (manager) => …)`. Для операций, которые должны попасть **в чужую транзакцию**, существует парный метод с суффиксом:

```ts
await this.outbox.enqueueWithManager(manager, entry);   // внутри транзакции вызывающего
await this.outbox.enqueue(entry);                       // своя транзакция
```

Такие пары есть у `enqueueWithManager`, `createWithManager`, `assertOwnerAccessWithManager`, `terminalizeOpenApprovalsByRunWithManager` и других. Если вам нужно, чтобы две записи попали в базу атомарно, ищите `*WithManager` — почти наверняка он уже есть.

Именно так завязаны терминальный статус запуска и запись в outbox: они пишутся одной транзакцией, иначе событие могло бы уйти без сохранённого исхода. См. [06](06-events.md) и [09](09-workflow-durability.md).

## Инварианты в схеме

Часть правил живёт не в коде, а в CHECK-констрейнтах — база отклонит запись, нарушающую эти ограничения, даже если проверка в сервисе пропущена. Пример из [`entities/workflow-run.entity.ts`](../../src/features/workflows/entities/workflow-run.entity.ts):

- `CHK_workflow_runs_lifecycle` — допустимые сочетания статуса и временных меток;
- `CHK_workflow_runs_terminal_payload` — нетерминальный статус не может нести результат;
- `CHK_workflow_runs_counters` — счётчики неотрицательны.

Уникальности тоже несут смысл: `UQ_workflow_action_subject` по `(workflowRunId, subjectDigest)` — она не даёт создать две записи одного действия в пределах запуска. Поведение внешнего вызова при повторе дополнительно задаёт журнал действий.

Если вы добавляете инвариант, который обязан держаться всегда, — ему место в констрейнте, а не только в сервисе.

### Team и formation jobs

`Users.teamId` — каноническая authority для выбора физического графа памяти.
Nullable `Users.timezone` хранит проверенный IANA timezone канонического пользователя;
это профиль identity, а не scope памяти.
Графовые `Person`, `PrincipalIdentity` и `Team` дополняют SQL identity, но не
заменяют membership и не используются как row-level visibility filters.

`memory_formation_jobs` находится в основной SQLite, потому что это durable
очередь исполнения, а не содержимое графа. Job хранит required `teamId`,
requesting user, source run/model/credential binding, encrypted evidence registry,
immutable source-agent formation-policy snapshot, definition digest, staged plan
и telemetry. Legacy `evidenceRegistryJson`
обнуляется после первого зашифрованного чтения. Полей `sourceScopeId` и
`sourceTeamId` в финальном контракте нет.

Миграция `1786480000000-team-memory-formation.ts` переносит legacy
`sourceTeamId` в required `teamId`, заменяет индексы на team-oriented и
останавливается, если существующую job нельзя однозначно привязать к Team. Такая
ошибка требует операторского исправления данных; подставлять фиктивную команду
нельзя.

Миграция
`1786481500000-add-memory-formation-reconciliation-columns.ts` восстанавливает
пропущенную upgrade-дельту перед `memory-formation-v2`: добавляет
`reconcileModel`, `decisionsJson` и `publishedEntryCount` в базы, уже созданные
старой версией baseline. Для legacy jobs `reconcileModel` восстанавливается из
`sourceModel`; два nullable результата reconciliation остаются `NULL`. Timestamp
намеренно расположен перед `1786482000000`, потому что эта миграция уже читает
указанные поля.

Миграция `1786483000000-remove-memory-formation-admission-quotas.ts` удаляет
индексы дневной/часовой admission-квоты после удаления самих квот. Поля
`requestingUserId` и `teamId` остаются provenance и границей graph ownership.

Миграция `1786486000000-add-run-memory-formation-lifecycle.ts` добавляет к
`runs` durable admission status, safe reason и временные координаты. Для ожидающей
работы авторитетны `agent_run_completion_outbox` и `memory_formation_jobs`;
row marker нужен для genuine `skipped` и атомарного admission `deferred`, а после
успешного admission/duplicate он очищается. Lifecycle-обновление старого
run не меняет порядок разговора: previous run выбирается по `createdAt, id`,
а не по изменяемому `updatedAt`. Process-local telemetry остаётся только
оперативным диагностическим слоем.

Миграция `1786487000000-snapshot-memory-formation-policy.ts` добавляет required
`formationPolicyJson`. Старые незавершённые jobs не имеют доказуемой authority и
терминализируются fail-closed; политика из актуального agent registry для них не
подставляется.

Миграция `1786488000000-add-memory-formation-phase-telemetry.ts` добавляет nullable
`phaseTelemetryJson`. Новые jobs начинают с versioned complete envelope; `NULL`
однозначно означает legacy job с неполным аудитом. JSON ограничен 10 записями и
16 KiB, а migration-триггеры запрещают создать новый staged publication без
completed primary и reconciliation фаз одной попытки и lease epoch. Уже
существовавший staged legacy row с `NULL` остаётся доигрываемым, но новая строка
не может воспользоваться этим исключением.

Curator-version reissue также является одной fenced-транзакцией: current-version
job вставляется идемпотентно по `(observationKey, curatorVersion)` из сохранённого
encrypted payload, и только после этого stale unstaged job становится terminal.
При rollback остаётся исходная lease/job, а competing stale versions сходятся к
одной replacement.

## Миграции

Лежат в [`src/platform/persistence/migrations/`](../../src/platform/persistence/migrations/), имя файла — `<timestamp>-<kebab-name>.ts`, класс — `<PascalName><timestamp>`.

Подключаются глобом из `migration-source.ts` и применяются **автоматически при старте** (`migrationsRun: true`). Ручного шага нет.

### Как добавить

1. Создайте миграцию с меткой времени после уже применяемых миграций.
2. Определите, из какой схемы она обновляет базу и какие данные должна сохранить. Проверки `hasTable` и `hasColumn` нужны там, где допустимы несколько исходных состояний; они не заменяют проверку ожидаемой схемы.
3. Если добавляется сущность, зарегистрируйте её в `DB_ENTITIES` и создайте таблицу миграцией.
4. Определите поведение `down()`. В проекте есть как необратимые миграции, так и миграции с откатом; наличие метода не означает, что deploy автоматически откатит базу.
5. Добавьте тест перехода на новую схему и сохранности данных. Образцы: `conversation-turn-queue-migration.test.ts`, `workflow-communication-migration.test.ts`.

Fresh baseline описывает исходную точку установки. Новые таблицы могут добавляться последующими миграциями; менять baseline при каждой новой сущности не требуется. Если меняете сам baseline, обновите соответствующие ожидания в `test/platform/persistence-baseline.test.ts`.

### Изменение CHECK-констрейнта в SQLite

SQLite не умеет `ALTER TABLE ... DROP CONSTRAINT`. Идиома (образец — `1786475000000-remove-integration-connection-tombstones.ts`):

```
RENAME TO <table>_old  →  CREATE TABLE <table> (новая форма)
                       →  INSERT INTO <table> SELECT ... FROM <table>_old
                       →  DROP TABLE <table>_old
```

**После пересоздания обязательно восстановите индексы и триггеры** — при `DROP TABLE` они исчезают молча, и потеря индекса не проявится до продакшена.

Примеры разных `down()`: [fresh baseline](../../src/platform/persistence/migrations/1786300000000-fresh-baseline.ts) намеренно отвергает откат, а [agent completion outbox](../../src/platform/persistence/migrations/1786481000000-add-agent-run-completion-outbox.ts) удаляет добавленные index и table. Наличие обратимой миграции не означает, что deploy автоматически её откатывает.

## Fresh-only baseline

`1786300000000-fresh-baseline.ts` в начале `up()` проверяет:

```sql
SELECT name FROM sqlite_master
WHERE type='table' AND name NOT IN ('migrations','sqlite_sequence')
```

Если найдена хотя бы одна таблица — бросает `DatabaseResetRequiredError` (`code: 'database_reset_required'`). Полная схема раскатывается только на пустой базе.

Что это значит на практике:

- **База со старой схемой, созданной до baseline, автоматически не обновляется.** Ошибка `database_reset_required` относится к основной базе приложения. Решение о переносе или создании новой базы принимает оператор после резервного копирования; удалять все `data/*.sqlite` нельзя — база памяти имеет отдельный жизненный цикл.
- Новая установка проходит baseline и последующие миграции. У существующей установки с уже применённым baseline выполняются оставшиеся дельты.
- Перед сбросом на живой установке: остановить рантайм, убедиться в отсутствии незавершённых мутаций, снять холодную копию **трёх** файлов — `tasks.sqlite`, `tasks.sqlite-wal`, `tasks.sqlite-shm`.

## Диалоги в треде

Миграция `1789607000000-add-workflow-dialog-threads.ts` добавляет reply-режим вопросов:

- `workflow_question_sets.mode` (`form` | `reply`, default `form`) и nullable `threadBindingId`. Старые наборы читаются как `form`.
- `workflow_thread_bindings` — какой тред (`channel`, `channelId`, `threadId`; пустая строка, если треда нет) занят диалогом: `rootWorkflowRunId`, владелец `ownerWorkflowRunId` + `ownerStepId`, `respondersJson`, `status active|closed`. Частичный уникальный индекс `UQ_workflow_thread_binding_active` не даёт двум активным диалогам делить тред; второй запуск получает форму.
- `workflow_thread_inbox` — сообщения из треда до их потребления: `status pending|consumed|discarded`, `sequence` в пределах binding. `UQ_workflow_thread_inbox_message` по `(channel, channelId, externalMessageId)` дедуплицирует повторную доставку Slack и пару `app_mention`/`message`. Идентификатор сообщения уникален только внутри канала, поэтому `channelId` входит в ключ.

CHECK-констрейнты фиксируют связь статуса и `closedAt`/`consumedAt`. `down()` удаляет таблицы и колонки.

## API-ключи LLM

Миграция `1789608000000-llm-api-keys.ts` оставляет в `oauth_credentials` одно зашифрованное значение на пару `(provider, userId)`: колонка `accessToken` хранит API-ключ пользователя. Строки, сохранённые до этой миграции, удаляются: API-ключей в них нет. `users.shareLlmSubscription` переименована в `shareLlmApiKey`, а сам флаг сброшен: запросы коллег оплачивает владелец ключа, поэтому разрешение он даёт заново. `down()` возвращает прежние колонки, но не удалённые строки.

## Данные панели

Последующие миграции `1789000000000`–`1789000300000` добавляют hashes одноразовых login tokens и browser sessions, durable usage facts и архивы разговоров, workflow drafts/immutable versions/admin audit, source mappings и journal Git-публикаций. Они применяются обычным миграционным механизмом к базе с baseline. Статистические проекции заполняются SQL-триггерами и идемпотентным backfill; очищение исходных временных таблиц их не каскадирует. Maintenance хранит usage/архивные метаданные 365 дней. Контракты API и поведение публикации описаны в [29-panel](29-panel.md), семантика сумм — в [26-observability](26-observability.md).
