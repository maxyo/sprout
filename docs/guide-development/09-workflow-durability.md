# 09. Долговечность: fencing, журнал, outbox, восстановление

Сбой может случиться до отправки запроса, во время изменения внешней системы или после получения ответа. Для этих случаев нужны разные действия. Аренда защищает состояние от устаревшего исполнителя, журнал фиксирует попытки изменения, а outbox обеспечивает повторяемую доставку сохранённого результата.

## Fencing: эпоха и аренда

У каждого запуска есть `executionEpoch` (монотонный счётчик) и `leaseToken` (случайный идентификатор текущего владельца), плюс `leaseOwnerId`, `heartbeatAt` и `lockExpiresAt` — [`entities/workflow-run.entity.ts`](../../src/features/workflows/entities/workflow-run.entity.ts).

Захват запуска — CAS-обновление по паре `(executionEpoch, leaseToken)`: если пара не совпала, значит запуск уже перехватили, и захват не удался.

Дальше исполнитель **перепроверяет аренду перед каждым необратимым шагом**:

```ts
assertRunExecutionLease(run, {executionEpoch, leaseToken, now}, operation, allowedStatuses)
```

из [`engine/state/state-common.ts`](../../src/features/workflows/engine/state/state-common.ts). Несовпадение — типизированная ошибка `WorkflowEngineStateFenceError`.

Почему это нужно: аренда истекает по времени. Процесс мог зависнуть на сетевом вызове дольше срока аренды, запуск подобрал другой воркер, а первый очнулся и собирается писать. Fence превращает эту гонку в понятный отказ.

Fence-ошибки типизированы отдельно на каждой границе: `WorkflowEngineFenceError` (исполнитель), `WorkflowActionFenceError` (журнал действий), `WorkflowEngineBudgetFenceError` (бюджеты), `ConversationTurnFenceError` (очередь обращений), `memory_formation_fence_lost` (память).

## Журнал действий

Mutation Tools внутри durable workflow проходят через `workflow_action_journal` — [`engine/actions/workflow-action-set.service.ts`](../../src/features/workflows/engine/actions/workflow-action-set.service.ts).

Жизненный цикл записи: `planned → dispatching → observed → reconciled`.

Ключевые методы: `prepare()`, `prepareOrAdoptExact()`, `requestApproval()`, `consumeApproval()`, `adoptLease()`, `execute()`, `readResult()`, `acquireReconciliation()`, `reconcile()`.

Перед подготовкой mutation Tool движок проверяет вход по точному Zod-контракту
из snapshot и применяет его defaults и нормализацию. Именно этот результат
сериализуется в канонические байты запроса для журнала и approval. Адаптер
повторно проверяет совпадение байтов с тем же контрактом; он не исправляет уже
сохранённый запрос. Невалидный вход завершается до записи action set и вызова tool.

**Уникальность `UQ_workflow_action_subject` по `(workflowRunId, subjectDigest)` связывает повторное выполнение шага с той же записью журнала.** Дайджест субъекта выводится из запуска и точного пути шага, поэтому повторный проход того же шага находит ту же запись, а не создаёт вторую.

Запись создаётся **до** вызова провайдера. Это принципиально: если процесс умрёт во время вызова, останется след, по которому видно, что именно могло быть отправлено. Для действий, выполняемых через этот механизм, отсутствие записи означает, что движок ещё не начал отправку. Эта гарантия не распространяется на произвольный I/O доверенного пакетного кода вне журнала.

Если dispatch завершился ошибкой, его ограниченный по длине и прошедший редакцию
diagnostic сохраняется в зашифрованном результате журнала как для
`ambiguous`, так и для `not_applied`. При `onFailure: fail` подтверждённый
`not_applied` включает этот diagnostic в терминальную ошибку. Если dispatch не
падал, движок может показать только явно поддерживаемую безопасную причину из
evidence адаптера; произвольный evidence в пользовательский текст не
сериализуется.

Рядом — `workflow_provider_attempts` с уникальностью по `(runId, epoch, leaseToken, stepId, stepAttempt, turn, retry)` и статусами `reserved | settled | released | charged_unknown | denied`. Это учёт попыток обращения к провайдеру модели, в том числе тех, за которые уже списаны токены, но результат не получен.

## Состояние шагов и Tool payload

`workflow_step_states` хранит вход и выход шага для диагностики и replay. Tool
payload сохраняется с применением стандартного field-level `redaction`; отдельной
политики сокрытия request/response нет. Креды и OAuth-токены остаются в узком
зашифрованном credential-контуре.

Обычный read model состояния шага не расшифровывает envelope и возвращает marker
пропуска. Явный admin-only forensic export, напротив, расшифровывает его вместе с
binding-данными. Старые строки без metadata-маркера читаются как legacy plaintext,
чтобы обновление не ломало уже запущенные workflow; миграция не переписывает их
задним числом. Финальный `returns` workflow — отдельный авторский durable-контракт:
audit-политика Tool его автоматически не удаляет и не шифрует.

## Бюджеты

`workflow_budget_accounts` хранит все лимиты запуска плюс `activeSessionToken`. Резервирование — `engine/runtime/workflow-engine-budget-hooks.service.ts` (`reserveAggregateUsage`, `providerBudget`, `toolBudget`).

Бюджет тоже фенсится: попытка списать по устаревшей эпохе даёт `WorkflowEngineBudgetFenceError`.

## Durable outbox

Терминальный исход запуска и запись в `workflow_result_outbox` пишутся **одной транзакцией**. Само событие эмитится позже.

[`engine/state/workflow-result-outbox.publisher.ts`](../../src/features/workflows/engine/state/workflow-result-outbox.publisher.ts) в своём тике:

