# 26. Наблюдаемость

Для диагностики нужны разные источники: health показывает готовность сервиса, метрики — частоту и длительность событий, логи — причины отказов, а trace — историю конкретного запуска. Ни один из этих источников не заменяет остальные.

## Health

[`platform/health/health.service.ts`](../../src/platform/health/health.service.ts). Три фазы, три эндпоинта:

| Маршрут | Что проверяет |
|---|---|
| `GET /health/live` | только процесс, зависимости не трогает |
| `GET /health/startup` | конфигурацию, метаданные схемы TypeORM, базовую миграцию |
| `GET /health/ready` | готовность принимать нагрузку |

Каждая проба описана политикой (`platform/config/observability-config.ts`): таймаут, TTL кэша, разделение одновременных запросов, профиль развёртывания, severity, стадия раскатки, пороги устойчивого отказа и восстановления.

**`ready` возвращает 503 только для проб, включённых как блокирующие и переведённых в режим применения.** Деградация, информационные и теневые наблюдения видны в диагностике, но трафик не блокируют.

Часть проб намеренно живёт в теневом режиме: свободное место и inode, застрявшие аренды запусков, очередь восстановления. Их переводят в применение по одной, посмотрев на поведение под нагрузкой.

**Готовность не является сигналом автомасштабирования** — она отвечает «можно ли слать трафик», а не «нужно ли добавить реплик».

