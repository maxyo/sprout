# 08. Жизненный цикл запуска

Запуск проходит допуск, попадает в очередь, получает исполнителя и завершается сохранением результата. Этот раздел показывает, какая часть движка отвечает за каждую фазу. Защита от конкурирующих исполнителей и восстановление разобраны отдельно в [следующей главе](09-workflow-durability.md).

## Карта `features/workflows`

| Каталог | Что |
|---|---|
| `engine/` | Допуск, исполнение, действия, состояние, бюджеты |
| `engine/runtime/` | Воркер и исполнитель графа |
| `engine/state/` | Долговечное состояние: outbox, вопросы, связи, отчёты, чекпойнты |
| `engine/actions/` | Журнал внешних действий |
| `catalog/` | Discovery пакетов, компиляция DSL, публикация — см. [12](12-workflow-catalog.md) |
| `dynamic/` | Динамические определения — см. [13](13-workflow-dynamic.md) |
| `runtime/` | Мост «хост ↔ пакеты», контроллер вебхуков, host capabilities |
| `tools/` | Engine-owned инструменты рабочих копий — см. [14](14-workflow-storages.md) |
| `entities/` | Сущности и CHECK-инварианты |

## Четыре фазы

```mermaid
flowchart LR
    A["Запрос на запуск"] --> B["Admission<br/>LaunchService"]
    B --> C["(workflow_runs<br/>status=queued)"]
    C --> D["Захват аренды<br/>ExecutorService"]
    D --> E["Обход графа"]
    E --> F["Терминальный исход<br/>+ запись в outbox"]
    F --> G["Публикация<br/>OutboxPublisher"]
```

Главное: **допуск и исполнение разделены базой**. `launch` ничего не выполняет — он проверяет всё, что можно проверить заранее, связывает возможности и кладёт строку `queued`. Между ними может пройти рестарт.

## Фаза 1 — допуск

[`engine/workflow-engine-launch.service.ts`](../../src/features/workflows/engine/workflow-engine-launch.service.ts) — публичные входы: `launch()`, `launchDynamic()`, `launchEvaluationWorkflow()`, `launchStandalonePackageMutation()`, `launchPersistedChildFromSnapshot()`, плюс чтение — `getResultEnvelope()`, `getRunInspection()`, `checkWorkflowAccess()`, `checkAvailability()`.

Внутри — конвейер, который стоит держать в голове целиком:

```
parseRequest            Zod-разбор запроса
assertOwnerAccess       права владельца
prepareGraphAdmission
  resolveRootDefinition       корень обязан быть entrypoint
  resolveExecutableDefinitions
  resolveContractClosure      все контракты, включая транзитивные
  resolveDefinitionReachability
validateInputs          через json-schema-validation + живую Zod
resolveModelDecisions   профиль → кандидаты → допуск по API-ключам
resolveIntegrationBindings
resolveActionBindings
resolveInputValidatorBindings
resolveQuestionResponderBindings
assertToolsAndActions   существование, поверхность, видимость
assertMutationToolAdmission
assertModuleAccess      политика команды
assertInitialContextBudget
resolveApprovalAdmission
completeAdmission       одна транзакция
```

`completeAdmission()` в **одной транзакции** пишет строку `workflow_runs` со статусом `queued`, plaintext JSON-снимок `executableSnapshotJson`, четыре дайджеста (`launchExecutable/Input/Capability/PolicyDigest`), бюджетный аккаунт, строку отчёта и связь с родительским запуском.

Допуск проверяет всё, что известно до исполнения: форму входа, наличие контрактов, доступные возможности и политику. Это позволяет отклонить некорректный запрос до выполнения шагов. Успешный допуск не гарантирует успешного завершения: подключение может перестать работать, а состояние внешней системы — измениться.

Ограничения запуска `requiredModelProvider` и `requiredRuntimeMode` применяются ко всем выбранным моделям, включая агентские шаги допущенных дочерних workflow. Workflow без допущенных агентских шагов может запускаться с этими ограничениями: ему не требуется модель или LLM credential. Для каждого допущенного агентского шага `resolveModelDecisions` проверяет неизменяемую привязку агента, выбирает разрешённого кандидата с доступным credential и проверяет режим выполнения; отсутствие привязки или кандидата завершает допуск ошибкой. При идемпотентном повторе ограничения проверяются заново по сохранённым решениям о моделях.

### Коды отказа допуска

Их видит пользователь, поэтому они стабильны: `workflow_not_found`, `child_workflow_unavailable`, `contract_unavailable`, `team_access_denied`, `workflow_access_denied`, `capability_denied`, `agent_not_found`, `agent_tool_unsafe`, `action_approval_insufficient`, `llm_profile_unresolvable`, `llm_credentials_unavailable`, `integration_credentials_unavailable`, `admission_failed` и другие.

