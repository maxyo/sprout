# 02. Карта репозитория

Начните с границы изменения: поведение сервиса находится в `src/`, поставляемые workflow и интеграции — в `packages/`, интерфейс панели — в `web/`. Таблицы ниже помогут найти владельца поведения, прежде чем искать конкретный метод.

```
src/                 сам сервис
  main.ts            bootstrap: NestFactory, порт, shutdown-хуки, process-level ошибки
  app/               композиционный корень
  features/          доменные модули
  platform/          инфраструктурные модули
  shared/            типы, схемы и утилиты без Nest и без состояния
packages/            npm workspace: SDK и пакеты с возможностями Sprout
web/                 SPA панели управления (React + Vite + antd), собирается в dist/panel
test/                тесты подсистем, пакетов и отдельный eval-контур
docker/              скрипты, попадающие в образы воркера и storage
deploy/              Dockerfile'ы, Ansible, алерты, пример конфига
scripts/             сборка пакетов, dev-watch, запускалка eval
docs/                это руководство, пользовательское и runbook'и
agents/              системные промпты встроенных агентов (это код, не документация)
```

## `src/features` — доменные модули

| Модуль | За что отвечает |
|---|---|
| `workflows` | Компиляция и исполнение workflow, каталог, журнал действий, стораджи |
| `agents` | Запуск LLM-агентов: промпты, исполнители, сессии, континуации |
| `channels` | Канало-нейтральный слой + Telegram; durable-очередь обращений |
| `mcp` | Реестр инструментов, диспетчер вызова, видимость, внешние MCP |
| `slack` | Транспорт Slack: Bolt, Web API, Block Kit |
| `memory` | Долговременная память на графе: `retrieval/` (расширение запроса, RRF, ранжирование, обход связей), `embedding/` (провайдер и гибридный поиск), `formation/` (фоновый куратор), `retention/` (фоновая ретенция и консолидация) |
| `identity` | Пользователи, API-ключи LLM, подключения интеграций и их OAuth, шифрование токенов |
| `schedules` | Расписания и подписки на завершение запусков |
| `integrations` | Реестр провайдеров, мастер подключения, установленные пакеты |
| `storages` | Рабочие копии репозиториев поверх docker volumes |
| `triggers` | Приём событий провайдеров и запуск workflow |
| `approvals` | Подтверждения действий, политика, outbox доставки |
| `agent-configs` | Загрузка и валидация YAML/MD деклараций агентов |
| `diagnostics` | Самодиагностика приложения и админ-инструменты хранилищ |
| `modules` | Политика доступа команд к модулям и возможностям |
| `panel` | [Панель](29-panel.md): auth, операционные API, аналитика, редактор, Git и SPA |

Разделение `features/slack` и `features/channels/slack` намеренное: первый — транспорт (Bolt, Block Kit), второй — адаптеры к канало-нейтральным интерфейсам. Telegram живёт целиком в `features/channels/telegram`.

### Внутри `features/workflows`

| Каталог | Что |
|---|---|
| `engine/` | Исполнение: launch, executor, действия, состояние, бюджеты |
| `catalog/` | Discovery пакетов, компиляция DSL, публикация каталога |
| `dynamic/` | Динамические определения, каталог возможностей |
| `runtime/` | Мост «хост ↔ пакеты», контроллер вебхуков, host capabilities |
| `tools/` | Engine-owned инструменты стораджей |
| `entities/` | Сущности TypeORM и их CHECK-инварианты |

Основные точки входа в исполнение и допуск: `engine/runtime/workflow-engine-executor.service.ts` и `engine/workflow-engine-launch.service.ts`.

Каталоги `classification/` и `review/` — тонкие barrel'ы, реэкспортирующие контракты из `@sprout/core` и `@sprout/scm` внутрь хоста. Своей логики в них нет.

## `src/platform` — инфраструктура

| Модуль | Что |
|---|---|
| `config` | Загрузка одного JSON + env-оверрайды, декоратор `@ConfigValue`, `Secret<T>` |
| `persistence` | TypeORM поверх better-sqlite3, реестр сущностей, миграции, сериализатор транзакций |
| `metrics` | Prometheus-реестр, доменный фасад, эндпоинт `/metrics` |
| `health` | Пробы liveness/startup/readiness с TTL-кэшем и политикой |
| `observability` | Pino-логгер в ECS-формате, ротация, редакция секретов, чтение логов |
| `diagnostics` | Снимок ресурсов процесса, cgroup и диска |
| `process-runner` | Единственная точка запуска внешних процессов |
| `scheduler` | Реестр интервалов и таймаутов + heartbeat для health-пробы |

## `src/shared`

Без Nest и без состояния: `contracts/app.types.ts` (`RunMode`, `WorkerRuntimeConfig`, `ManagedRuntimePolicy`), `schemas/` (JSON-контракт ответа агента), `utils/` (`withRetry`, `bounded-cache`, форматирование ошибок, работа со строками и URL).

## `packages`

Workspace-корень. `@sprout/sdk` — публичная граница; пакеты `core`, `scm`, `jira`, `confluence`, `calendar`, `database`, `rabbitmq`, `qa` и `analysis` приносят workflow, контракты, Tools и интеграции. `packages/entities.lock.json` — манифест объявленных сущностей и связей памяти; сборка падает, если объявление исчезло (см. [28 — Сборка](28-build-and-release.md)). Раскладка типового пакета и правила сборки — [24 — Архитектура пакетов](24-packages.md).

## `test`

Основные каталоги повторяют структуру `src/`: `test/features/**`, `test/platform/**`, `test/shared/**`. В `test/features/external-modules` есть отдельные проверки SDK и сборки пакетов без одноимённого feature в `src`. Общие фикстуры — `test/helpers/*`; `test/eval/**` — отдельный контур с YAML-кейсами, runner и Docker-образами. Подробности — [07 — Тесты](07-testing.md).

## Файлы, которые выглядят документацией, но являются кодом

Не удаляйте их при уборке:

- `agents/*.md` и `packages/*/agents/*.md` — системные промпты. Для host-owned агентов парный `.md` обязателен по правилам репозитория. Технически built-in loader также принимает непустой inline `identity.task` и отказывает, только если нет ни одного источника prompt.
- `test/eval/overlay/agents/*.md` — то же для eval-образа.
- `test/eval/fixtures/**/README.md` — часть синтетического репозитория, входные данные модели.
