## Назначение проекта

`Sprout` — NestJS-сервис для запуска LLM-агентов и workflow из Slack, Telegram, Jira, webhook/trigger-потоков и MCP. Сервис резолвит пользователя, команду, язык, LLM-профиль, credentials и доступные tools, выполняет агента in-process или в изолированном CLI/runtime, сохраняет run history в SQLite и публикует результат обратно в канал запуска.

## Базовые правила работы

1. Все изменения в коде делать на TypeScript в стиле текущего проекта (`strict`, без `any`).
2. Для валидации входных, конфигурационных и LLM-данных использовать Zod-схемы и не обходить их.
3. Значимые изменения логики сопровождать тестами в `test/**/*.test.ts`.
4. Комментарии в коде не добавлять без необходимости; предпочтительнее понятные имена и локальная структура.
5. Для поиска ссылок, определения символов, rename/refactor и диагностики по коду использовать JetBrains/IDE MCP, когда это применимо.
6. Скорее всего параллельно с тобой могут работать другие ИИ агенты, поэтому будь готов к неожиданным изменениям в коде. Старайся не перетереть чужой код.

## Где искать ответы

Подробности живут в [docs/guide-development](docs/guide-development/README.md) — документации для разработчика сервиса. Этот файл её не пересказывает, а адресует.

| Вопрос | Куда |
|---|---|
| Как поднять локально, что гонять перед коммитом | [01-setup](docs/guide-development/01-setup.md) |
| Что где лежит | [02-repo-map](docs/guide-development/02-repo-map.md) |
| Слои, композиционный корень, путь запроса | [03-architecture](docs/guide-development/03-architecture.md) |
| Соглашения: Zod, `@ConfigValue`, ошибки, DI, ESLint | [04-conventions](docs/guide-development/04-conventions.md) |
| SQLite, транзакции, миграции, fresh-only baseline | [05-persistence](docs/guide-development/05-persistence.md) |
| Кто эмитит события и кто слушает | [06-events](docs/guide-development/06-events.md) |
| Тесты, хелперы, как запустить один | [07-testing](docs/guide-development/07-testing.md) |
| Жизненный цикл прогона workflow | [08-workflow-lifecycle](docs/guide-development/08-workflow-lifecycle.md) |
| Fencing, action journal, outbox, recovery | [09-workflow-durability](docs/guide-development/09-workflow-durability.md) |
| Справочник DSL v3 | [10-workflow-dsl](docs/guide-development/10-workflow-dsl.md) |
| Контракт JavaScript-выражений | [11-workflow-expressions](docs/guide-development/11-workflow-expressions.md) |
| Сборка каталога и publication fence | [12-workflow-catalog](docs/guide-development/12-workflow-catalog.md) |
| Динамические определения | [13-workflow-dynamic](docs/guide-development/13-workflow-dynamic.md) |
| Стораджи и рабочие копии | [14-workflow-storages](docs/guide-development/14-workflow-storages.md) |
| Декларации агентов и выбор модели | [15-agents](docs/guide-development/15-agents.md) |
| Рантайм агента, Docker, сессии, скрипты `docker/` | [16-agent-runtime](docs/guide-development/16-agent-runtime.md) |
| Сетевая политика рантайма | [17-runtime-egress](docs/guide-development/17-runtime-egress.md) |
| Память | [18-memory](docs/guide-development/18-memory.md) |
| Каналы и durable-очередь обращений | [19-channels](docs/guide-development/19-channels.md) |
| MCP: реестр, диспетчер, видимость | [20-mcp](docs/guide-development/20-mcp.md) |
| Подключения и границы секретов | [21-integrations](docs/guide-development/21-integrations.md) |
| Аппрувы | [22-approvals](docs/guide-development/22-approvals.md) |
| Расписания и триггеры | [23-schedules-triggers](docs/guide-development/23-schedules-triggers.md) |
| Архитектура и загрузка пакетов | [24-packages](docs/guide-development/24-packages.md) |
| SDK | [25-sdk](docs/guide-development/25-sdk.md) |
| Health, метрики, логи, диагностика | [26-observability](docs/guide-development/26-observability.md) |
| **Точки расширения ядра** | [27-extending](docs/guide-development/27-extending.md) |
| Сборка пакетов, CI, деплой | [28-build-and-release](docs/guide-development/28-build-and-release.md) |

