<p align="center">
  <img src="./logo.svg" alt="Sprout" width="240">
</p>

<h1 align="center">Sprout</h1>

<p align="center">LLM-агенты и workflow для работы команды — из чата, по расписанию и по событиям.</p>

Sprout — сервис, который вы разворачиваете у себя. Он связывает Slack и Telegram с инструментами команды: GitLab, Jira, Confluence и другими системами. Можно попросить его разобраться в репозитории, проверить merge request или выполнить изменение по плану. Повторяемую задачу можно описать как workflow: граф шагов с проверяемыми входными и выходными данными.

Перед запуском Sprout определяет пользователя и команду, выбирает доступную модель и подключения. Во время работы сохраняет состояние прогона в SQLite, запрашивает необходимые подтверждения и показывает ход выполнения. Для запуска из чата результат приходит в канал обращения.

## Попробовать в работающем сервисе

Напишите боту в Slack или Telegram. В Slack первичная настройка поможет выбрать команду, подключить API-ключ LLM и интеграции.

Для первого workflow подойдёт `debate`: ему нужен доступ к модели, но не требуется подключение к GitLab или Jira.

```text
$workflow debate {"question": "Как хранить историю событий нашего сервиса?"}
```

В Telegram используйте `/workflow` вместо `$workflow`. Доступные workflow можно посмотреть командой `$workflows` или `/workflows`.

Подробнее: [первый запуск](docs/guide/01-quickstart.md), [работа в чате](docs/guide/02-chat.md), [каталог задач](docs/guide/04-catalog.md).

## Как устроена работа

Агент выбирает действия в ходе разговора. Workflow задаёт последовательность и условия заранее: например, прочитать тикет, составить план, получить подтверждение и опубликовать изменение. Внутри workflow тоже могут работать агенты.

```mermaid
flowchart LR
    C["Slack · Telegram"] --> A["Ассистент"]
    A --> T["Инструменты и специалисты"]
    A --> W["Workflow"]
    E["Расписания · вебхуки"] --> W
    W --> S["Инструменты · агенты · дочерние workflow"]
    W <--> D[("Состояние в SQLite")]
    T --> R["Результат"]
    S --> R
```

Агенты в режиме `direct` работают в процессе сервиса. Режим `agent` запускает CLI в Docker-контейнере с рабочим пространством. Подготовка репозитория, установка зависимостей и публикация изменений задаются отдельными шагами workflow.

Подтверждения зависят от типа действия и настроенной политики. Если запрос на изменение уже отправлен, а его результат неизвестен, Sprout может завершить прогон со статусом `recovery_required`. Оператору нужно проверить фактический результат во внешней системе перед повторным запуском. Подробнее — [подтверждения](docs/guide/05-approvals.md) и [статусы прогонов](docs/guide/03-workflows.md).

## Развернуть локально

Понадобятся Node.js из [`.nvmrc`](.nvmrc), npm, Docker для изолированных агентов и образ рабочего контейнера. Начните с конфигурации из репозитория:

```bash
nvm use
npm ci
npm run web:install
cp deploy/config.example.json config.json
openssl rand -base64 32
```

Образ воркера собирается отдельно из корня репозитория:

```bash
docker build -f deploy/docker/worker.Dockerfile -t sprout-worker:local .
```

Сборке нужны работающий Docker и доступ к реестрам зависимостей. Можно использовать и заранее собранный совместимый образ.

Запишите сгенерированное значение в `sprout/integration.encryptionKey`, а имя образа `sprout-worker:local` — в `sprout/llm.runtimeDockerImage`. Это обязательные параметры; одного копирования примера недостаточно.

```bash
npm run build
npm start
curl --fail http://localhost:3100/health/ready
```

Ответ readiness показывает готовность сервиса по включённым проверкам. Для общения с ботом дополнительно нужны включённый канал и доступный ему API-ключ LLM. Полная последовательность, включая настройку Slack и Telegram, — в [быстром старте](docs/guide/01-quickstart.md).

Конфигурация использует ключи вида `sprout/app.httpPort`. Команда `npm start` по умолчанию читает `./config.json`; другой путь задаётся через `CONFIG_FILE`. Переменные окружения могут переопределять параметры. Формат, обязательные значения и ограничения описаны в [руководстве по эксплуатации](docs/guide/18-operations.md).

## Найти нужное руководство

| Задача | С чего начать |
|---|---|
| Пользоваться Sprout из чата | [Руководство пользователя](docs/guide/README.md) |
| Выбрать готовый workflow | [Каталог](docs/guide/04-catalog.md) |
| Написать свой workflow | [Устройство workflow](docs/guide/10-authoring-intro.md) → [сквозной пример](docs/guide/17-tutorial.md) |
| Написать пакет или интеграцию | [Пакеты](docs/guide/15-authoring-package.md) → [публичный SDK](packages/sdk/README.md) |
| Изменить сам сервис | [Руководство разработчика](docs/guide-development/README.md) |
| Развернуть или обновить установку | [Эксплуатация](docs/guide/18-operations.md) → [Ansible deploy](deploy/ansible/README.md), точка входа [deploy.sh](deploy/ansible/deploy.sh) |
| Разобрать сбой | [Диагностика](docs/guide/21-troubleshooting.md) → [runbook алертов](docs/runbooks/runtime-sli-alerts.md) |

## Контракты ответов агентов

Разговорные агенты (**Conversation agents**) возвращают `result`, `suggestedPrompts` и `threadTitle`. Рабочие агенты (**Worker agents**) добавляют `nextStatus` и `pullRequest` с параметрами изменения, включая `removeSourceBranch` и `labels`.

Технический статус `completed | blocked | failed` присваивает хост. Старое поле `success` не управляет этим статусом, доставкой или повтором.

Парсер учитывает необязательные поля и явные `null` (в терминах контракта — explicit `null`s). Точная схема результата зависит от вида вызова: у шага workflow её объявляет сам workflow. Подробнее — [декларации агентов](docs/guide-development/15-agents.md) и [контракты workflow](docs/guide/12-authoring-contracts.md).

## Работа с репозиторием

Код сервиса находится в `src/`, пакеты с workflow и интеграциями — в `packages/`, определения агентов хоста — в `agents/`. Основные правила изменений собраны в [AGENTS.md](AGENTS.md), карта кода — в [руководстве разработчика](docs/guide-development/02-repo-map.md).

Проверки выбирают по изменению. Для TypeScript-кода доступны:

```bash
npm run typecheck
npm run lint
npm run test
```

При изменении workflow дополнительно нужен `npm run workflow:validate`, при изменении поставки пакета — `npm run workflow:packages:check`. Docker eval запускается отдельно и требует подходящего окружения. Подробности — [тестирование](docs/guide-development/07-testing.md) и [сборка и релиз](docs/guide-development/28-build-and-release.md).
