# 20. MCP: реестр инструментов и диспетчер

## Мост и внешний клиент

MCP связывает агента с разрешёнными инструментами. Для Docker-запуска хост создаёт закрытый Unix-сокет и обработчик MCP. Каталог сокета монтируется в контейнер как `/tmp/sprout-mcp-bridge`; `docker/mcp-stdio-bridge.mjs` соединяет CLI со стороной хоста через stdio.

Сервер и диспетчер работают на хосте. Контейнер получает точку подключения, а не право самостоятельно расширять каталог инструментов. Публичного MCP-эндпоинта для внешних клиентов у Sprout нет.

Отдельно Sprout выступает клиентом внешних MCP-серверов, заданных в `mcp.externalServers`. Их инструменты регистрируются под собственными именами и проходят проверки доступа.

## Реестр инструментов

[`mcp/tools/tool-registry.service.ts`](../../src/features/mcp/tools/tool-registry.service.ts). В `onModuleInit()` через Nest `DiscoveryService` сканирует все провайдеры, помеченные `@ToolGroup()`, и собирает методы с `@Tool(...)`.

**Ручных списков нет.** Достаточно зарегистрировать класс как provider любого модуля, попадающего в граф `RuntimeModule`, — реестр найдёт его сам. Это же означает, что забытый в графе модуль просто не даст своих инструментов, без явной ошибки.

Методы: `byName()`, `byNames()`, `listAllNames()`, `setPackageDelegate()`, `registerExternalTools()`.

Инструменты пакетов реестр **не хранит** — за ними он ходит к делегату `PackageRuntimeBridgeService`.

## Диспетчер вызова

`mcp/server/mcp-tool-dispatch.ts` — здесь происходит всё, что отделяет «вызвать функцию» от «вызвать инструмент»:

1. проверка видимости (`visibility/mcp-tool-visibility.service.ts`);
2. проверка политики модуля команды;
3. разрешение аппрува, если инструмент изменяющий (`approvals/mcp-approval.service.ts`);
4. редакция входа и выхода по метаданным дескриптора;
5. ограничение размера результата;
6. запись в журнал вызовов;
7. бюджетные хуки.

Про размер отдельно: результат больше `mcp.toolResultMaxBytes` **отвергается с явной ошибкой** `tool_result_too_large`, а не обрезается. Обрезанные данные выглядят как полные и порождают неверные выводы — это осознанный выбор в пользу шумного отказа.

`mcp.toolCallLoggingEnabled` включает журнал вызовов. Request и response
сохраняются целиком с применением полей `redaction` из метаданных инструмента;
отдельной политики сокрытия результата нет. Зашифрованный forensic trace
остается отдельным контуром.

Политика аргументов агента проецируется в JSON Schema, которую видит модель:
`forbidden` убирает поле, а статический scalar-`const` делает его обязательным и фиксирует
точное значение. Константы с `${...}` и сложные JSON Schema остаются runtime-authoritative:
placeholder нельзя публиковать как буквальное значение. Во всех случаях диспетчер повторно
проверяет исходную policy перед вызовом Tool; model-visible схема лишь снижает число ошибочных
вызовов и не является security boundary.

Standalone-вызовы mutation Tools пакетов проходят обычный MCP approval и вызывают
package handler напрямую. Mutation Tools внутри durable workflow идут через
`server/package-mcp-mutation-dispatcher.service.ts` и журнал действий движка.

## Видимость

`visibility/mcp-tool-visibility.service.ts` собирает доступный агенту набор как пересечение:

- список `tools` в декларации агента (точные имена, без шаблонов);
- реестр;
- контекст пользователя и чата;
- признак администратора;
- политика модулей команды;
- подключённые провайдеры.

Дескриптор может дополнительно сузить себя: `visibility.allowedAgents`, `visibility.allowedWorkflows`, `requiresUserContext`, `requiresChatContext`. Так, инструменты диагностики жёстко привязаны к `diagnostics-master` — выдать их другому агенту нельзя.

**Регистрация инструмента не является выдачей прав.** Агенту нужен точный id в allowlist; workflow — поверхность `workflow` и видимость.

## Read-only каталог запуска

Поверх видимости действует `toolMode` запуска (`tools/tool-mode.ts`). В
`read_only` `McpServerService.buildAgentMcpConfig` оставляет инструменты
с `effect: 'read'` и фиксированный allowlist `READ_ONLY_MODE_TOOL_NAMES`
(`ask_user`, `ask_user_form`, `memory_recall`, `delegate_run`, `list_agents`,
`list_subagent_runs`, room-инструменты). Фильтр стоит в одном месте — до
`resolveConfig`, — поэтому `ListTools` и диспетчер видят один и тот же набор, а
вызов отфильтрованного имени возвращает `UnknownTool`.

