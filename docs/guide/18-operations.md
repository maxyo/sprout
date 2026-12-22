# 18. Конфигурация и эксплуатация

Настройка установки состоит из нескольких независимых частей: каналы принимают запросы, API-ключи дают доступ к моделям, подключения — к внешним системам, политики ограничивают действия. Начните с обязательных параметров и нужного канала; поиск, хранение и наблюдаемость настраивайте по задачам установки.

## Файл конфигурации

Sprout читает **один** JSON-файл, путь берётся из `CONFIG_FILE` (по умолчанию `./config.json`). Шаблон — [`deploy/config.example.json`](../../deploy/config.example.json).

Ключи в файле лежат в пространстве `sprout/`:

```jsonc
{
  "sprout/app.httpPort": "3100",
  "sprout/history.cleanup.ttlMs": "7776000000"
}
```

Переменные окружения перекрывают их: имя в верхнем регистре через подчёркивания, без префикса. `history.cleanup.ttlMs` → `HISTORY_CLEANUP_TTL_MS`.

## Обязательное

| Ключ | Значение |
|---|---|
| `integration.encryptionKey` | 32 байта в base64 или 64 символа hex. `openssl rand -base64 32`. Им шифруются все сохранённые секреты |
| `llm.runtimeDockerImage` | Образ воркера для изолированных агентов. **В файле-примере его нет, но без него старт падает** |

`llm.runtimeSessionsDir` задаёт каталог сессий и имеет значение по умолчанию `data/sessions`; его не требуется заполнять отдельно.

## Каналы и доступ

Отказ Codex при обработке запроса, включая ошибку схемы инструмента, отображается
как ошибка запуска. Он не считается успешным ответом ассистента. Если модель
несколько раз возвращает ответ неподходящего формата, запуск также завершается
ошибкой; после устранения причины запрос можно повторить.

| Ключ | По умолчанию |
|---|---|
| `slack.enabled` | `false` |
| `slack.signingSecret`, `slack.appToken` | обязательны при включённом Slack |
| `slack.botToken` | для одного воркспейса |
| `slack.clientId`, `slack.clientSecret`, `slack.stateSecret` | для установки через OAuth |
| `telegram.enabled` | `false` |
| `telegram.botToken` | обязателен при включённом Telegram |
| `access.allowedUsers` | `[]` — **пустой список разрешает всех** |
| `admin.slackUserIds` | Bootstrap новых Slack-admin; текущие роли хранятся в DB |

