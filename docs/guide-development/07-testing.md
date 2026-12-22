# 07. Тесты

Начните с проверки поведения, которое меняете. Тест отдельного сервиса, проверка каталога и Docker eval отвечают на разные вопросы; полный запуск нужен, когда изменение затрагивает несколько границ. Ниже — команды и существующие фикстуры, с которых удобнее начать.

## Стек

Встроенный `node --test` + `ts-node/register/transpile-only`, ассерты из `node:assert/strict`. Тест объявляется как `void test('...', () => { ... })`.

Nest-контейнер почти нигде не поднимается: тесты импортируют реальные типы из `src/` и подставляют ручные стабы (`as unknown as XService`). Это позволяет проверять поведение без запуска всего приложения. При изменении сигнатуры обновляйте стаб так, чтобы он продолжал моделировать реальный контракт зависимости.

## Раскладка

```
test/features/<домен>/*.test.ts   зеркалит src/features
test/platform/*.test.ts           конфиг, персистентность, миграции, health, метрики
test/shared/*.test.ts             утилиты
test/helpers/*.ts                 общие фикстуры (не тесты — вне glob'ов)
test/eval/**                      отдельный контур, см. ниже
packages/<pkg>/test/*.test.ts     тесты пакетов
```

Тесты движка находятся в `test/features/workflows`, исполнения агентов — в `test/features/agents`. Полный список удобнее смотреть в дереве `test/`: он меняется вместе с кодом.

## Хелперы, которые надо переиспользовать

Прежде чем писать фикстуру руками, посмотрите [`test/helpers/`](../../test/helpers/):

| Хелпер | Что даёт |
|---|---|
| `config.helper.ts` | `createAppConfig(overrides?)` — полный `AppConfig` со всеми полями; `secret(value)`; `TEST_INTEGRATION_ENCRYPTION_KEY` |
| `sprout-package-fixture.ts` | `writeSproutPackageFixture(options)` — генерирует на диске тестовый пакет с `dist/main.cjs`, метаданными и дескрипторами. Главный хелпер для тестов загрузчика пакетов |
| `workflow-run.fixture.ts` | `catalogWorkflowRunFixture(input?)` |
| `chat-context.helper.ts` | `createChatContext(overrides?)` |
| `user.helper.ts` | `createUserEntity(overrides?)` |
| `docker-runtime.helper.ts` | `createTestDockerRuntime(overrides?)` |
| `docker-agent-executor.helper.ts` | `createCodexAgentExecutor()`, `createClaudeAgentExecutor()` |
| `workflow-storage.helper.ts` | `workflowStorageResult(...)` |

Для тестов пакетов образец — [`packages/scm/test/support/tool-context.ts`](../../packages/scm/test/support/tool-context.ts): `workflowToolContext()` и `mutationToolContext()`. Обратите внимание, что по умолчанию `host.invoke` там бросает исключение — тест Tool'а не должен дёргать возможности хоста.

## Как запустить один тест

```bash
# один файл
TS_NODE_PROJECT=tsconfig.test.json node -r ts-node/register/transpile-only --test \
  test/features/workflows/workflow-dsl-v2.test.ts

# один кейс внутри файла
TS_NODE_PROJECT=tsconfig.test.json node -r ts-node/register/transpile-only --test \
  --test-name-pattern='имя теста' test/features/workflows/package-module-loader.test.ts

# один пакет
npm run test -w @sprout/scm

# последовательный запуск для диагностики зависимости от параллелизма
TEST_CONCURRENCY=1 npm run test:root
```

**Перед ручным запуском одиночного файла хотя бы раз выполните `npm run workflow:packages:build`** — иначе импорты `@sprout/*` не резолвятся. Скрипты `test:root` и `test:packages` делают это сами.

`test:root` и `test:coverage` запускаются с `DISABLE_V8_COMPILE_CACHE=1`: ts-node подключает `v8-compile-cache-lib`, который неатомарно пишет общий кэш в `/tmp/v8-compile-cache-<uid>`, и параллельные процессы читают рваный blob и падают по `SIGTRAP` (`V8_Fatal … unreachable code` в `CodeSerializer::Deserialize`). При ручном параллельном запуске выставляйте эту переменную сами.

## Наборы