У общего tool-mode фильтра есть fallback на `annotations.readOnlyHint: true`, когда `effect` не задан. Новые host/package Tools обязаны объявлять effect явно.

Тот же allowlist ослабляет durable-фенс диспетчера: внутри запуска workflow
не-read host-инструмент допускается только если он входит в allowlist и запуск
объявлен `read_only`. Аппрув-карточек `read_only` не создаёт: mutation-Tools в
каталоге не остаётся, а у `delegate_run` floor `none`.

## Группы инструментов хоста

| Группа | Файл | Инструменты |
|---|---|---|
| Workflow | `tools/groups/workflow-tools.group.ts` | `list_workflows`, `get_workflow_info`, `run_workflow`, `answer_workflow_questions` |
| Разбор запуска | `tools/groups/workflow-run-tools.group.ts` | 7 читающих (админ) + `cancel_workflow_run` |
| Делегирование | `tools/groups/subagent-tools.group.ts` | `list_agents`, `list_subagent_runs`, `delegate_run` |
| Взаимодействие | `tools/groups/interaction-tools.group.ts` | `ask_user`, `ask_user_form`, `request_user_review` |
| Slack | `tools/groups/slack-tools.group.ts` | `get_slack_user`, `get_slack_messages`, `add_slack_reaction`, `list_my_integrations`, `offer_integration_setup`, `request_user_authorization` |

Плюс группы из других модулей: расписания, память, диагностика, стораджи, динамические workflow, комнаты, сетевой доступ.

`delegate_run` выполняет один автоматический повтор только для технического
transient-отказа дочернего runtime до первого начатого tool call. Сигнал берётся
из host-side failure события, а не из текста, который вернул агент. Повтора нет,
если уже начался любой инструмент, дочерний результат имеет статус `blocked`,
ошибка относится к typed/semantic failure, отказ не классифицирован как transient
или вторая попытка также упала. Такой результат сразу возвращается вызывающему
агенту. Аппрув и разрешение credentials находятся вне
retry-цикла, поэтому повтор не запрашивает новые полномочия; консервативный
pre-tool fence не допускает повтор внешних side effects.

## Внешние MCP-серверы

`mcp/external/*`. Конфигурация — `mcp.externalServers` и `mcp.externalServerCredentials`.

Удалённые инструменты приезжают под именами `external_mcp_<сервер>_<инструмент>_<хеш>` и требуют явного allowlist в декларации агента.

Перед вызовом проверяются политика модуля, источник доступа и границы ресурсов. Сетевые ограничения закрытые по умолчанию: запрещены неподдерживаемые протоколы, переадресации, учётные данные в URL, приватные адреса и localhost — если не разрешены явно.

## Как добавить свою группу

Три шага, без правки списков:

1. Класс с `@ToolGroup()` и `@Injectable()`.
2. Методы с `@Tool({name, description, input, output, effect, idempotent, surfaces, ...})`.
3. Зарегистрировать класс provider'ом модуля, который попадает в `RuntimeModule`.

Компактный образец — `src/features/diagnostics/diagnostics-tools.group.ts`. Подробности — [27](27-extending.md#новая-mcp-tool-group).

## Локальное MCP-подключение Codex к панели Sprout

`src/features/panel/mcp/panel-mcp-bridge.cli.ts` — stdio MCP-сервер для внешнего клиента. Он обращается к существующему API панели с пользовательской сессией и CSRF, не открывая публичный `/mcp` endpoint. Доступны `sprout_read`, `sprout_start_workflow`, создание, обновление, валидация и публикация черновиков workflow. Запуск сохраняет integration bindings и ключ идемпотентности; аппрувы бизнес-операций разрешает штатный workflow engine. Автоматического разрешения аппрувов адаптер не предоставляет.

Путь к приватному JSON-файлу задаётся `SPROUT_PANEL_MCP_SESSION_FILE`. Поля: `baseUrl`, `cookie`, `csrfToken`, `expiresAt`; файл хранится с правами 0600 вне Git. Сессия получается обменом одноразовой ссылки `$panel`, действует ограниченное время и перепроверяется сервером при каждом запросе. По истечении нужна новая ссылка и замена файла сессии, без изменения конфигурации MCP. Адаптер не является постоянным API-ключом.

Для разработки запускайте CLI через установленный `ts-node/register/transpile-only`, задав абсолютный `TS_NODE_PROJECT` на `tsconfig.json`. Конфигурация Codex должна использовать stdio `command`/`args`, а не URL несуществующего `/mcp`. После изменения конфигурации клиент должен перечитать MCP-серверы. Изменение конфигурации само по себе не доказывает доступность tools в уже открытой сессии.