Как добавить пробу — [27](27-extending.md#новая-health-проба).

### Внешний контроль event loop

Docker CMD и `npm start` запускают [`supervisor.ts`](../../src/supervisor.ts). Этот небольшой отдельный процесс запускает `main.js` через IPC и ждёт первый heartbeat до 180 секунд. Основной процесс начинает отправлять heartbeat каждые 5 секунд только после `app.listen()`. После готовности отсутствие heartbeat в течение 30 секунд означает потерю отзывчивости event loop: supervisor отправляет `SIGTERM`, через 15 секунд при необходимости `SIGKILL`, завершает контейнер с ненулевым кодом; systemd перезапускает контейнер через 5 секунд. Проверка не зависит от HTTP, SQLite или Nest timers основного процесса, поэтому работает и при его зависании в GC/синхронном запросе.

При штатном `SIGTERM`/`SIGINT` supervisor отключает проверку, передаёт сигнал приложению и ждёт тот же ограниченный период завершения. Внутренних перезапусков нет; единственный владелец restart — systemd. `docker stop` даёт 20 секунд, `TimeoutStopSec` — 30; force-exit приложения остаётся 10 секунд. Прямой `node dist/main.js` обходит supervisor. Механизм восстанавливает зависший процесс, но не устраняет причину OOM; длительные синхронные операции более 30 секунд также приводят к восстановлению и должны быть исправлены.

## Метрики

Два слоя:

- **Доменный фасад** — `platform/metrics/agent-metrics.service.ts`. Код домена вызывает `recordX()`, а не работает с Prometheus напрямую.
- **Локальный реестр** — `platform/metrics/local-metrics-registry.service.ts`: маппинг операций на counters, histograms и gauges. Общие операции публикуются как `sprout_operations_total`; отдельные семейства имеют собственные имена из registry.

Эндпоинт `GET /metrics` **выключен по умолчанию** (`metrics.prometheus.endpointEnabled`) и не аутентифицирован — открывать только за приватной сетью.

**Кардинальность лейблов ограничена явно.** `platform/metrics/workflow-name-projector.ts` проецирует имена workflow: на активации каталога берутся отсортированные активные имена в пределах `metrics.workflowNameLabelLimit`, остальные схлопываются в `__overflow__`, динамические — в `__dynamic__`, отсутствие имени — в `__none__`. Новый лейбл с высокой кардинальностью обязан пройти такую же проекцию.

Узкоспециализированный пример — `channels/core/queue/conversation-turn-queue.metrics.ts`.

### Имя метрики обязано быть зарегистрировано

Реестр — не прозрачный проводник. Он принимает только известные имена: операции из
`PROMETHEUS_OPERATION_NAMES`, измерения из `OPERATIONAL_COUNTER_DEFINITIONS`,
`OPERATIONAL_HISTOGRAM_DEFINITIONS`, `OPERATIONAL_GAUGE_DEFINITIONS` плюс два особых
случая (`llm.tokens`, `workflow_metric_name_projection_total`). Незнакомое имя раньше
**молча выбрасывалось**: сервис его отдавал, метрики не было, ошибки тоже. Так были
потеряны все `memory.formation.*` и `conversation.turn.*`.

Теперь незнакомое имя пишет `warn` один раз на имя за процесс, а два теста в
`test/platform/metric-name-registration.test.ts` держат инвариант: динамический
прогоняет все методы metrics-сервисов через записывающий sink и проверяет каждое
имя через `isRegisteredMetricName`, статический сканирует вызовы
`recordOperation`/`recordMeasurement` в `src/**` и падает на нелитеральном имени —
такое имя он не смог бы проверить.

Добавляя метрику: имя в нужную карту, тип осознанно (счётчик, гистограмма со
**своими** бакетами, gauge для уровня), лейблы — ключи атрибутов. Точка в имени
лейбла недопустима в Prometheus, поэтому `result.status` экспонируется как
`result_status`; преобразование делает `prometheusLabelName()`.

| Внутреннее имя | Серия | Тип |
|---|---|---|
| `memory.formation.enqueue` / `.attempt` | `sprout_operations_total{operation,status}` | counter |
| `memory.formation.duration` | `memory_formation_duration_seconds` | histogram |
| `memory.formation.candidates` / `.candidates_dropped` | `memory_formation_candidates_total`, `..._dropped_total` | counter |
| `memory.formation.tokens` / `.token_usage_incomplete` | `memory_formation_tokens_total`, `memory_formation_token_usage_incomplete_total` | counter |
| `memory.formation.cleanup` | `memory_formation_cleanup_total` | counter |
| `memory.embedding.request` | `sprout_operations_total{operation,status}` | counter |
| `memory.embedding.texts` | `memory_embedding_texts_total` | counter |
| `memory.embedding.duration` | `memory_embedding_duration_seconds` | histogram |
| `conversation.turn.enqueue` / `.attempt` | `sprout_operations_total{operation,status}` | counter |
| `conversation.turn.duration` | `conversation_turn_duration_seconds` | histogram |
| `conversation.turn.batch_size` | `conversation_turn_batch_size` | histogram |
| `conversation.turn.backlog` / `.backlog_age` | `conversation_turn_backlog`, `..._age_seconds` | gauge |
| `conversation.turn.cleanup` | `conversation_turn_cleanup_total` | counter |

### Ограничения recovery-телеметрии

В текущем checkout `workflow_recovery_queue_depth` и `workflow_recovery_oldest_age_seconds` упоминаются в alert/dashboard, но отсутствуют в registry и runtime producers. На эти графики и отсутствие алерта нельзя опираться при оценке очереди.

Операции `workflow.recovery.incident`, `.attempt`, `.budget_exhaustion`, `.duration` и `workflow.learning.*` зарегистрированы, но production-вызовы для них не подключены. Это заготовки телеметрии, а не подтверждение работающих supervisor, self-analysis или improvement.

Для текущего состояния используйте run history и health-проверку количества `workflow_runs.status = 'recovery_required'` с порогом `maxRecoveryRequiredRuns`. Конкретное действие разбирайте по `workflow_action_sets` и журналу. Read-only SQL и границы такого подсчёта описаны в [runbook](../runbooks/runtime-sli-alerts.md#sprout-workflow-recovery-queue-old).

## Логи

`platform/observability/` — Pino в ECS-формате. Файловый sink с ротацией (`pino-roll`) включается ключами `log.file.*`.

**Редакция централизована** — `log-redaction.ts`. Ключи и строки, похожие на секреты, токены, пароли, приватные ключи, подписи, куки и заголовки `Authorization`, заменяются на `[REDACTED]`. Плюс `Secret<T>` из конфигурации не логируется в принципе: его `toJSON()` возвращает заглушку.

Чтение собственных логов — провайдер `APPLICATION_LOG_READER`, собирается через `useFactory` из конфигурации.

## Диагностика

`features/diagnostics` — то, что доступно агенту `diagnostics-master` и никому больше.

| Инструмент | Что даёт |
|---|---|
| `get_application_status` | состояние приложения плюс полный отредактированный снимок проб |
| `get_application_logs` | ограниченное окно последних записей собственных логов; **путь передать нельзя** |
| `get_runtime_resources` | ресурсы процесса, cgroup и файловой системы |
| `get_application_metrics` | снимок локального реестра; **PromQL не исполняется** |

Плюс группа администрирования хранилищ: `list_storages` (чтение), `create_storage`, `update_storage` (обычные), `delete_storage`, `change_storage_owner` (критические).

Все четыре диагностических инструмента жёстко привязаны через `visibility.allowedAgents: ['diagnostics-master']` — выдать их другому агенту нельзя даже по ошибке в конфигурации.

Границы модуля намеренные: он видит свой процесс и свою cgroup, а не хост и не кластер; не читает произвольные файлы; не управляет деплоем.

## Трейс запуска

Экспорт архива — `channels/core/trace/conversation-trace-export.service.ts`. В архив попадают события обращений к модели, строки запусков, контрольные точки и исходники динамических определений, причём **зашифрованные колонки расшифровываются** в соседние поля.

Отсюда правило: архив трейса — секрет. Кнопка экспорта в карточке запуска доступна только администратору.

Инструменты разбора запуска (`get_workflow_run`, `list_workflow_run_steps`, `get_workflow_run_step`, `list_workflow_run_agent_runs`, `list_workflow_run_actions`, `list_workflow_run_tool_calls`, `get_workflow_run_agent_exchange`) требуют прав администратора; `cancel_workflow_run` — нет.

## Стоимость запуска

`agents/llm/api-token-pricing.service.ts` и контракт в `agents/llm/internal/api-token-pricing.ts`.

Атрибуция несёт два признака честности: `status` (`complete` / `fallback` / `unpriced`) и `accuracy` (`exact` / `catalog` / `unavailable`). Источники по порядку: внешние каталоги цен провайдеров с кешированием, тарифы из конфигурации, встроенная таблица. Цена выбирается на дату вызова; для direct API используются модель и время сохранённого reserve.

`deploy/config.example.json` оставляет overrides пустыми. Встроенные тарифы GPT-5.6 Sol/Terra/Luna, GPT-6 Astra и text-embedding-3 проверены по [официальному каталогу OpenAI](https://developers.openai.com/api/docs/pricing) 15 сентября 2026 года; даты запуска и изменений сверены с [changelog](https://developers.openai.com/api/docs/changelog). GPT-5.6 Sol: $4/$0.40/$20, Terra: $2/$0.20/$12, Luna: $0.20/$0.02/$1.20, GPT-6 Astra: $10/$1/$50 за миллион input/cached-input/output токенов. Эмбеддинги small/large: $0.02/$0.13 за миллион input. Цена GPT-5.6 Sol действует с 21 августа до конца гарантированного промопериода 21 ноября 2026 года; затем нужна повторная проверка каталога. Более ранние периоды без подтверждённого тарифа остаются неизвестными.

Для [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) и [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) 29 сентября 2026 года проверены базовые Standard-тарифы: соответственно $2/$0.20/$10 и $0.10/$0.01/$0.50 за миллион input/cached-input/output токенов. Версия `openai-verified-2026-09-29` и её `effectiveFrom` обозначают начало подтверждённого покрытия каталога, а не дату выхода моделей; предыдущие даты не пересчитываются по этим ставкам. Каталог хранит три плоские ставки: надбавки за запросы с более чем 272 000 входных токенов (2× input/cache, 1.5× output), cache writes, регион и режим обработки в этой оценке не моделируются. Такая fallback-оценка имеет `accuracy=catalog` и не подтверждает сумму счёта или доступность модели для конкретного API-ключа.

Это оценка Standard API-эквивалента по сохранённым счётчикам. В текущем usage нет отдельного количества cache writes, service tier, региона и размера каждого запроса внутри CLI-запуска: надбавки long-context, cache-write, Fast и regional processing не восстанавливаются из общей суммы токенов. Не используйте оценку для сверки фактического счёта.

## История и аналитика веб-панели

### Ограниченное чтение истории и результатов

`GET /api/panel/runs` выбирает только поля сводки, без executable/input/output/context snapshots. `/tool-calls` возвращает сохранённые params/response только до 16 000 байт на поле; `paramsBytes`/`responseBytes` и `paramsOmitted`/`responseOmitted` показывают размер и необходимость отдельного чтения. Ограничение применяется в SQL до материализации строк в Node.

`GET /runs/{id}?projection=summary|report|graph|all` выбирает нужную часть карточки (по умолчанию `all`). Встроенные JSON previews сохраняют валидный JSON: большой результат представлен как `{"$sproutJsonPage": {...}}`. Полный результат читается через `/runs/{id}/payload`, вход/выход шага — `/runs/{id}/steps/{stepId}/payload?stateScope=...&field=input|output`, содержимое вызова — `/tool-calls/{id}/payload?field=params|response`. Все пути здесь относительны `/api/panel` и сохраняют существующие проверки доступа.

Общий Zod-контракт страницы: `encoding=utf-8`, `pointer`, `text`, `offset`, `nextOffset`, `totalBytes`, `digest`, `complete`. `offset` и `limitBytes` измеряются в байтах UTF-8; limit по умолчанию 8000, диапазон 256–16000. Границы не разрывают символы. `pointer` — RFC 6901 JSON Pointer (по умолчанию весь результат); секреты скрываются до выбора pointer и расчёта digest. Для продолжения передавайте `nextOffset` как `offset` и исходный `digest`; изменившийся результат отклоняется. `text` отдельной страницы может быть фрагментом JSON, но весь envelope всегда валиден. `complete=true` означает, что страница содержит весь выбранный JSON; `nextOffset=null` — конец. Сохранённое поле больше 16 МиБ отклоняется HTTP 413 с `payload_too_large` и размерами; карточка показывает явное описание недоступности вместо загрузки такого поля.

MCP `sprout_read` сохраняет обычный JSON для ответов до 90 000 байт. Большие ответы, либо запрос с `range`, возвращают этот же page envelope; продолжение задаётся через `range.offset`, `range.digest`, `range.pointer`, `range.limitBytes`. Последний параметр ограничивает текст, а не размер экранированного envelope. `/memory` по умолчанию возвращает `catalog=null`; полный каталог запрашивается явно `includeCatalog=true`, отдельно от списка записей.

Сводка состояний шагов агрегируется в SQLite по `(workflowName, stepId)` до лимита 2000 идентичностей, включая последнюю попытку, начало первой и число реальных попыток. Дополнительная строка устанавливает `truncated`. При неполной выборке отсутствующие состояния не превращаются в `pending`; независимый предел представления — 200 шагов. История ожиданий одного шага не вытесняет выполненные последующие шаги.

### Закрытие оставленного восстановления

`POST /api/panel/runs/{id}/cancel` для `recovery_required` требует администратора и тело `recoveryResolution: {reason, evidence: [{source, reference, summary}]}`. Этот путь закрывает корневой запуск без активных дочерних связей. Обычный cancel через каналы остаётся предназначен для активных запусков. Повтор отмены уже отменённого запуска идемпотентен.

Панель в одной SQLite-транзакции сохраняет `workflow.recovery.cancel` в `panel_edit_audit`, вызывает доменное закрытие и отмечает аудит завершённым. Nullable `detailsJson` (миграция `1789000500000`) сохраняет строгий прежний recovery envelope, recovery descriptor и объяснение оператора; размер ограничен 32 000 байт. Поле не возвращается списками панели: прежняя ошибка может содержать закрытые сведения. Поля объяснения оператора проходят редакцию секретов.

Домен требует корректный истёкший `lockExpiresAt` (NULL в актуальной схеме запрещён) и повторяет проверку срока в том же fenced UPDATE, чтобы захват lease worker-ом между чтением и записью отменил всю транзакцию вместе с аудитом. Домен проверяет актуальные status/epoch/completionSequence/leaseToken, увеличивает epoch, заменяет leaseToken, устанавливает `cancellationRequestedAt` и новый валидный cancelled envelope. `recoveryJson` очищается согласно CHECK-ограничению таблицы только после сохранения в аудите. Записи action set/journal и старый outbox не меняются; новый outbox не создаётся, workflow не ставится в очередь. Старый ответ внешней сверки с `state=settled, outcome=ambiguous` не считается подтверждением публикации. Исчерпание `maxKnownContinuationAttemptsPerStage` является причиной ручного решения, а не поводом сбросить счётчик или повторить оставшиеся действия.

Reconciliation worker выбирает сначала только ID запусков и малые поля eligibility action sets. Полные снимки получает лишь один выбранный кандидат; для маркеров журналов читает только `reconciliationJson`. Неуспешный поиск кандидата не материализует executable snapshots и результаты инструментов каждые две секунды.

### Проекции расхода и разговоров

`features/panel/analytics` публикует защищённые администраторские HTTP-проекции
`/api/panel/analytics`: сводка, временные ряды, группировки, журнал расхода,
статистика шагов и ошибок workflow, разговоры и LLM-сессии. Контракты — Zod;
спецификация и веб-клиент генерируются из того же реестра операций панели.

`panel_usage_facts` сохраняет расход на 365 дней. Источники имеют стабильные
идентификаторы; повторная миграция/backfill не добавляет повторный расход.
SQLite-триггеры записывают проекции в той же транзакции, что исходное состояние:

- Для workflow авторитетен `workflow_provider_attempts`. Если для агентного
  запуска нет provider attempts (в частности, CLI), используется сохранённый
  отчёт `runs` с явно указанным `sourceType=agent_run`. Появление provider
  attempts исключает отчёт этого agent run из суммы.
- Прямые API-вызовы вне workflow получают durable reserve/settle/release/unknown
  hooks на границе executor. Каждая реально отправленная повторная попытка
  имеет отдельную запись. Существующий workflow/formation budget не заменяется.
- Формирование памяти сохраняется по job/attempt/leaseEpoch/phase из durable
  phase audit, включая repair и неизвестные значения. Очистка job не удаляет
  расход. Исторически отсутствующие или обрезанные фазы не восстанавливаются.
- Эмбеддинги учитываются для каждого HTTP-вызова, включая retries, recall,
  запись, formation и CLI backfill. Query-cache hit не создаёт расхода.
  Перед dispatch сохраняется reserved-запись; ответ без usage остаётся
  неизвестным. Отдельного output у embedding нет.

`cachedInputTokens` входит в `inputTokens`, а не прибавляется к нему.
`workflow_budget_accounts` содержит расход с накоплением по предкам: складывать
эти счета по дереву нельзя. Суммы панели строятся по уникальным фактам, а не по
событиям action/trace или бюджетным счетам. Неизвестный расход не превращается
в ноль: ответы содержат покрытие, pending/unknown/unpriced/unattributed counts.
Стоимость — оценка по API-тарифам, не фактический счёт провайдера.

Если вызовы есть, но ни у одного нет цены, `estimatedCostUsd=null`; пустой интервал имеет стоимость 0. Смешанное покрытие возвращает только известную часть суммы вместе с `unpricedRecords`. После рестарта direct reservations предыдущего процесса переходят в `charged_unknown`, сохраняя возможный расход; резерв завершённого более минуты назад запуска также закрывается как неизвестный. Живые попытки текущего процесса сохраняют reserve. Maintenance обходит непросчитанные agent/formation/embedding facts ограниченными страницами и повторяет поиск ранее недоступных тарифов после обновления каталога.
Для agent/workflow facts фоновый пересчёт использует сохранённый `runs.reasoningEffort`
только при совпадении провайдера и модели с фактом расхода. Если исходный запуск
удалён или вариант вызова отличается, стоимость остаётся неизвестной: общий
тариф не подставляется вместо невосстановленного варианта.
Для formation и embeddings тариф подбирается фоново; отсутствие тарифа
оставляет стоимость неизвестной.

Инициатор, его команда на момент вызова и владелец LLM credentials сохраняются
раздельно. `runs.principalUserId`, `teamId`, `conversationTraceId` и `finishedAt`
пишутся в lifecycle; `updatedAt` не является временем окончания. Историческая
атрибуция восстанавливается только по однозначным сохранённым связям, а не по
нынешнему членству в команде или владельцу credentials.

`panel_conversation_turns` архивирует ограниченный текст сообщений, ответы,
статусы и метаданные очереди; `panel_session_records` — метаданные continuation
без provider state и credentials. Срок хранения обеих проекций — 365 дней;
их история переживает очистку рабочих queue/continuation таблиц. Истекшая или
отозванная continuation отображается как недоступная. Ответы API редактируют
секреты и явно отмечают усечение текста. LLM continuation, разговор/тред и
браузерная сессия авторизации — разные идентификаторы и разделы.

Периоды API полуоткрытые `[from,to)`, по умолчанию 30 дней, максимум 365 дней.
Агрегация по часам/дням/неделям поддерживает IANA timezone; повторяющиеся часы
при переводе времени сохраняют разные UTC offsets. Глобальная сводка запусков
считает корневые workflow отдельно от дочерних. Процессные Prometheus-снимки
не используются как источник исторических графиков.

Фильтры payer/model/provider/agent/session/kind/step применяются к workflow
через факты самого запуска и его потомков. `/api/panel/analytics/errors`
группирует реальные состояния `failed` и `recovery_required`, а не статусы
списания токенов. Веб-панель сохраняет фильтры, интервал, timezone и страницы
журнала/группировок в URL; CSV выгружает текущую страницу.

Проверка: `test/features/panel/panel-analytics.test.ts` покрывает приоритет
ledger, двойной учёт, retries и неизвестные списания, разделение payer/actor,
очистку исходных записей, backfill, метрики эмбеддингов и DST.

## Телеметрия запусков памяти

Для формирования памяти нужно различать агрегированные метрики, сохранённый audit фаз и временные диагностические снимки.

| Источник | Срок жизни и назначение |
|---|---|
| `memory-formation-metrics.service.ts` | Production-метрики для частоты, длительности и расхода |
| `memory_formation_jobs.phaseTelemetryJson` | Durable audit фаз job с обновлением через repository/CAS |
| `memory-run-telemetry.ts` | Process-local sink для admission, phase snapshots и recall; до 512 run IDs на карту и 32 записей на run |

Process-local sink не пишет в БД. Он вытесняет старые run IDs и отбрасывает записи сверх лимита; ошибка записи не должна ломать вызов инструмента. Его писатели — formation coordinator/worker и `MemoryToolGroup.recall` после подгонки ответа под байтовый бюджет.

Читает подробности eval overlay; в обычном приложении этих маршрутов нет:

- `GET /eval/formation/job/:jobId` читает durable phase audit. Ответ содержит `phases`, `phaseAuditComplete`, `phasesTruncated`, а также flags полноты model calls и token usage. Audit ограничен 10 записями и 16 KiB; подробнее — [память](18-memory.md#телеметрия-формирования-в-eval).
- `GET /eval/formation/:sourceRunId` возвращает admission (`admitted`, `deferred`, `skipped`, reason и время). При существующей job фазы берутся из durable audit. Без job массив `phases` пуст, а admission восстанавливается из process-local sink либо durable lifecycle/outbox. После рестарта наличие job позволяет восстановить `admitted`, даже если временная запись уже потеряна.
- `GET /eval/trace/:runId` дополняется process-local `memoryRecall[]` в порядке вызовов: `callIndex`, targets/resolved/missing, hits, hitCount, relationCount, omitted и byte budgets. Для якорного recall цели — `{entity, id}`, для поиска эти массивы пусты. До 64 hits сохраняют порядок ответа и позволяют оценивать позицию найденной записи.

`memoryPreparation` в `POST /eval/run` показывает дорожки `query`, `standing`, `projection` с `hitCount`, `includedCount`, `omittedCount`, `candidateBytes`, `injectedBytes`. Это сведения о подготовке контекста, отдельные от последующего формирования памяти.

Не интерпретируйте отсутствие временного снимка как отсутствие операции. Для вывода о завершении и полном расходе проверяйте durable job и flags полноты audit.

### Журнал вызовов инструментов

- `mcp.toolCallLoggingEnabled` (env `MCP_TOOL_CALL_LOGGING_ENABLED`, по умолчанию `false`) — включает запись строк вызовов инструментов.

Карточки разговоров и сессий возвращают `errorMessage` с ограничением 2000 символов и редактированием секретов. Ошибка до создания agent run остаётся доступна из архива хода разговора после очистки очереди.


### Чтение шагов при недоступном графе

Отчёт, детали шага и страницы payload могут читать сохранённое состояние, если неизменяемые метаданные графа не проходят inspection. Fallback сначала повторно проверяет доступ через авторизованный result envelope; отказ не открывает ни шаги, ни payload. Граф и презентация не выдумываются: используются observed state и `graphUnavailable`. Ограничения размера и редактирование секретов остаются в чтении payload. Это только деградация read model; проверки целостности при исполнении и запуске workflow не ослабляются.