| Скрипт | Что |
|---|---|
| `test` | `test:root` + `test:packages` + `test:eval:offline` |
| `test:root` | сборка, затем `test/features`, `test/platform`, `test/shared` |
| `test:packages` | `npm run test --workspaces --if-present` |
| `test:coverage` | то же, что `test:root`, с порогами **lines 55 / functions 65 / branches 70** |
| `test:eval:offline` | валидация eval-каталога + unit-тесты runner'а, без Docker и без провайдеров |
| `test:eval` | настоящие запуски в Docker, нужны доступы к провайдерам |

`test:eval:offline` по умолчанию использует `test/eval/config.eval.json`, чтобы
локальный пользовательский `config.json` не влиял на проверки overlay. Явный
`CONFIG_FILE` сохраняется. При прямом запуске eval-файла через `node --test`
передавайте `CONFIG_FILE=./test/eval/config.eval.json` самостоятельно.

## Тесты, которые сторожат не код

Про них легко забыть, а они падают в CI:

- **`test/platform/readme-docs.test.ts`** — README не должен упоминать несуществующий npm-скрипт и обязан содержать несколько конкретных фраз про контракты ответа агента.
- **`test/platform/deploy-tooling.test.ts`** — версии Claude CLI и SDK пиннуются одновременно в двух Dockerfile'ах.
- **`test/platform/persistence-baseline.test.ts`** — список таблиц baseline зафиксирован явно.

## Eval-сьюта

Отдельный контур в [`test/eval/`](../../test/eval/): сценарные кейсы `*.case.yaml`, которые запускают настоящие запуски в Docker с настоящими моделями и проверяют результат.

Устройство, переменные окружения и формат кейса описаны в [`test/eval/README.md`](../../test/eval/README.md). Из того, что стоит знать сразу:

- центральные кейсы agent и dynamic_workflow живут в `test/eval/cases/`, workflow-кейсы — рядом с
  `workflow.yaml`, а сценарии команды — в `packages/<pkg>/evals/`. Последние явно задают
  `workflow: {name: ...}` и могут проверять workflow другого пакета из валидированного каталога;
  `self` доступен только рядом с workflow. Для package-level кейсов добавьте `evals` в
  `package.json.files`. Кейс и относительные input-файлы проверяются по inventory пакета;
- discovery опирается на каталог и package inventory, которые проверяет `workflow:validate`;
- `test/eval/overlay/` — накладка, которая копируется поверх `src/` **только внутри eval-образа**; поэтому она исключена из `tsconfig.test.json` и из ESLint;
- только `memory_written` может запросить `includeEnded: true`: отдельный bounded
  snapshot сохраняет текущие и закрытые записи без freshness TTL, но исключает
  retracted/tombstones и соблюдает agent read policy, allowlist сущностей и Team.
  Он несовместим с `includeHistorical: true` (valid-time snapshot) и раскрытием
  связей; отсутствие и convergence используют только current graph. Runner требует
  подтверждённый режим ответа, сохраняет views раздельно в `memoryGraphEvidence`,
  а при truncation не подтверждает максимальное число записей;
- `memory-review-finding-written` использует отдельную [review-фикстуру](../../test/eval/fixtures/typescript-fulfillment-review/PROVENANCE.md)
  с проходящими build/tests и непокрытой новой веткой. Регрессия удаляет ветку в
  временной копии и проверяет, что штатные тесты пропускают дефект, а независимый probe ловит;
- перед обычным agent-шагом runner один раз фиксирует текущее время и передаёт его
  в `/eval/run.observedAt`; то же значение остаётся в `executionInput.steps[].observedAt`.
  Production-renderer добавляет время к сообщению пользователя. Явные исторические
  timestamps API и replay сохраняются; поля памяти и проверки свежести не подменяются;
- harness задаёт eval app `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=10000`: попытка подключения к каждому адресу ограничена существующим десятисекундным бюджетом соединения Undici. Автовыбор IPv4/IPv6 и проверка TLS сохраняются; настройка не добавляет повторов и применяется при запуске контейнера без пересборки образа;
- Git-коммиты `repository`-фикстур создаются с фиксированными author/committer timestamps,
  поэтому одинаковые base и patch дают воспроизводимые `baseSha`/`headSha`;