1. захватывает запись на время доставки (`claim`, с `claimToken` и сроком),
2. доставляет результат в канал запуска,
3. и только потом делает `events.emitAsync('workflow.run.completed' | ...)`.

Публикация устроена по модели **at-least-once**: одна запись может обрабатываться повторно. Если процесс завершится между захватом и подтверждением публикации, срок захвата истечёт и другой проход подберёт запись. Получатели должны учитывать повторную доставку.

Именно поэтому нельзя эмитить терминальное событие из движка напрямую: транзакция могла бы откатиться уже после эмита.

Тот же приём используется для доставки аппрувов — `approval_delivery_outbox`.

## Восстановление

Когда исход обращения наружу **неизвестен** — таймаут, разрыв, неоднозначный ответ, — запуск переходит в `recovery_required`. Ошибки: [`runtime/workflow-recovery-required.error.ts`](../../src/features/workflows/runtime/workflow-recovery-required.error.ts) — `WorkflowRecoveryRequiredError`, `WorkflowSuspendedError`, `WorkflowDurableActionOutcomeError`.

Описание для человека — `WorkflowRecoveryDescriptorSchema` (`engine/result-envelope.ts`): `reason`, `actionId`, `reconciliationRequired: true`, `authoritativeLookup`.

**Перед повтором нужно установить исход предыдущей попытки.** Иначе можно создать дубликат комментария, второй merge request или повторно изменить тикет. Авторитетным остаётся журнал: фоновый `engine/runtime/workflow-action-reconciliation-worker.service.ts` пытается досверить исход через `acquireReconciliation()` / `reconcile()`, а если провайдер не даёт способа узнать — состояние остаётся для человека.

Текущий рабочий путь — reconciliation неоднозначного действия и продолжение через `recovery_continuation` / `recovered_resumed`. Health учитывает количество `recovery_required` через запрос к `workflow_runs`.

В схемах также объявлены `recovery_supervisor`, `recovery_replay`, `recovery_verification` и `recovered_replaced_tail`. Само наличие enum-значения не означает реализованную стратегию: supervisor, replay и замена хвоста пока не имеют runtime producer. Автоматический self-analysis/improvement также не реализован как работающий контур.

Durable budget accounts и provider-attempt ledger используются runtime, но часть recovery-метрик лишь зарегистрирована и не производится. Отсутствие этих серий не доказывает отсутствия проблем; см. [наблюдаемость](26-observability.md#ограничения-recovery-телеметрии).

## Долговечное ожидание

`wait_requests` + `resume_events` — запуск, ждущий человека или внешнего события, не держит процесс. Возобновление идемпотентно: повторное событие не создаёт второго пробуждения.

Вопросы человеку живут в `workflow_question_sets` / `workflow_question_answers` (`engine/state/workflow-question-set.service.ts`).

### Reply-режим и диалог в треде

Reply-режим (`questionSet.mode: reply`, шаг `dialog`) хранит всё состояние в базе, поэтому рестарт между ходами ничего не теряет. Логика — `engine/state/workflow-thread-binding.ts` и `WorkflowQuestionSetService`.

- **Binding.** Первый reply-набор открывает `workflow_thread_bindings` в той же транзакции, что и сам набор. Владелец binding — шаг, запустивший persisted child (для `dialog` это синтезированный `repeat`), иначе сам набор. Следующие наборы того же владельца переиспользуют binding.
- **Inbox.** `submitThreadReply()` сначала пишет сообщение в `workflow_thread_inbox`; повтор того же `externalMessageId` — `duplicate`. Если reply-набор открыт, все pending-сообщения отвечающих склеиваются в один ответ и закрывают набор в той же транзакции. Запуск будится через `resumeRequestedAt`. Если набор ещё не перешёл в `waiting`, его подберёт `wakeResumableWaits`. Если открытого набора нет, сообщение ждёт: `open()` следующего набора дренирует inbox, и ответы, написанные во время хода агента, становятся ответом на следующий вопрос — тогда шаг возвращает ответ без ожидания.
- **Закрытие.** Binding закрывается, когда завершается владеющий `repeat` (`executeRepeat`), когда отвечен или финализирован набор без владельца-цикла, и при терминальном статусе запуска — в транзакции `persistTerminal`. Страховка — проход `WorkflowEngineStateMaintenanceService`, закрывающий binding'и уже терминальных root-запусков. Непотреблённые сообщения при закрытии получают `discarded`.
- **Ограничение.** Reply-набор внутри persisted child, который запущен не `repeat`, держит тред до конца root-запуска.

Payload outbox `workflow_question` несёт `mode` и `message` (текст единственного вопроса для reply-режима). Ответы из панели и формы идут прежним путём `submitAnswer`.

## Что читать, если правите эту область

Инварианты, которые нельзя нарушить незаметно, вынесены в CHECK-констрейнты и уникальности — см. [05 — Инварианты в схеме](05-persistence.md#инварианты-в-схеме). Прежде чем менять форму состояния, посмотрите, не держится ли правило там.

Административная отмена `recovery_required` не повторяет внешние действия. При терминальной связи родитель отменяется первым; ребёнок допускается только после отмены родителя и совпадения сохранённых `childExecutionEpoch`, `terminalCompletionSequence` и digest результата. Транзакция сохраняет прежнюю связь в аудите, оставляет исходную неизменяемую terminal attestation как историю и не создаёт outbox или запрос возобновления родителя. Активные дочерние связи по-прежнему блокируют этот путь.
Номер эпохи в неизменяемой связи сверяется с исходным terminal envelope: reconciliation может увеличить текущий execution fence без изменения завершённого исхода. Для самой отмены используется текущий fence, проверка истечения lease и CAS.
