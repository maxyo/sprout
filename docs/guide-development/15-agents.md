# 15. Агенты: декларации и выбор модели

Декларация агента задаёт его задачу, модель и доступные возможности. Исполнение использует эту декларацию вместе с контекстом пользователя и ограничениями запуска. Разделение позволяет проверить конфигурацию до вызова модели.

## Две подсистемы

- **`features/agent-configs`** — декларации: что за агент, что он умеет, какую модель просит. Не запускает ничего.
- **`features/agents`** — исполнение: промпт, вызов модели, сессии, континуации. См. [16](16-agent-runtime.md).

## Декларации

[`agent-configs/agent-config.service.ts`](../../src/features/agent-configs/agent-config.service.ts) — глобальный сервис: `reload()`, `byName()`, `listAll()`, `onReload()`.

Источники два:

В этом репозитории [AGENTS.md](../../AGENTS.md) требует парный Markdown для host-owned агентов. Возможность загрузчика принять inline `identity.task` не отменяет это соглашение.

1. **Хостовые агенты** — каталог `agents.builtInPath` (по умолчанию `agents/`): пара `<name>.yaml` + `<name>.md`. Markdown — это и есть системный промпт; загрузчик [`built-in/loader.ts`](../../src/features/agent-configs/built-in/loader.ts) падает, если файла нет и нет inline `identity.task`.
2. **Пакетные агенты** — каталог, объявленный пакетом через `provideSproutAgentDirectory(...)`. Имя каноническое: `@sprout/scm/developer`.

Схема — `schemas/agent-config.schema.ts`. Ключевые поля: `identity` (описание + `task`), `llm`, `runtime`, `tools`, `requiredIntegrations`, `memory`, `delegation`, `approvalOverrides`.

Локальные агенты workflow (`agents.include` / `agents.definitions`) дополнительно принимают `defaults` — `session` и `outputSchema` по умолчанию для шагов, вызывающих этого агента. Поле раньше называлось `stepDefaults`; алиаса совместимости нет. Приоритет: явное значение шага → `defaults` агента → корневой `defaults.agent` воркфлоу ([10-workflow-dsl.md](10-workflow-dsl.md), раздел 3.2).

**`identity.task` — единственный источник системных инструкций агента.** Корневой ассистент дополняет его хостовыми блоками (команда, язык, канал), но это делает хост, а не агент.

[Классификатор задач](../../packages/core/workflows/shared/classify-task/agents/task-classifier.yaml) выбирает `scope` по широте запрошенного изменения поведения. Одно изолированное правило или helper вместе с его тестами остаётся `local`, даже если находится внутри сервиса. Согласованные изменения поведения или общего состояния компонента требуют более широкого scope; малое число файлов само по себе не означает `local`. Изменение состояния экрана или панели сохраняет `component`.

У [агентов аудита SCM](../../packages/scm/workflows/audit/agents) действует общая политика проверки предпосылок: `high`/`very_high` confidence требует свидетельств для всей причинной цепочки, включая внешние контракты конкретной версии. Конфигурация репозитория сама по себе не доказывает, как её интерпретирует vendor runtime. Недоступная решающая проверка означает `uncertain` и `low`/`medium`; severity описывает условный ущерб. Схема [schema-review-audit.ts](../../packages/scm/src/contracts/schema-review-audit.ts) отражает это в описаниях полей. Model eval suite `review-audit-evidence` проверяет поддерживаемые legacy aliases и отдельно неподтверждённое утверждение о вымышленном vendor runtime; offline валидация кейсов не заменяет эти запуски.

### Память агента

`memory` — capability policy для физического графа Team текущего пользователя:

```yaml
memory:
  read: true
  write: true
  forget: true
  formation: true
  maxImportance: 0.7
  entities: [Fact, Preference, Person, Project]
  preparation:
    query: {source: currentMessage}
    standing:
      detail: summary
      entities: [Preference]
      limit: 10
      maxBytes: 1024
    topical:
      detail: title
      fallback: user
      entities: [Fact, Person, Project]
      limit: 25
      maxBytes: 2048
```

Отсутствующий блок запрещает память. `write` требует `read`, `forget` требует
`write`, а `formation: true` разрешает встроенному formation-контуру обрабатывать
завершённые turns этого агента. `maxImportance` (0…1, по умолчанию 1) — верхняя
граница importance для явных записей этого агента: runtime клэмпит значение, а не
отклоняет запись. `entities` — allowlist типов. Scopes и visibility
levels в agent policy отсутствуют: Team выбирается из канонического principal
контекста, а не из декларации агента.