- `gitlab.patches` принимает от одного до четырёх patch-файлов по порядку вместо `patch`,
  с отдельным commit для каждого; обе формы требуют `scenario.mergeRequest` и взаимоисключаются.
  `previousHeadSha` — parent последнего patch commit (при одном или без patch — `baseSha`),
  доступный в inputs, memory seed и body исходных discussion notes. Это позволяет проверить
  замечание о прошлой ревизии на действительно исправленном текущем HEAD;
- для настоящего исходного репозитория используется `repository-source.json`: URL без credentials,
  исходный commit/tree и SHA-256 приватного `repository.bundle`. Импорт через
  [`scripts/prepare-eval-repository.ts`](../../scripts/prepare-eval-repository.ts) принимает
  готовый bundle или `--source` локального/удалённого Git-репозитория. Bundle не коммитится в Sprout;
  отсутствие, несовпадение digest, commit или tree роняет подготовку. Команда описана в
  [README eval'ов](../../test/eval/README.md);
- `agentOutputs` в workflow-кейсе подставляет структурированный ответ локального агента из
  колокейтед-файла вместо вызова провайдера: движок всё равно валидирует его по контракту агента,
  а объявленный агент, до которого запуск не дошёл, роняет trial. Это то, чем workflow с единственным
  модельным решением проверяется в Docker без вызовов модели; credentials для preflight пока
  обязательны. Набор `workflow-contract-boundaries` проверяет нормализацию confidence, ссылки на
  evidence и невалидный enum ответа классификатора. Сьюта `planning-draft-contract` тем же
  механизмом скриптует классификатор и planner без LLM и проверяет точное объединение обязательного
  тестового пути с финальным шагом до approval (`plan-required-test-path-union`); credentials для
  preflight всё равно обязательны. См. раздел «Scripted agent outputs» в README eval'а;
- `initialAgentOutputs` использует тот же registry, но подменяет только первый вызов указанного
  агента для trial principal; последующие вызовы идут к модели, пересечение с `agentOutputs`
  запрещено. Счётчик должен быть ровно 1. Это fault injection для recovery-кейса:
  `plan-revises-until-review-accepts` оставляет reviewer и исправление живыми и требует
  `settled.attempt` от 1 до 2 плюс evidence отказа, доработки и принятия;
- `plan-required-test-path-union` явно задаёт `approvals.default: deny`: это поведение именно этого
  deterministic-кейса, чтобы обязательный approval, случайно достигнутый на exempt-ветке, не дал
  false green. Eval-адаптер отвечает только на изолированную approval-доставку с совпадающими eval
  user/thread и поддерживаемым subject; `question_set` и чужие waits не превращаются в approval.
  Остальные кейсы выбирают default согласно проверяемому поведению;
- Jira `editOnRead: {ordinal: 2, description: '...'}` в issue-фикстуре один раз меняет описание
  перед N-м прямым GET этой issue; readback `externalEdits` отделён от workflow mutations.
  Это управляемая смена источника для проверки stale guard, а не оценка качества intake;
- авто-выбор доменов аудита проверяется не только списком выбранных доменов: `coverageComplete` обязан
  быть `true`, иначе один лишь успешный selection не доказывает покрытие всего diff. Это закреплено
  кейсом `audit-auto-domain-selection`;
- фильтры `EVAL_CASE`, `EVAL_SUITE`, `EVAL_PROVIDER`, `EVAL_AGENT` обязаны выбрать существующий кейс — опечатка не пройдёт молча.
- ошибка общей подготовки suite (например, сборки app/worker image) записывается для всех
  выбранных ячеек, ошибка подготовки отдельной ячейки (например, seed credentials) — только
  для неё. В JSON/HTML это failed с проверкой `fixture_setup`, даже если workflow ещё не запускался;
  процесс тестов также завершается с ошибкой. Детали ограничены по длине и очищаются от credentials.
- ошибка дочернего агента сохраняется в telemetry как `failure: {code, message}`, даже при
  нулевых tokens и обработке через `onFailure: return`. JSON/HTML и диагностика failed-ячейки
  содержат ограниченную, очищенную production sanitizer'ом причину. Успешное восстановление
  после ошибки агента само по себе не делает весь trial неуспешным.
- workflow-кейсы с `llm_judge` удерживают рабочие хранилища своего eval-пользователя до окончания
  проверок, включая хранилища persisted children. Eval-накладка откладывает terminal cleanup;
  runner освобождает удержание в `finally` с отдельным 30-секундным бюджетом. Дополнительные
  пути освобождения — TTL два часа и shutdown. Production lifecycle не меняется.
- `evidence` включает отдельную Team на trial и собирает bounded/redacted данные корня и persisted
  children: выбранные поля шагов, фактические agent runs, разрешённые model decisions, сохранённую
  память и checkout references. `workflow_evidence_complete` не принимает отсутствующие,
  усечённые или несогласованные данные. Required selector требует завершённый, не пропущенный шаг и
  все явно запрошенные поля каждого такого выполнения; необязательные поля выбираются отдельно;
- `workflow_model_selection` сверяет фактический provider/model/runtime/effort каждого вызова с
  immutable решением для этого шага, затем применяет policy по profile и обязательным ролям.
  Judge отдельно оценивает оправданность глубины по риску **и** сложности; один успешный запуск
  не доказывает оптимальность модели. Пропущенный по условию шаг не считается вызванной моделью;
- `llm_judge` с `workspaceSource: evidence` читает последний retained checkout из выбранных
  workflow, в том числе repair child. Он обязан сверить фактический git HEAD с опубликованной
  ревизией; checkout-time observation не доказывает финальный HEAD. `evidenceSections` ограничивает
  передаваемые части (`jira`, `repository`, `steps`, `memory`, `models`, `outcome`), не заменяя
  доступ к коду. `gitlab.repositorySnapshot` захватывает опубликованную ветку без golden списка
  файлов. Отсутствующий или неполный заказанный snapshot не передаётся судье как достаточный;
- выбирайте точные leaf-поля в `evidence.steps`: вложенный repair context может сам превысить
  лимит capture. Судейский `evidenceSteps` выбирает пары workflow/step со всеми попытками;
  условным шагам нужен `required: false`. Его `outputFields` сужает только `outcome`, а не
  output шагов. Отсутствующие обязательные данные и материал больше 48 KiB завершают проверку
  до вызова модели. Секция `memory` без `steps` автоматически включает remember/recall и
  доставку `memoryContext`. Автоматические записи агентов содержат identity шага и только
  переданный `memoryContext`; полный repair input и output остаются в отчёте и явно выбранных
  `steps`. Проекции входов/выходов memory tools сохраняются полностью. С обеими секциями эти
  шаги не дублируются внутри `memory`, поэтому
  при фильтрации `evidenceSteps` сохраните нужные шаги доставки;
- `memorySeed` до запуска workflow задаёт 1–5 candidates (до 32 KiB), проверяемых реальным
  `MemoryService`; их entity должны входить в `evidence.memoryEntities`. Eval-only endpoint
  `/eval/workflow-memory-fixture` требует isolated run/user/Team и не принимает seed после
  запуска workflow этого principal. Receipt `workflow_memory_fixture` отделяет исходную
  фикстуру от записей агента; наличие seeded entry не доказывает, что агент сохранил память;
- `prelude` выполняет тот же workflow один раз на той же изолированной Team с отдельными
  inputs, run ID, evidence и детерминированными checks. Основной запуск начинается только
  после успешного prelude и его проверок. Судья памяти получает предыдущие фактические
  записи и шаги в `previousWorkflowMemory`; вложенный prelude, другой workflow, scripted
  agents и LLM-судьи внутри prelude запрещены. Для хранения между запусками используйте
  prelude, для заданного исходного состояния — `memorySeed`;
- [memory-jira-plan-publication](../../packages/jira/workflows/jira-plan-task/evals/memory-jira-plan-publication.case.yaml)
  проверяет два запуска с пустым описанием Jira: `not_plannable` без публикации, но с
  сохранением Task/project/repository и последующим recall. Это детерминированная проверка
  workflow и графа, без вызовов моделей. Отсутствие отдельного поля AC недостаточно для
  такого сценария, если в описании уже есть явное требование;
- После выполнения и очистки каждой ячейки runner сохраняет `eval-cell-*.json` с её доказательствами и ID образов. Эти промежуточные файлы имеют `suiteComplete: false`; полный результат выбранной матрицы остаётся в итоговом `eval-report-*.json/html`.
- Ячейка удерживает последовательную очередь до завершения callback и очистки, даже если таймаут `node:test` уже разрешил следующий callback. Отмена останавливает только её контейнер, прекращает следующие trials и остаётся провалом; отменённая ячейка в очереди не получает fixture. Suite teardown и итоговый отчёт ждут освобождения очереди. Поздняя ошибка очистки или отмена дописывает `cell_cleanup`/`cell_cancelled` в соответствующий completed checkpoint; отмена до запуска trial остаётся в `lifecycleFailure` ячейки. `plannedTrialCount`/`unstartedTrialCount` сохраняют полный знаменатель, а неполная ячейка всегда failed без выдуманных результатов незапущенных trials.
- Перед checkpoint каждого trial harness сохраняет `transportDiagnostics` по наблюдаемому интервалу контейнера между стартовым cursor и завершением, включая HTTP 500 без `runId`. Интервал может включать background formation; сохранённый `runId` позволяет различать запуски, но сам interval не доказывает принадлежность trial. JSON/HTML содержат количество request/response/error, номера физических попыток и ограниченные summaries (`phase`, известные `code`/`syscall`, HTTP status), без сообщений, headers, URL и request bodies. Сохраняются последние 768 событий в хронологическом порядке и последние 32 подробных ошибки; error payload ограничен 524288 символами. Неполные данные отмечаются `truncated`, недоступный capture — `unavailable`. `ECONNRESET/read` без положительных stream evidence означает `transport_read` с неизвестной фазой ответа. Диагностика не меняет verdict, retries, deadlines модели или учёт tokens.
- `status: pending` в кейсе означает спецификацию поведения, которого ещё нет: кейс парсится и валидируется как обычный (то есть `test:eval:offline` его проверяет), но в выборку не попадает без `EVAL_INCLUDE_PENDING=1`. Исключение происходит на этапе выборки, а не пропуска: строгий запуск утверждает, что каждая выбранная ячейка прошла, и заодно что он ничего не скипнул. `EVAL_CASE`/`EVAL_SUITE` исключение не переопределяют — попытка выбрать pending-кейс без флага падает с внятным сообщением.
- параллельные полосы запускаются только после одной последовательной сборки сервера и обоих образов: каждой полосе нужны уникальные `EVAL_HOST_PORT` и `EVAL_RUNNER_MARKER_OVERRIDE`, а также `EVAL_ALLOW_PARALLEL=true`, `EVAL_REBUILD_IMAGE=false` и `EVAL_REBUILD_WORKER_IMAGE=false`; отчёты изолируются по run-marker. Runner атомарно блокирует нормализованный marker, а fixture один раз захватывает immutable ID app/worker-образов и запускает все контейнеры полосы по этим ID; повтор marker завершается fail-closed. Параллельно запускать несколько `npm run test:eval` нельзя, поскольку команда пересобирает общие `dist` и Docker-теги.

## Внешние benchmark-контуры

Долгие воспроизводимые benchmark-адаптеры живут отдельно в [`benchmarks/`](../../benchmarks/README.md)
и не входят в обычный CI. FeatureBench прогоняет clean-room задачи разработки через managed
Sprout в режимах `plan-develop` и `plan-develop-review-fix`, после чего вызывает официальный
детерминированный test grader. Подготовка, фильтры, resume, артефакты и ограничения описаны в
[`benchmarks/featurebench/README.md`](../../benchmarks/featurebench/README.md).

`sprout-memory` — бенчмарк долговременной памяти: собственный производный образ
`sprout:sprout-memory` поверх `sprout:eval`, накладка `/bench`-примитивов (seed, snapshot,
formation drain, faults, channel event) и YAML-фикстуры кейсов. Запускается только своими
скриптами из `benchmarks/sprout-memory` (`npm run run -- --tier smoke --profile fts --output <name>`,
`--dry-run` не требует ни Docker, ни credentials); в CI не входит. Подробности —
[`benchmarks/sprout-memory/README.md`](../../benchmarks/sprout-memory/README.md), секция `Running`.

Общий адаптерный код бенчмарков (управление контейнером-сервером, HTTP-клиент `/eval/*` и
`/bench/*`, снапшоты и diff памяти, fingerprint, отчёты) живёт в
[`benchmarks/shared`](../../benchmarks/shared/README.md). Это тоже benchmark-код: в production
`src/` и в обычный `npm run test` он не попадает, а `benchmarks/sprout-memory/overlay/**`
исключён из `tsconfig.test.json` и ESLint по той же причине, что и `test/eval/overlay/`.