Список scopes для Slack-приложения — в [01 — Быстрый старт](01-quickstart.md#slack).

## Команды

Команды создаёт администратор в панели. Название, prompt, язык, политики модулей и credential aliases хранятся в основной SQLite и обновляются владельцем команды или администратором без рестарта. Обычного участника заранее добавляют по canonical ID; выбор команды в боте не создаёт членство.

Ключи `sprout/team.*`, `sprout/integrations.connections` и `modules.teams` больше не поддерживаются и вызывают ясную ошибку `legacy_team_config`. Глобальные `modules.defaults` остаются настройкой сервера. При обновлении существующей установки сначала выполните согласованный однократный импорт и удалите legacy keys; порядок описан в [руководстве оператора](../guide-development/30-teams-access.md#будущий-однократный-импорт-конфигурации).

Роли и доступ описаны в [Команды и участники](24-teams.md).

## LLM

Агенты используют API-ключи LLM, доступные пользователю или его команде: ключ OpenAI для `codex`, ключ Anthropic для `claude`. Ключи подключают сами пользователи, в конфигурации их нет. Оператор задаёт ограничения выполнения и параметры учёта. Обычный чат-ассистент в текущей маршрутизации требует Codex; возможности отдельных workflow зависят от выбранных кандидатов.

Это правило относится к агентам. У подсистемы эмбеддингов памяти отдельный параметр `memory.embedding.apiKey`, описанный ниже.

| Ключ | По умолчанию |
|---|---|
| `llm.timeoutMs` | `3600000` (1 час) |
| `llm.apiTimeoutMs` | `600000` |
| `llm.apiMaxToolIterations` | `16` |
| `llm.retryMaxAttempts` и родственные | политика повторов |
| `llm.contextCompaction.remainingTokens` | `100000` |
| `llm.contextCompaction.maxOutputTokens` | `16384` |
| `llm.contextCompaction.modelContextWindows` | `{}` — окно каждой модели обязано превышать `remainingTokens` |
| `llm.apiTokenPricing` | `[]` — тарифы для оценки стоимости |
| `llm.openAiPricingUrl`, `llm.anthropicPricingUrl` | внешние каталоги цен |
| `llm.pricingCacheTtlMs` | `3600000` |

Тарифы в `deploy/config.example.json` демонстрационные. Перед использованием оценок стоимости замените их актуальными для вашей установки значениями. Даже точное совпадение модели с записью тарифа означает точность выбора записи, а не подтверждение суммы счётом провайдера.

Встроенные профили моделей: `nano`, `fast`, `balanced`, `smart`, `super-smart`. Каждый — пара кандидатов с запасным вариантом. Для Codex `nano` и `fast` используют `gpt-6-luna`, `balanced` и `smart` — `gpt-6-sol`, `super-smart` — `gpt-6-astra`; у всех `reasoningEffort: medium`. Менять профили из конфигурации нельзя, это часть контракта. Основной ассистент использует `super-smart` и наследует его reasoning effort, запасной кандидат — Claude `claude-opus-4-8`.

## Сеть агентского рантайма

Контейнер агента по умолчанию имеет полный выход в интернет. Ключ `llm.runtimePolicy` позволяет это заменить.

```jsonc
"sprout/llm.runtimePolicy": {
  "resources": {"memoryBytes": 4294967296, "mcplsMemoryBytes": 6442450944, "pidsLimit": 512},
  "network": {
    "mode": "restricted",
    "allow": [
      {"host": "gitlab.example.com"},
      {"host": "*.services.example.com", "ports": [443, 8443]},
      {"host": "api.example.com", "ports": [443]}
    ],
    "providerEndpoints": true,
    "infrastructureEndpoints": true,
    "approvalExpandable": false,
    "approvalMaxRules": 4
  }
}
```

| Режим | Что получает контейнер |
|---|---|
| `open` | Обычная сеть, полный выход |
| `none` | Сети нет вообще |
| `restricted` | Сети нет, но есть шлюз, пропускающий только то, что в списке |

Список `allow` принимает точный домен, поддомены через `*.example.com` (сам `example.com` при этом не разрешён), адрес IPv4 и подсеть. Порты по умолчанию — `[443]`.

**Безусловно запрещены** петлевые адреса, link-local `169.254.0.0/16`, приватные сети и CGNAT — проверка идёт уже после разрешения имени, поэтому подмена DNS не помогает.

В `restricted` адреса выбранного LLM-провайдера подставляются при `providerEndpoints: true`. Режим `none` этой возможности не имеет и блокирует вызов модели из CLI-контейнера. `approvalExpandable: true` разрешает агенту запросить расширение доступа через критическое подтверждение и требует включённого `llm.runtimeMcpBridgeEnabled`.

> **Хост GitLab нужно перечислить самому.** Адрес SCM принадлежит подключению конкретного пользователя, а не конфигурации сервиса, поэтому автоматически он в список не попадает. Если вы используете `restricted` и агенты работают с репозиториями, добавьте свои хосты в `allow` явно. Контейнеров выгрузки и push это не касается — они ходят в сеть напрямую, минуя шлюз.

Полное описание — [17 — Сетевая политика рантайма](../guide-development/17-runtime-egress.md).

## Аппрувы

| Ключ | По умолчанию |
|---|---|
| `approval.policy.mode` | `approvals_for_all` |
| `approval.policy.allowedModes` | все три режима |
| `approval.policy.minimumNoApprovalLevel` | не задан |
| `mcp.approvalTimeoutMs` | `1800000` (30 минут) |
| `mcp.interactionTimeoutMs` | `1800000` |

Смысл режимов разобран в [05 — Политика](05-approvals.md#политика-оператор).

## Модули и права команд

Единственный источник — ключ `sprout/modules` (или переменная `MODULES_CONFIG`):

```jsonc
{
  "sprout/modules": {
    "defaults": [
      {
        "id": "@sprout/scm",
        "kind": "workflow",
        "capabilities": {
          "review": true,
          "develop": false
        }
      }
    ],
    "teams": {
      "platform": [
        {"id": "@sprout/scm", "kind": "workflow", "capabilities": {"develop": true}}
      ]
    }
  }
}
```

Как это читается:

- **`id`** — точное имя пакета. **Возможность** — точное имя workflow или инструмента.
- Записи в `teams` перекрывают `defaults` для этой команды.
- **Модуль без политики включён по умолчанию.**
- Одинаковые `id` внутри одной коллекции отвергаются при загрузке — политики не сливаются.

Разрешения внутри записи:

- `permissions.credentials` — какие источники, псевдонимы и области доступов разрешены. Работает по принципу «запрещено, если не разрешено». Если задан список псевдонимов, селектор обязан его указывать — иначе проверку можно было бы обойти, указав только область.
- `permissions.resources` — `allowPrivateNetwork` и списки разрешённых ресурсов. Приватные адреса требуют явного разрешения.
- `permissions.approvals.allowApprovalBypass` — обход подтверждений **разрешён по умолчанию**, запрещается явным `false`; значение команды перекрывает значение модуля.

Проверки идут во время исполнения, а не только при загрузке: перед вызовом инструмента и перед первым шагом workflow. Отказы видны как `capability_denied`, `team_access_denied`, `workflow_access_denied`.

Подробности — [`docs/runbooks/team-scoped-modules.md`](../runbooks/team-scoped-modules.md).

## Базы данных и история

| Ключ | По умолчанию |
|---|---|
| `storage.path` | `data/tasks.sqlite` |
| `memory.storage.path` | `data/memory.sqlite` |
| `memory.enabled` | `true` |
| `memory.vector.enabled` | `false` |
| `memory.schema.autoMigrateVectorSlots` | `true` |
| `memory.searchMaxResults` | `25` |
| `memory.retrieval.rrfK` | `60` |
| `memory.retrieval.overFetch` | `3` |
| `memory.retrieval.candidatePoolMax` | `500` |
| `memory.retrieval.looseWeight` | `0.4` |
| `memory.retrieval.recencyHalfLifeDays` | `30` |
| `memory.retrieval.weights` | `{"relevance": 0.45, "similarity": 0.25, "recency": 0.15, "scope": 0.15, "importance": 0.15}` |
| `memory.retrieval.relationLimit` | `20` |
| `memory.retrieval.expansionDepth` | `1` |
| `memory.recall.contextMaxBytes` | `12000` |
| `memory.history.enabled` | `false` |
| `memory.access.stampEnabled` | `true` |
| `memory.access.stampIntervalMs` | `21600000` (6 часов) |
| `memory.access.stampMaxPerRecall` | `10` |
| `memory.retention.enabled` | `false` |
| `memory.retention.intervalMs` | `3600000` (1 час) |
| `memory.retention.nodeBudgetPerTick` | `2000` |
| `memory.retention.sessionTtlEnabled` | `true` |
| `memory.retention.sessionTtlMs` | `2592000000` (30 дней) |
| `memory.retention.liveObservationEnabled` | `true` |
| `memory.retention.liveObservationTtlMs` | `259200000` (72 часа) |
| `memory.retention.quarantineEnabled` | `true` |
| `memory.retention.quarantineAgeMs` | `1209600000` (14 дней) |
| `memory.retention.contradictionEnabled` | `true` |
| `memory.retention.dedupEnabled` | `true` |
| `memory.retention.dedupSimilarity` | `0.9` |
| `memory.retention.importanceHalfLifeDays` | `90` |
| `memory.projection.workflowRuns` | `false` |
| `memory.projection.approvals` | `false` |
| `memory.projection.triggers` | `false` |
| `memory.projection.schedules` | `false` |
| `memory.projection.repeatedFailureThreshold` | `2` |
| `memory.embedding.enabled` | `false` |
| `memory.embedding.apiKey` | — (секрет) |
| `memory.embedding.apiUrl` | `https://api.openai.com/v1/embeddings` |
| `memory.embedding.model` | `text-embedding-3-small` |
| `memory.embedding.timeoutMs` | `30000` |
| `memory.embedding.batchSize` | `64` |
| `memory.embedding.maxInputChars` | `8000` |
| `memory.embedding.queryCacheSize` | `256` |
| `memory.embedding.queryCacheTtlMs` | `600000` |
| `history.cleanup.enabled` | `true` |
| `history.cleanup.ttlMs` | `7776000000` (90 дней) |
| `history.cleanup.intervalMs` | `86400000` (сутки) |

Ключи `memory.retrieval.*` настраивают поиск по памяти. `rrfK` — константа
затухания RRF; `overFetch` — во сколько раз каждый проход выбирает больше
запрошенного лимита; `candidatePoolMax` — потолок общего пула перед
ранжированием; `looseWeight` — вес «широкого» дизъюнктивного прохода в слиянии
(`0` полностью его отключает); `recencyHalfLifeDays` — период полураспада
сигнала свежести; `weights` — веса сигналов ранжирования по именам (неизвестные
ключи игнорируются, отсутствующий или нечисловой откатывается к значению по
умолчанию); `relationLimit` и `expansionDepth` — отдельный бюджет и глубина
обхода связей. `memory.recall.contextMaxBytes` — байтовый бюджет текстовой
выжимки `contextJson`, дополнительно зажатый в `mcp.toolResultMaxBytes / 4`.

### История и штамповка обращений

`memory.history.enabled` включает битемпоральную запись: стор сохраняет снимок
**всех** свойств узла на каждую запись. Перед включением надо знать две вещи.

- **Обратной истории не будет.** Всё, что было записано до включения, в историю
  не попадает; чтение, привязанное к моменту раньше включения, вернёт пустой
  граф. Открыть существующий файл с историей можно — сброс базы не нужен.
- **Отдельного API очистки истории нет.** История увеличивает объём базы при каждой записи. Размер зависит от свойств сущности и наличия векторов; оцените рост на данных своей установки.

Из этого следует ограничение на `memory.access.*`. Отдача памяти помечает
использованные записи (`sproutLastAccessedAt`, `sproutAccessCount`) — это
единственная запись, которую делает путь чтения. Она троттлится дважды: не чаще
`memory.access.stampIntervalMs` на запись и не более
`memory.access.stampMaxPerRecall` записей за одну отдачу. **Это бюджет
хранилища, а не оптимизация:** при включённой истории штамповка каждого попадания
заставила бы базу расти от *чтений*, то есть от того, как часто люди задают
вопросы. Уменьшать интервал или снимать лимит на стенде с включённой историей
нельзя без пересчёта бюджета. `memory.access.stampEnabled: false` выключает
штамповку целиком.

Если запись истории не поднялась, стор открывается без неё: чтения «на момент»
теряют системную ось, остальное работает как раньше, в логе появляется `warn`, а
`MemoryGraphService.status()` показывает `historyEnabled: false`.

### Ретенция памяти

`memory.retention.enabled` по умолчанию **выключена**, и это осознанно: каждый её
проход выводит из обращения записи, которые сегодня видны. Обновление сервиса не
должно начать чистить граф, в который никто ещё не заглядывал.

Пять проходов, каждый включается отдельно: TTL записей уровня разговора, TTL живых
наблюдений, карантин автозаписей, которые ни разу не всплыли в выдаче, разрешение
противоречий и дедупликация.

Ничего не удаляется безвозвратно. Проход закрывает окно актуальности и записывает
причину — строка остаётся, чтение «на момент» по-прежнему её видит, а связи не
повисают. Записи, которые агента попросили запомнить, ретенция не трогает вовсе;
единственное исключение — датированные наблюдения (`volatility: 'live'`), потому что
их автор сам объявил снимком, а не постоянным фактом.

Важность со временем затухает, но **это не пишущий проход**: она считается при чтении
и влияет на порядок выдачи и на выбор выжившего при слиянии. Пишущее затухание под
включённой историей добавляло бы строку на каждый узел на каждый тик и раздувало бы
файл без предела.

`memory.retention.nodeBudgetPerTick` ограничивает **чтения** за тик. Полное сканирование
таблицы на единственном писателе SQLite — это тот отказ, который утащит за собой весь
процесс, поэтому неполный проход считается нормой, а долгая транзакция — нет.

### Векторный поиск

Ключи разделяют физическую возможность и model-facing политику:

- `memory.embedding.enabled` вместе с `memory.embedding.apiKey` включает
  провайдер, подгружает `sqlite-vec` и заполняет векторные слоты; внутренний
  formation/reconciliation может искать по ним независимо;
- `memory.vector.enabled` разрешает использовать заполненные слоты в
  пользовательском и model-facing recall.

Если включён только `memory.vector.enabled`, слоты остаются пустыми и поиск идёт
лексический. Если включён только `memory.embedding.enabled`, model-facing recall
остаётся лексическим, но reconciliation семантически сопоставляет
перефразированные claims. Отказ провайдера никогда не роняет запись: запись
сохраняется без вектора, выдача и reconciliation деградируют в лексику, в
метриках это `memory.embedding.request` со статусом `failure`.

**Порядок включения на стенде:**

1. `npm run memory:schema:migrate -- --dry-run`, затем без флага — объявление
   векторного слота на уже материализованной сущности отдаётся библиотекой как
   ломающая миграция, хотя изменение аддитивное. Пропустить этот шаг значит
   получить молча выключенную память: инициализация графа намеренно fail-open, и
   все memory-инструменты начнут отвечать `MemoryUnavailableError`.
2. Включить `memory.embedding.*`; дополнительно включить
   `memory.vector.enabled`, если vector leg нужен и model-facing recall, затем
   перезапустить.
3. `npm run memory:embedding:backfill -- --stale-only` — досчитать векторы для
   записей, сделанных до включения. Команда идемпотентна: повторный запуск
   стоит один проход чтения и ни одного обращения к провайдеру. Флаги:
   `--dry-run` (только план, работает и с выключенным провайдером),
   `--entity <Имя>`, `--page-size <n>`.
4. Проверить `/health/ready`: `memoryVectorEnabled: true` означает, что
   физический vector storage доступен; это не значение model-facing policy key.

**Смена модели** (`memory.embedding.model`) помечает устаревшими все записи
разом — модель входит в дайджест, — поэтому лечится тем же
`--stale-only`-бэкфиллом. **Смена размерности вектора так не лечится**: ширина
поля фиксируется в схеме, и её изменение требует `store.reembedVectorField` с
пересчётом всей таблицы. Размерность поэтому не вынесена в конфиг.

**Объём хранения.** Вектор сохраняется в специализированной таблице и в свойствах узла. Поэтому планируйте место не только под поисковый индекс, но и под основную запись, историю и резервные копии. Оценку делайте на выбранной размерности и реальных данных.

### Основная база и миграции

Fresh baseline создаёт исходную схему только на пустой основной базе. Если обнаружена более старая схема без применённого baseline, запуск завершается с `database_reset_required`. Для установок, уже созданных на baseline, последующие миграции применяются автоматически.

Ошибка не является командой удалить данные. Остановите runtime, установите исход незавершённых внешних изменений и снимите холодную копию основной базы вместе с существующими файлами `tasks.sqlite-wal` и `tasks.sqlite-shm`. Решение о переносе или создании чистой базы принимайте после проверки копии. База памяти мигрируется и резервируется отдельно. Подробнее — [персистентность](../guide-development/05-persistence.md#fresh-only-baseline).

## Прочие рамки

| Ключ | По умолчанию |
|---|---|
| `app.httpPort` | `3100` |
| `app.httpBodyLimitBytes` | `102400` |
| `workflow.nodeTimeoutMs` | `1800000` |
| `schedule.pollIntervalMs` | `30000` |
| `mcp.toolResultMaxBytes` | `262144` |
| `storages.docker` | `{"driver": "local", "driverOptions": {}}` |
| `storages.processorNetworkMode` | `host` |
| `storages.npmCacheVolume` | `sprout-npm-cache` |

`app.httpBodyLimitBytes` ограничивает размер JSON и URL-encoded HTTP-запроса диапазоном от
100 KiB до 8 MiB. Дефолт сохраняет прежний лимит 100 KiB; повышайте его только для доверенных
интеграций с крупными типизированными входами workflow.

`storages.processorNetworkMode` (`host` | `bridge` | `none`) задаёт сеть контейнеров storage-процессора (`checkout`, установка npm-зависимостей, `commit_and_push`, чтение remote HEAD) и не зависит от `llm.runtimePolicy.network`. По умолчанию используется `host`. Проверки проекта и чтение рабочей копии всегда выполняются без сети.

`storages.npmCacheVolume` — имя named-volume общего npm-кэша, который делят все установки зависимостей между сессиями. Volume монтируется только на установку зависимостей: контейнеры, исполняющие проектный код, к нему доступа не имеют. Пустая строка выключает кэш глобально; отдельный вызов отключается входом `useCache: false`. **Перед включением нужен пересобранный worker-образ** — в нём каталог `/npm-cache` создан от пользователя `node`, иначе первое монтирование даст каталог от `root` и `npm ci` упадёт с `EACCES`. Сброс кэша: `docker volume rm sprout-npm-cache`.

Результат инструмента, превышающий `mcp.toolResultMaxBytes`, **отвергается с явной ошибкой**, а не обрезается молча: обрезанные данные выглядят как полные и порождают неверные выводы.

## Логи и метрики

| Ключ | По умолчанию |
|---|---|
| `log.level` | `info` |
| `log.pretty` | `false` |
| `log.file.enabled` | `true` |
| `log.file.directory`, `log.file.maxSize`, `log.file.frequency`, `log.file.retainedFiles` | ротация |
| `metrics.prometheus.endpointEnabled` | `false` |
| `metrics.workflowNameLabelLimit` | `128` |

> `GET /metrics` **не аутентифицирован**. Включайте его только за приватной сетью или обратным прокси с авторизацией.

## HTTP-поверхность

| Маршрут | Назначение |
|---|---|
| `GET /health/live` | Только процесс, зависимости не проверяются |
| `GET /health/startup` | Конфигурация, схема базы, базовая миграция |
| `GET /health/ready` | Готовность принимать нагрузку |
| `GET /metrics` | Метрики, если включены; иначе 404 |
| `POST /webhooks/<провайдер>/<connectionRef>` | Вебхуки провайдеров |
| `GET /auth/integrations/callback` | Возврат из OAuth |
| `GET /panel`, `GET /panel/*` | SPA панели управления, если `panel.enabled`; иначе 404 |
| `GET /api/panel/bootstrap` | Версия и ревизия сборки для панели; 404 при выключенной панели |

## Деплой

После успешного деплоя Ansible автоматически сохраняет два поколения холодных
бэкапов и образы текущего и предыдущего релизов. Остальные старые бэкапы и
неиспользуемые образы Sprout удаляются. Образы, на которые ссылаются работающие
или остановленные контейнеры, сохраняются. При неуспешной проверке здоровья
очистка не выполняется; число поколений задаётся `sprout_retention_generations`
в Ansible inventory.

```bash
deploy/ansible/deploy.sh path/to/inventory.yml
```

Скрипт собирает образы приложения и воркера локально и последовательно
активирует хосты. Первый деплой передаёт все Docker-слои; последующие используют
проверяемый cache на сервере и отправляют только новые слои и metadata образов.

Что важно знать про поведение роли:

- деплой **последовательный**, не параллельный;
- удаление `/var/cache/sprout/image-layout` безопасно, но следующий деплой снова
  передаст полный набор слоёв;
- перед остановкой сервиса роль **отказывается работать**, если есть активные аренды запусков или живые контейнеры воркеров, и повторяет проверку после остановки;
- снимает и проверяет холодные резервные копии основной SQLite и базы памяти;
- до старта нового сервиса применяет миграцию существующей базы памяти из нового образа приложения;
- после запуска требует прохождения проверок `startup` и `ready`;
- **автоматического отката нет** — неудачная активация просто останавливается.

Требования к управляющей машине и настройка инвентаря — [`deploy/ansible/README.md`](../../deploy/ansible/README.md).