Пользовательская документация — [docs/guide](docs/guide/README.md): каналы, запуск и создание workflow, интеграции, аппрувы, эксплуатация.

## Карта кода

- [src/main.ts](src/main.ts) — bootstrap NestJS, HTTP-порт, shutdown и process-level ошибки.
- [src/app/runtime.module.ts](src/app/runtime.module.ts) — единственное место со списком feature-модулей; порядок значим.
- [src/features](src/features) — 15 доменных модулей; крупнейший `workflows` (68k строк).
- [src/platform](src/platform) — config, persistence, health, metrics, observability, diagnostics, process-runner, scheduler.
- [src/shared](src/shared) — типы, схемы и утилиты без Nest и без состояния.
- [packages](packages) — `@sprout/sdk` и девять workflow/integration пакетов.
- [agents](agents) — host-owned агенты; `<name>.md` рядом с `<name>.yaml` **обязателен**, это системный промпт, а не документация.
- [deploy/config.example.json](deploy/config.example.json) — пример runtime-конфига.

## Тесты и проверки

- [test/features](test/features), [test/platform](test/platform), [test/shared](test/shared) — зеркалят `src/`.
- [test/eval](test/eval) — opt-in Docker eval; см. [test/eval/README.md](test/eval/README.md).
- `npm run build`, `npm run lint`, `npm run test` — основные гейты.
- `npm run typecheck` — сборка пакетов + `tsc` по тестовому проекту + тесты пакетов.
- `npm run workflow:validate` — read-only сборка и валидация каталога из пакетов под `packages`.
- `npm run workflow:explain -- --workflow <name> [--step <id>] [--json]` — типизированное окружение воркфлоу по шагам: рёбра, условность, тип `steps.<id>.output`.
- `npm run workflow:eval -- --workflow <name> --inputs <fixture> (--step <id> | --expr '<javascript>')` — вычисление JavaScript на фикстуре без запуска движка; `--steps`/`--roots` для окружения.
- `npm run workflow:packages:build` / `:check` — сборка пакетов; `:check` добавляет побайтовую репродьюсибилити и инвентарь `npm pack`.
- `npm run workflow:schema-descriptions:audit` — аудит описаний в контрактах; `--strict-semantic` делает шаблонные описания ошибкой.
- `npm run test:eval` — строгий Docker eval; `EVAL_CASE`, `EVAL_SUITE`, `EVAL_PROVIDER`, `EVAL_AGENT` обязаны выбрать существующий кейс.
- Прогонять всё целиком не нужно — достаточно того, что относится к затронутой части. Для точечного запуска сначала хотя бы раз выполнить `npm run workflow:packages:build`.

CI (`.github/workflows/ci.yml`): `typecheck` → `lint` → `test:coverage` → `test:eval:offline`. **`workflow:validate` и `workflow:packages:check` в CI не входят** — при правках DSL или раскладки пакета запускайте их руками.

## Деплой

- [deploy/ansible/deploy.sh](deploy/ansible/deploy.sh) — единый SSH deploy; последовательный, с холодным бэкапом и health-гейтами, без автоотката.
- [deploy/ansible](deploy/ansible) — роль, инвентари, preflight.
- [deploy/alerts](deploy/alerts) — alert rules; **`runbook_url` в них ссылаются на якоря [docs/runbooks/runtime-sli-alerts.md](docs/runbooks/runtime-sli-alerts.md), переименование разделов ломает ссылки у дежурного.**
- [docker](docker) и [scripts](scripts) — entrypoints, генерация конфигов, сборка пакетов.

## Правила обновления документации

1. Изменение кода, которое меняет назначение проекта, runtime flow, модульные границы, конфигурацию, контракты или команды проверки, обновляет соответствующий раздел [docs/guide-development](docs/guide-development/README.md) **в том же изменении**.
2. Изменение user-facing поведения (команды каналов, входы workflow, тексты отказов) обновляет [docs/guide](docs/guide/README.md) в том же изменении.
3. Этот файл держать картой ссылок: сюда попадают только правила работы, команды проверки и адреса. Подробности — в гайд.
4. После правки проверять, что markdown-ссылки ведут на существующие пути.
