# 27. Точки расширения

Сначала выберите границу расширения. Для нового внешнего инструмента обычно достаточно пакета; изменение ядра нужно, когда появляется новый канал, механизм выполнения или возможность хоста. Ниже — точки регистрации и связанные проверки.

## Новый канал

1. Реализовать `ChatChannelClient`, `InteractionGateway`, `ApprovalGateway` (и по желанию `WorkflowRunReportGateway`) из [`channels/core/contracts/chat.types.ts`](../../src/features/channels/core/contracts/chat.types.ts).
2. Провести новый `kind` через контракты: `ChannelKind`, SDK `ChannelKindSchema`, схемы назначения очереди, MCP-контекст и видимость. Обновить CHECK-констрейнт `CHK_conversation_turn_queue_channel` миграцией. Найти ветвления по существующим каналам: регистрация в реестре сама по себе их не расширяет.
3. Реализовать `ConversationTurnRunner` (`queue/conversation-turn-runner.ts`): `executeTurn`, `deliverTurn`, `hasDelivered`, `describeFailure`, `publishFailure`.
4. Bootstrap-сервис с `onApplicationBootstrap`, который вызывает `ChannelRegistryService.register({kind, client, interaction, approval, report})` и `ConversationTurnRunnerRegistry.register(runner)`.
5. `ApprovalMaintenanceService.registerDeliveryHandler(kind, handler)`.
6. Подключить модуль в [`src/app/runtime.module.ts`](../../src/app/runtime.module.ts).

Образцы: `channels/slack/slack-channel.bootstrap.ts`, `channels/telegram/entrypoint/telegram-bot.service.ts`.

> Пункт 3 — самый содержательный. `hasDelivered` обязан отвечать **доказательно**: сверять идентичность отправителя и границу времени, а не совпадение текста. Если доказать нельзя — верните `null`, и повторной публикации не будет. См. [19](19-channels.md#durable-очередь-обращений).

## Новая MCP tool group

1. Класс с `@ToolGroup()` и `@Injectable()`.
2. Методы с `@Tool({name, description, input, output, effect, idempotent, surfaces, visibility?, approvalFloor?, redaction?})`.
3. Зарегистрировать класс provider'ом любого модуля из графа `RuntimeModule`.

Всё. `ToolRegistryService.onModuleInit()` найдёт его через `DiscoveryService` — **ручных списков нет**.

Образец: `features/diagnostics/diagnostics-tools.group.ts`.

Помните: `effect: 'mutation'` обязывает объявить `approvalFloor`, а у читающего инструмента его быть не может.

Read-only режим запуска (`toolMode: read_only`) пропускает `effect: 'read'`
и именной allowlist `READ_ONLY_MODE_TOOL_NAMES` в `mcp/tools/tool-mode.ts`. Общий фильтр также принимает `annotations.readOnlyHint: true`, если `effect` отсутствует; для нового host/package Tool effect всё равно обязателен.
Список ручной намеренно: попадание в него — это разрешение вызывать mutation
внутри read-only запуска, и такое решение не выводится из дескриптора. См.
[20](20-mcp.md#read-only-каталог-запуска).

## Новая health-проба

1. Добавить имя в `HealthProbeNameSchema` — [`platform/config/observability-config.ts`](../../src/platform/config/observability-config.ts).
2. Добавить настройки по умолчанию в `DEFAULT_HEALTH_PROBE_POLICY.probes` там же; при необходимости — порог в `HealthProbeThresholdsSchema`.
3. Реализовать `private checkX(): HealthProbeRawResult` и добавить в объект `runners` в `HealthService.definition()`.
4. Включить имя в список фазы `startup()` или `ready()`.
5. Новый код причины — расширить `HealthProbeReasonCodeSchema` в `platform/health/health.types.ts`.

Новую пробу заводите в теневом режиме и переводите в применение отдельно, посмотрев на реальные причины отказов.

## Новая метрика

- **Доменная:** тип и метод `recordX()` в `platform/metrics/agent-metrics.service.ts`; внутри вызывается `MetricsSink`.
- **Низкоуровневая** (новое имя или тип Prometheus): `platform/metrics/local-metrics-registry.service.ts`.
- **Лейблы с высокой кардинальностью** обязаны пройти проекцию по образцу `platform/metrics/workflow-name-projector.ts`.

## Новая миграция

1. Добавьте файл в `src/platform/persistence/migrations/` с новой временной меткой и уникальным именем класса.
2. Опишите переход из поддерживаемого исходного состояния, сохранение данных и необходимое восстановление индексов или триггеров.
3. Новую сущность включите в `DB_ENTITIES`.
4. Определите, поддерживается ли `down()`, и явно отразите необратимость, если откат невозможен.
5. Проверьте переход отдельным тестом; образец — `test/platform/conversation-turn-queue-migration.test.ts`.

Миграции обнаруживаются через `migration-source.ts` и применяются при старте (`migrationsRun: true`). Fresh baseline изменяется отдельно от обычной upgrade-миграции. Полный разбор — [хранение и миграции](05-persistence.md#миграции).

## Новый адаптер внешнего действия

`WorkflowActionAdapterRegistry.register()` — `engine/actions/workflow-action-adapter.ts`. Адаптер получает подготовленное действие из журнала и отвечает за фактический вызов наружу; форма исхода — `applied` / `not_applied` / `recovery_required`.

Возвращать `applied` при неизвестном исходе нельзя: именно на этом ответе держится отсутствие дублей. См. [09](09-workflow-durability.md#восстановление).

## Новая возможность хоста для пакетов

`PackageHostCapabilityRegistry.register()` — `workflows/runtime/package-host-capability-registry.service.ts`.

Образцы: `integration-http-host-capability.service.ts`, `review-attestation-host-capability.service.ts`, `trace-tool-calls-host-capability.service.ts`.

Пакет получит доступ, только если объявит возможность в `provideSproutHostCapabilities([...])`.

## Прочее

| Что | Куда |
|---|---|
| Внешний оценщик | `WorkflowExternalEvaluatorRegistry.register()` — `engine/project/workflow-external-evaluation.ts` |
| Семантический валидатор входа workflow | декоратор `@WorkflowInputValidator(...)` — `workflows/validators/` |
| Коннектор провайдера | `IntegrationRegistryService`; но это работа в пакете, см. [21](21-integrations.md) |
| Новый вид сущности памяти | `defineEntity` / `defineRelation` в пакете, см. [18](18-memory.md) |

## Чего делать не надо

- **Используйте `@Global` только при необходимости.** Он скрывает зависимость в коде потребителя.
- **Не эмитьте событие изнутри транзакции.** См. [06](06-events.md).
- **Сохраняйте установленную границу реестра.** Прямой импорт вместо неё связывает подсистемы и меняет порядок их сборки.
- **Не заводите ручной список чего-либо, что можно обнаружить.** Инструменты, миграции, пакетные контракты и eval-кейсы находятся автоматически; ручные списки расходятся с реальностью, и в этом репозитории тому есть примеры.