## Фаза 2 — захват

[`engine/runtime/workflow-engine-worker.service.ts`](../../src/features/workflows/engine/runtime/workflow-engine-worker.service.ts) тикает раз в секунду, берёт до 10 запусков за тик и держит до 4 параллельно.

`pollOnce()` → `wakeResumableWaits()` → `acquireNext()` → `execute()`.

`acquireNext()` выбирает по приоритету `cancelling > queued > running`: свежие `queued`, просроченные `running`/`cancelling` (аренда истекла — исполнитель умер) и `waiting`, у которых наступило `resumeRequestedAt`.

`claimCandidateWithManager()` — CAS-обновление по паре `(executionEpoch, leaseToken)`: инкремент эпохи, новый `leaseToken`, новый срок `lockExpiresAt`. Подробнее про фенсинг — [09](09-workflow-durability.md).

## Фаза 3 — исполнение

[`engine/runtime/workflow-engine-executor.service.ts`](../../src/features/workflows/engine/runtime/workflow-engine-executor.service.ts) — основной исполнитель графа.

`execute()`: загрузить и проверить снимок → запустить heartbeat аренды → записать нетерминальный конверт → проверить, что аренда ещё наша → при необходимости добрать аппрув динамического запуска → валидировать входы → обходить граф.

Обход считает готовые шаги, соблюдает лимиты параллелизма и сериализует пачку, в которой есть работа, способная приостановиться (мутация, вопрос человеку, персистентный дочерний запуск).

Перед каждым необратимым шагом исполнитель заново проверяет аренду: `assertActiveLease`. Между двумя шагами мог пройти рестарт и другой процесс мог перехватить запуск.

## Фаза 4 — завершение

Терминальный статус (`completed`, `failed`, `cancelled`, `recovery_required`), `completionSequence > 0` и `resultEnvelopeJson` пишутся **в одной транзакции с записью в `workflow_result_outbox`**.