Он ищет по текущему user message либо статическому query и собирает две bounded-полосы:
`standing` для долгоживущих правил и предпочтений, `topical` для релевантных запросу
записей. `detail` выбирает `title` или `summary`; каждая полоса имеет свои `entities`, `limit` и
`maxBytes`. Общие правила использования
памяти не нужно дублировать в `<agent>.md`. Полный контракт — в
[18-memory](18-memory.md#политика-агента).

Опциональный `preparation.topical.fallback: user` дополняет topical result записями canonical
`Person` через relation `about`. Релевантный topical hit остаётся первым; при окне больше
одной записи fallback получает bounded tail и затем заполняет свободные места. Поэтому
персональный контекст остаётся частью team graph, а не возвращается в виде row-level user scope.

## Режим инструментов и делегирование

Запуск агента несёт `toolMode`: `full` (по умолчанию) или `read_only`. В
`read_only` опубликованный каталог агента включает инструменты с
`effect: read` плюс фиксированный платформенный allowlist (`ask_user`,
`ask_user_form`, `memory_recall`, `delegate_run`, `list_agents`,
`list_subagent_runs`, room-инструменты). Остальное убирается из каталога, а не
отклоняется на вызове. Источник значения — шаг workflow (`toolMode` в
[10-workflow-dsl](10-workflow-dsl.md)); в декларации агента
такого поля нет.

У общего tool-mode фильтра есть fallback на `annotations.readOnlyHint: true`, когда `effect` не задан. Новые host/package Tools обязаны объявлять effect явно.

`delegate_run` наследует режим: дочерний запуск read-only-агента тоже
`read_only`, независимо от своей декларации, и так же вниз по цепочке.
`list_agents` при этом продолжает перечислять цели. Дочерний запуск при этом
**не** получает durable workflow context вызывающего шага: у него нет ни
attempt fence, ни action journal, ни бюджета, поэтому он выполняется как
вложенный agent run с тем же `workflowName`.

Необязательный `delegates` на шаге workflow сужает допустимые цели
`delegate_run` до перечисленных канонических имён и наследуется дочерним
запуском вместе с режимом.

## Контракт результата

Стандартный worker/conversation response содержит полезную нагрузку (`result`, `nextStatus`, `pullRequest`, `suggestedPrompts`, `threadTitle`), но не технический флаг успеха. Если агент не может выполнить просьбу, он пишет объяснение непосредственно в `result`; это всё равно валидный завершённый ответ, который можно доставить пользователю.

Технический исход назначает только хост после разбора ответа: `AgentRunResult.status` равен `completed`, `blocked` или `failed`. Значение устаревшего поля `success` во входящем JSON игнорируется для совместимости и не управляет handoff, доставкой, продолжениями или retry. Пользовательские `outputSchema` при этом могут содержать собственное поле с таким именем внутри `structuredResult`: оно остаётся частью данных конкретного workflow и не становится статусом запуска агента.

### Согласованность плана и разрешённых изменений SCM

`plan-task-input.amendments` и вход `review-plan.amendments` используют один контракт `scm-planning-amendments`: до 32 требований, ограничений и удалённых намерений, каждое до 4000 символов. `plan-attempt` передаёт одинаковые массивы всем вариантам `technical-planner` и независимому `plan-reviewer`, без преобразования в заметки или обрезки. Для вызовов без правок используются пустые массивы. Ревьюер учитывает явно переданные правки, но не принимает утверждение только из черновика за человеческую правку; настоящий конфликт с исходной задачей остаётся блокирующим. Нормализованный `task` и его критерии приёмки при передаче правок не переписываются.

Планировщик должен отмечать автоматически проверяемые критерии приёмки как `required`, если в репозитории доступен подходящий тестовый инструментарий. Существующий тест считается доказательством только при наличии assertions на требуемое поведение: само выполнение ветки или ручной просмотр её логов недостаточны. Выбор `preferred` не должен служить способом избежать объявления тестового пути.

В инструкциях `technical-planner` каждый тест с `automation: required` должен быть связан через `stepIndices` с шагом, который добавляет или расширяет тест, а точный путь тестового файла должен входить в `affectedPaths` этого шага. Упоминание теста только в `procedure` или `testStrategy` не даёт автору права менять файл. Если тест оформлен отдельным шагом, план также задаёт его зависимость от изменения кода. `plan-reviewer` считает отсутствие такого разрешения блокирующим замечанием.

Черновик `technical-plan-draft` отдельно хранит `testCases[].affectedPaths`. Для `automation: required` Zod требует непустые пути и `stepIndices`; пути должны быть безопасными относительными путями репозитория, а индексы — ссылаться на существующие шаги. В `plan-attempt` проекция `draft` объединяет пути каждого шага с явными путями связанных обязательных тестов **до ревью и допуска**. Дубликаты удаляются, превышение 128 путей на шаг блокирует проекцию без обрезки. Пути `preferred`/`manual_only` не расширяют разрешения; для них используется пустой список, а необходимые изменения указываются в самих шагах.

Формат готового `TechnicalPlan` не меняется: пути остаются в `steps[].affectedPaths`, и автор получает тот же объём изменений, который видел ревьюер. Пути не извлекаются из прозы и не добавляются после утверждения. Ограничение путей автора остаётся отдельным обязательным барьером. Если автор возвращает `completion.status: incomplete`, `validate-scm-change` запрещает коммит и сохраняет причины из `completion.unresolved` в `implementation_incomplete.detail`, ограниченном 4000 байтами UTF-8.

`change-author` и `patch-author` перед завершением запускают доступные применимые локальные проверки проекта, включая сборку/проверку типов и тесты. Успешный запуск тестов не заменяет проверку типов. Ошибки исправляются только в разрешённых путях, без ослабления тестов, настроек компилятора или gate; невозможность выполнить обязательную проверку отражается как незавершённая работа. Установка зависимостей и сетевые операции не разрешаются. Самопроверка автора не заменяет независимый `validate-scm-change`, который повторно проверяет результат перед публикацией.

## Выбор модели

Цепочка из шести шагов, полезно держать целиком:

1. **Декларация.** В YAML агента поле `llm` — либо `{profile}`, либо `{candidates: [{provider, model, reasoningEffort?}]}`, где `provider` — `codex` или `claude` (`schemas/agent-llm.schema.ts`).
2. **Разворачивание профиля.** [`agent-configs/llm-profiles.ts`](../../src/features/agent-configs/llm-profiles.ts) → `resolveLlmCandidates()`. Профили `nano`, `fast`, `balanced`, `smart`, `super-smart` — каждый пара кандидатов с запасным вариантом. Для Codex `nano` и `fast` выбирают `gpt-6-luna`, `balanced` и `smart` — `gpt-6.1-sol`, `super-smart` — `gpt-6-astra`. Claude-кандидаты `nano`/`fast` используют `claude-haiku-5-5`, `balanced` — `claude-sonnet-5-5`, `smart` — `claude-opus-5-5`. Запасной кандидат `super-smart` — Claude `claude-opus-5-5`. Все профили задают `reasoningEffort: medium`; основной `assistant` использует `super-smart` без переопределения и наследует это значение. `reasoningEffort` навешивается **только** на codex-кандидата.
3. **Для шага workflow.** `workflows/engine/agent-llm-resolution.ts` → `resolveWorkflowAgentLlmBinding()`. Схемы кандидатов — `engine/llm-selection.ts`: дискриминированное объединение `openai | anthropic`, до 16 кандидатов, `independenceGroupId`.
4. **Допуск по доступам.** `agents/llm/llm-access-router.service.ts`: `selectAvailable`, `admitWorkflowCandidate`, `resolveWorkflowDecisionCredential`, `markUsageLimitReached`. API-ключи берутся из `identity/auth/credential-manager.service.ts` и `team-credential.service.ts`.
5. **Фиксация решения в снимке запуска.** `WorkflowEngineModelDecisionSchema` / `WorkflowLlmExecutionDecisionSchema` (`agents/llm/contracts/workflow-llm-decision.ts`). После допуска модель уже не переигрывается.
6. **Исполнение.** `agents/llm/llm-executor.service.ts` маршрутизирует на конкретного исполнителя.

Приоритет: значение на шаге workflow → значение в декларации агента → **ошибка компиляции каталога**. Молчаливого умолчания нет намеренно: глобальных дефолтов модели в конфигурации не существует.

## Паритет форка сессии

Форк использует ту же сессию на стороне провайдера, поэтому источник и форк обязаны разрешаться в **одинаковую упорядоченную пару provider/model** и одинаковый режим рантайма. Проверяет `assertWorkflowForkAgentParity` при сборке каталога, код ошибки — `agent_session_fork_mismatch`.

А `reasoningEffort` в тождество сессии **не входит** намеренно — благодаря этому дешёвый разведчик и дорогой аудитор могут делить одну прогретую сессию. Это не недосмотр, а несущая часть экономики: см. [16](16-agent-runtime.md#сессии-и-континуации).

## Границы

- `agent-configs` не запускает агентов и не резолвит доступы.
- `agents` не решает, какая модель нужна шагу workflow, — это делает движок на допуске.
- Ни один из них не хранит секреты: доступы приходят из `identity/auth`.

Потоковые вызовы Codex используют окончательные аргументы из `response.output_item.done` / `response.completed`. Полный JSON в `response.function_call_arguments.done` не должен повторно склеиваться с накопленными дельтами. Аргументы далее проходят обычную Zod-валидацию инструмента.