Событие наружу эмитит уже публикатор outbox — отдельно и позже. См. [09 — Durable outbox](09-workflow-durability.md#durable-outbox).

Форма конверта — `engine/result-envelope.ts`: нетерминальные статусы не несут ни результата, ни ошибки; `completed` несёт результат, проверенный выходной схемой; `failed`/`cancelled` — типизированную ошибку ограниченного размера; `recovery_required` — описание восстановления с `reconciliationRequired: true`.

## Дочерние запуски

Два режима: `nested` (живёт внутри родительского запуска) и `persistedChild` (отдельная строка `workflow_runs`, к которой можно вернуться при восстановлении). Связь пишется в `workflow_run_relations`.

`persistedChild` обязателен для `repeat` и для всего, что должно переживать рестарт по отдельности.

## Границы модуля

- **Не знает про Slack и Telegram.** Доставка результата идёт через `ChannelRegistryService` в `engine/state/workflow-result-delivery.ts`.
- **Не рендерит отчёты.** Это `channels/core/workflow-run-report*`.
- **Не хранит секреты.** Только зашифрованные привязки подключений в снимке.

Persisted child наследует сохранённый канал запуска и идентификаторы адресата родителя (`launch*`). Вопросы ребёнка проверяют и используют ту же доверенную привязку канала. Его executable snapshot сохраняет `resultDelivery: none`, поэтому наследование адресата не включает отдельную доставку финального результата ребёнка.


### Объём работы Jira Develop

`verification-policy` выбирает `minimal/focused/full` из уже сохранённых `plan.approval.profile`, `plan.complexity.level` и `plan.risks`; дополнительного classifier вызова нет. High risk либо high complexity независимо включают full. Low/low с confidence не ниже medium и bounded scope выбирает minimal; остальные неопасные случаи focused. Authentication/authorization, sensitive data, migration и irreversible-side-effect flags усиливают маршрут независимо от размера изменения. Одни `production_runtime`/`external_dependency` без тяжёлых последствий full не требуют.

Minimal/focused передают `AuditPlan.executionMode=compact` в существующий `review-change-round`: minimal выбирает correctness/tests, focused сохраняет целевые домены плана. Audit пропускает warmup и запускает существующих domain auditors параллельно с balanced/medium, свежими независимыми сессиями. Full сохраняет scout и smart/high domain audits. Если необязательный `executionMode` не передан, выбирается full; условия переходов используют optional-доступ до `??`, чтобы отсутствие поля не прерывало подготовку дочернего запуска. `domain-results` приводит результаты двух взаимоисключающих веток к общему типу; отсутствие результата остаётся неполным покрытием. Report-only review не вызывает LLM-консолидацию публикационных комментариев; исходные findings и evidence сохраняются в review verdict.

Repair передаёт `AuditPlan.followUp` с предыдущими findings и head; новая ревизия всё равно требует независимого вердикта и CI. Критическое finding повышает повторный аудит до full. Exact-path и SHA fences, source guard и финальная mergeability не ослаблены. Auto planning low-risk component также пропускает scout/probes; если light draft обнаружил high complexity, `draft-expanded` выполняет подробную декомпозицию перед обязательным review плана.

`scm-implementation-output`, `develop-output` и `patch-output` передают `authorSummary` из фактического ответа автора; default `null` поддерживает старые результаты и продолжение без автора. `patch-output` также сохраняет `verificationNotes`. Jira объединяет уникальные ограничения первоначальной реализации и последней попытки ремонта (до 60 записей), а опубликованность описывает по статусу результата. `scm-review-round-state` и `scm-ci-cycle-output` сохраняют `repairFailure` из `steps.repair.outcome.failure`: код и ограниченное сообщение persisted child после штатной редакции секретов в terminal envelope. Комментарий показывает сбой только для неготового результата; ответ модели о capacity сокращается до конкретной причины без CLI-транскрипта. Дополнительного LLM-вызова нет.


`plan-attempt.gate` после проверок реальных questions/gaps, high consequence/exposure, complexity и explicit always допускает bounded low/low plan с reason `bounded_plan_implementation_audit`. Это не свидетельство полного тестового покрытия и не synthesized approval: plan имеет штатный статус exempt, implementation audit остаётся обязательным. Для остальных случаев прежняя проверка формального покрытия действует. Intake кладёт target/scope identity в constraints с sourceQuote; planner различает проверенные существующие пути и явно планируемые новые файлы.


Продолжение опубликованного изменения: `jira-develop.resumePublishedChange` передаётся в `develop`. `resume-guard` требует неизменённый stored plan; `source-binding` сверяет открытый MR и head ветки. Свежая рабочая копия проверяется на совпадение head, чистоту и разрешённые пути. `implement-change` пропускается, результаты старых проверок не импортируются. Далее работает существующий review-loop и финальные гейты текущего SHA.

### Локальные проверки и публикация SCM

`validate-scm-change` сохраняет build/lint/test как диагностические данные и проверяет завершённость автора, полный diff, allowed/protected paths. Ненулевой exit code локальной проверки не блокирует commit/push и создание MR: runner не отличает дефект от отсутствующей БД или SDK. Описание MR содержит статусы и exit codes, без объявления неуспешной проверки успешной. Незаконченная реализация по-прежнему блокируется.

`review-route` выбирает automated только при полном отчёте применимых успешных проверок; иначе требуется focused/full audit. Независимый вердикт не заменяется отказом из-за локальных проверок, но workspace обязан оставаться чистым на исходном SHA. Отчёт сохраняет проверки и причину `local_checks_not_passed`. Jira Develop допускает готовность только после независимого вердикта и успешного CI актуального SHA; CI repair и финальные fences сохраняются.


### Jira: блок прогресса и неизменность требований

`jira-develop` вызывает `upsert_jira_progress_block` перед реализацией, после публикации MR и для итогового результата. Tool обновляет только ADF expand с localId `sprout-development-progress` или маркером `[sprout:development-progress]`, сохраняет пользовательские узлы и технический план, проверяет размер документа и подтверждает запись повторным чтением. `sourceHash` связывает запись с допущенными требованиями; повторная запись того же содержимого не делает PUT. Неоднозначный readback не выдаётся за успех.

`normalizeJiraTask` полностью исключает технический план и прогресс из authored description. Progress не участвует и в сравнении ручных правок плана. Автоматические remote links с `relationship: mentioned on`, иконкой `GitLab` и URL `/-/merge_requests/<id>` не становятся входными ссылками задачи: это артефакт доставки, а не новое требование. Явные URL в пользовательском описании и обычные remote links сохраняются. Поэтому добавление собственного MR или обновление прогресса не вызывает `source_changed`, а изменения authored description, заголовка, требований и обычных ссылок по-прежнему изменяют task hash.

### Explicit local verification skips

`change-author` and `patch-author` may return `skipLocalChecks` entries containing a closed check name (`build`, `lint`, `typecheck`, `test`) and a nonempty reason. They inspect CI configuration before deferring a check to CI and still implement all required test code. An omitted list preserves existing local execution. `validate-scm-change` excludes selected checks from the processor request, avoids dispatch when none remain, and records `skipped` with a null exit code and the reason. The SCM report extends executed storage results; the storage tool itself never fabricates skipped execution. Review rounds propagate the latest author/repair report's skips into review, and skipped checks exclude automated acceptance, requiring independent review. Final-head CI and mergeability gates remain enforced.
