# Рабочие копии и хранилища workflow

Storage — зарегистрированное хранилище с владельцем и управляемым жизненным циклом. Workflow явно создаёт копию, выгружает ревизию, при необходимости устанавливает зависимости, передаёт файлы агенту и публикует результат. Запуск агента сам по себе не выполняет эти операции.

Подсистема принадлежит хосту: пакеты используют встроенные `storage_*` инструменты и не могут переопределить их ID. Практическое введение — в [главе об агентах и рабочих копиях](../guide/14-authoring-agents.md).

## Registry and ownership

В реестре у storage есть неизменный UUID, логическое имя, обязательное описание, тип `docker`, владелец, создатель, состояние и timestamps. Имя Docker volume остаётся внутренней деталью.

| Owner kind | Кто владеет хранилищем |
|---|---|
| `workflow` | Run, выполнивший `storage_create`, в том числе persisted child |
| `user` | Текущий авторизованный пользователь |
| `agent` | Agent principal из контекста; в диагностике он стабилен и ограничен пользователем |
| `team` | Текущая команда |

Создание выбирает только доступный в контексте owner kind. Назначить произвольный owner ID из аргументов нельзя.

Каждый storage Tool принимает точную ссылку `{id, name, owner}`, которую `storage_create` вернул в `steps.<id>.output.storage`:

```yaml
storage:
  id: 79ffed71-ea73-46b6-98ae-84ab46f2391b
  name: developer
  owner:
    kind: workflow
    id: 9e189d80-3a7c-4cd9-851d-a30b54009cef
```

UUID не позволяет направить уже допущенную mutation на другую копию, созданную под прежним именем. Имя и owner также проверяются для обнаружения устаревшей ссылки.

Статический runtime mount может использовать короткую ссылку: логическое `name` и необязательные `id`/`owner`. Неуказанный owner выводится из requester. Динамический mount на agent-шаге всегда содержит точную `{id, name, owner}`. Не подменяйте короткой формой точный input инструмента: копия, созданная persisted child, принадлежит этому child, а не корневому run.

## Explicit workflow lifecycle

| Инструмент | Effect | Approval floor |
|---|---|---|
| `storage_inspect_workspace` | read | — |
| `storage_read_workspace_diff` | read | — |
| `storage_create` | mutation | `none` |
| `storage_checkout` | mutation | `none` |
| `storage_install_npm_dependencies` | mutation | `none` |
| `storage_run_project_check` | mutation | `none` |
| `storage_update` | mutation | `none` |
| `storage_commit_and_push_repository` | mutation | `normal` |
| `storage_delete` | mutation | `critical` |

Все эти инструменты имеют `surfaces: [workflow]` и недоступны агенту как tools. `none` — нижняя граница подтверждения, а не обход политики. Если команда запрещает approval bypass, workflow без достаточного подтверждения не допускается. Поле шага `approval` может повысить floor. Подробнее — [аппрувы](22-approvals.md).

Каталог сохраняет effect, idempotency, approval floor, схемы и их SHA-256 identities. Launch связывает точные digests с executable snapshot; runtime отвергает другой descriptor.

Для read и mutation YAML использует одинаковые `tool` и `with`. Журнал mutation создаёт движок, выводя action identity из run и полного пути шага. Успешный `steps.<id>.output` содержит Tool output. Action ID, journal owner и evidence envelope автор не пишет.

По умолчанию неуспешная mutation завершает шаг ошибкой. `onFailure: return` нужен, когда workflow намеренно обрабатывает `not_applied` или `recovery_required`. Output в этих случаях `null`; `execution` содержит детали, а `report.status` безопасно различает `applied`, `not_applied`, `recovery_required` и `skipped`. Проверка только `output == null` не различает эти причины.

Порядок объявления шагов не задаёт порядок выполнения. Ссылки в `with`, `when` и `assert` создают зависимости данных. Если результат предыдущего шага не нужен, ожидание задаётся через `after`.

### Подготовка точной ревизии

Сначала SCM read-инструмент разрешает репозиторий и ревизию. Затем `prepare-scm-workspace` выполняет `storage_create`, `storage_checkout` и, по запросу, `storage_install_npm_dependencies` для полученной спецификации. Например, фрагмент подготовки изменяемой копии:

```yaml
steps:
  observe:
    tool: observe_development_target
    with:
      repository: ${inputs.repository}
      baseRef: ${inputs.baseRef}
      branchName: ${inputs.branchName}

  workspace:
    workflow: prepare-scm-workspace
    with:
      workspacePlan: ${steps.observe.output.workspacePlan}
      source: ${steps.observe.output.checkoutSpec}
      readOnly: false
      installDependencies: true
      meta: {kind: development}
```

Полный production-поток дополнительно проверяет соответствие одобренного плана наблюдаемой базе и передаёт результат в persisted child `implement-change`; см. [develop](../../packages/scm/workflows/develop/workflow.yaml). Фрагмент выше показывает границу подготовки и не заменяет эти проверки.

Для чтения используют `observe_repository_revision` с `repository` и `baseRef`. Он разрешает commit базовой ветки и возвращает `{observation, revisionKey, checkoutSpec}`. Придумывать development branch для read-only задачи не нужно.

`storage_checkout` не разрешает merge request, не угадывает провайдера и не выбирает credentials. Его source уже содержит точную provider repository identity, HTTP(S) URL без credentials, refs и SHA базы/головы, а также необязательный непрозрачный `connectionBindingRef`. Этот ref приходит от типизированного производителя, передаётся без изменений и должен совпасть с binding, выбранным при launch. Несовпадение обнаруживается до замены существующей копии.

SHA рядом с ref — ожидаемый текущий HEAD именованной ветки. У GitLab review он отличается по назначению от `diff_refs.base_sha`: merge-base нужен для diff, а live HEAD целевой ветки — для проверки checkout. Движение remote ref во время подготовки приводит к отказу; старый merge-base не должен ошибочно считаться текущим tip.

### Проверка и публикация изменений

Агент работает с файлами. Следующие Tool-шаги проверяют и публикуют результат:

| Инструмент | Что проверять в результате |
|---|---|
| `storage_inspect_workspace` | HEAD, dirty flag, до 500 status entries/paths, `git diff --check` и признаки обрезки |
| `storage_read_workspace_diff` | Diff относительно HEAD, включая untracked как additions; у binary нет patch |
| `storage_run_project_check` | Статус, exit code, длительность и ограниченный хвост вывода каждого объявленного check |
| `storage_commit_and_push_repository` | Подтверждённую публикацию и новую ревизию |

У diff есть лимиты `maxFiles`, `maxFilePatchBytes`, `maxTotalPatchBytes` и необязательный фильтр `paths`. `filesTruncated` сообщает об обрезке списка файлов, `patchTruncated` — отдельного patch, `patchBudgetExhausted` — общего бюджета. Обрезка не является ошибкой Tool. Если проверке нужен полный diff, workflow обязан трактовать соответствующий flag как blocker.

Project check запускает только объявленные в проекте scripts с точными именами `build`, `test`, `lint`, `typecheck`. В input нет shell-команды. Отсутствующий script даёт `not_configured`; это не выполненная успешная проверка и не ошибка запуска. Tool имеет effect mutation, поскольку сохраняет receipt в метаданных. Исходный volume монтируется read-only в `/source-workspace`; перед проверками его содержимое, включая незакоммиченные изменения и зависимости, копируется в `/workspace` одноразового контейнера. Build/test могут менять только эту копию: tracked логи, SQL-дампы и сгенерированные файлы не загрязняют diff автора или review checkout. Receipt содержит input digest и ревизию после проверки; reconciliation переиспользует его только при совпадении input, path и текущей workspace revision.

Production commit gate дополнительно проверяет завершённость работы агента, protected paths и соответствие путей одобренному плану. Provenance checkout, connection binding и HEAD ещё раз проверяет сам commit/push непосредственно перед staging.

Commit/push добавляет все изменения в index и создаёт commit, если index непустой. Затем выполняет push. Без нового commit push всё равно нужен, когда HEAD опережает tracked remote branch или tracking branch отсутствует. Агент не публикует изменения неявно.

### Метаданные и credentials

У checkout две головы: неизменный `headSha` фиксирует исходную идентичность для compare-and-swap и replay; `currentHeadSha` начинается с него и продвигается после каждой применённой публикации. Благодаря этому следующий commit сверяется с текущей головой, а не с первоначальным checkout.

Канонические метаданные содержат repository identity и URL без credentials, refs/SHA, admitted binding, install/project-check/publication receipts. Изменение требует действующего `readWrite` lifecycle pin и compare-and-swap по прежним метаданным. `readOnly` pin писать не может. Pin, полученный до удаления, ещё может сохранить receipt при состоянии `deleting`: удаление запрещает новые pins, но не обрывает уже начатый вызов.

`storage_update` меняет имя и/или описание storage.

Credentials разрешает только `repositoryAuth` из пакета, которому принадлежит точный binding. Storage не импортирует provider client и не интерпретирует его credential fields. Git auth ограничен точным HTTP(S) origin checkout и выдаётся только доверенной processor-операции с remote Git access: clone/fetch, `ls-remote`, push.

Processor передаёт auth через временный Docker env-файл с mode `0600`, удаляемый в `finally`. В контейнере credential helper также создаётся с mode `0600` и удаляется при завершении процесса. Эти секреты не включаются в Tool input/output, checkout metadata и action journal.

Доверенные Git-вызовы отключают repository-controlled hooks, credential helpers, signing, внешние протоколы и external diff. Перед staging commit/push проверяет provenance, точный binding и совпадение HEAD с `currentHeadSha`, либо исходным `headSha` до первой публикации.

## Dependency installation

Установка следует фиксированным правилам:

| Файлы проекта | Действие |
|---|---|
| Нет `package.json` | `command: skipped`, npm не запускается |
| Есть `package-lock.json` или `npm-shrinkwrap.json` | `npm ci --ignore-scripts --no-audit --no-fund` |
| Нет lockfile | `npm install --ignore-scripts --no-audit --no-fund --package-lock=false` |

Дополнительно задаётся `NPM_CONFIG_IGNORE_SCRIPTS=true`. Неуспешный `npm ci` не заменяется `npm install`; processor не переписывает `.npmrc` или lockfile проекта. Доверенную npm-конфигурацию деплоя можно материализовать вне проекта на время контейнера.

Receipt сохраняет SHA-256 `package.json` и выбранного lockfile. Перед признанием операции применённой reconciliation проверяет receipt через read-only inspection.

### Shared npm cache

`storages.npmCacheVolume` задаёт общий Docker named volume; по умолчанию это `sprout-npm-cache`. Только install processor получает его на запись в `/npm-cache` и `NPM_CONFIG_CACHE=/npm-cache`. В worker-образе каталог принадлежит `node:node`, поэтому новый volume доступен непривилегированному processor.

Кэш можно отключить для одного вызова через `useCache: false` либо для всего деплоя через `storages.npmCacheVolume: ""`. Тогда mount и переменная cache не передаются. Имя volume должно соответствовать `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` и иметь длину меньше 256 символов; невалидное значение останавливает startup.

Границы использования кэша:

- Во время mount не выполняются lifecycle scripts зависимостей (`--ignore-scripts`).
- `npm ci` сверяет данные с integrity из lockfile. Эта проверка не доказывает безопасность самой зависимости.
- Project checks, агенты, checkout, commit/push и read/inspect-операции не получают mount кэша.
- Content-addressed `cacache` поддерживает параллельных читателей и писателей; отдельная блокировка между install-вызовами не добавляется.

Если требуется сбросить кэш, дождитесь отсутствия processor-контейнеров и удалите настроенный volume. Для значения по умолчанию команда — `docker volume rm sprout-npm-cache`. Следующая установка создаст его заново; исходники storage этим действием не удаляются.

## Mounts, cwd, and MCPLS

Статический runtime объявляется в локальном агенте. Mount использует логическое имя, переданное при `storage_create`, и текущего либо явно выбранного владельца:

```yaml
agents:
  definitions:
    - name: change-author
      identity:
        description: Меняет файлы одной рабочей копии.
        task: Выполни запрошенное изменение. Не создавай commit и не делай push.
      runtime:
        mode: agent
        cwd: /workspace
        mcplsEnabled: true
        mounts:
          - name: scm-workspace
            target: /workspace
            access: readWrite
      tools: []
      requiredIntegrations: []
```

Mount сопоставляет storage с абсолютным путём контейнера. Он сам не задаёт cwd и не включает MCPLS: для этого нужны `runtime.cwd` и `runtime.mcplsEnabled`. Цели нормализуются и не могут перекрывать защищённые runtime paths. После mount worker проверяет существование cwd; отсутствующий каталог не создаётся автоматически.

Динамические mounts на шаге задают точные ссылки и заменяют статический список, а не дополняют его. `readOnly` никогда не повышается до записи. Явный `readWrite` допустим только при совпадении нормализованного имени storage и target с уже объявленным статическим `readWrite` mount; заданные в нём `id` и `owner` также обязаны совпасть. Проверка выполняется до вызова агента и не отменяет storage ACL. Остальные границы описаны в [DSL](10-workflow-dsl.md).

Так persisted child может передать автору именно подготовленную родителем копию, не меняя владельца и не расширяя право агента на запись:

```yaml
author:
  agent: change-author
  mounts: >-
    ${[inputs.checkout.storage.mergeShallow({"target": "/workspace", "access": "readWrite"})]}
  with:
    task: ${inputs.task}
```

Этот фрагмент требует статического writer mount `scm-workspace` в `/workspace`, как в объявлении выше, и checkout с таким же именем storage.

Читающему persisted child также нужна точная ссылка. `review` передаёт её в обязательном поле `storage` внутреннего `audit-request`; scout и все forked-аудиторы используют один exact `readOnly` mount. Ссылка остаётся runtime-входом workflow и не добавляется в business input аудиторов. Владельцем копии остаётся создавший её run.

Подготовка связанных репозиториев в `plan-task` выполняется как последовательный `nested` loop: созданные копии принадлежат планирующему run и доступны следующим scout/plan-attempt шагам. Подготовительный persisted child завершился бы раньше потребителей и запустил cleanup своих копий. Последовательность нужна также потому, что вложенный граф подготовки может приостанавливаться.

Действующий `readWrite` pin допускает одного писателя. Другие читатели могут сосуществовать, второй писатель получит отказ до освобождения pin. Workflow с записью задаёт `runtimePolicy.limits.parallelSteps: 1` и явные зависимости. Порядок не должен зависеть от того, кто первым захватит pin. Read-only сценариям вроде `plan-task` и `research-repository` такое ограничение не требуется, если у них нет общего изменяемого состояния.

## Deletion, recovery, and cleanup

Каждый processor и agent mount получает продлеваемый lifecycle pin. Удаление переводит storage в `deleting`, запрещает новые pins и удаляет Docker volume после освобождения или истечения существующих.

Mutation проверяет авторитетное состояние реестра, файлов или remote, выполняет dispatch и проверяет исход. Если нельзя доказать ни применение, ни отсутствие применения, результат — `recovery_required`. Checkout готовится во временном каталоге и заменяет прежний path только после проверки точных SHA. Публикация сверяется по local HEAD и точной remote branch.

До dispatch журнал атомарно сохраняет origin inspection в зашифрованном payload; публичный marker не содержит evidence. Дальнейшие polling и reconciliation получают то же inspection, live catalog identity и step-attempt identities. Recovery не должен незаметно сменить код пакета или происхождение действия после рестарта.

Workflow-owned storage по умолчанию ставится на удаление после `completed`, `failed` или `cancelled` своего владельца. `storage_create.postTerminalRetentionMs` явно задаёт срок хранения от persisted `workflow_runs.finishedAt`: целое число от `0` до `604800000` (семь дней), default `0`. Политика сохраняется вместе со storage; ненулевое значение допустимо только для workflow owner. Готовый `develop` задаёт семь дней для своей изменяемой копии, включая непубликованные изменения при business-результате `blocked`. Read-only копии и старые storage без политики сохраняют default `0`. Общая подсистема не анализирует business output и не различает языки проекта.

До deadline копия остаётся `active`: автор с сохранённым ACL или администратор может получить read-only pin и прочитать файлы. И terminal listener, и периодический reconciler проверяют одно условие до перехода в `deleting`; reconciler отбирает только готовые к очистке строки до `LIMIT`. Повторные события не продлевают срок. После deadline обычная очистка удаляет volume, дождавшись освобождения активных pins. Явный `storage_delete` может закончить retention раньше и по-прежнему требует critical approval и проверяет ACL/pins.

Точную ссылку `{id, name, owner}` берите из сохранённого результата `workspace` / `storage_create` в деталях шагов run. Для bounded readback передайте её в новый workflow с `storage_inspect_workspace` и `storage_read_workspace_diff` от имени того же пользователя. Diff может быть усечён по его контракту и не заменяет полный экспорт. Для полного ручного экспорта оператор сверяет Docker volume по label `sprout.storage.id=<storage UUID>` и монтирует его read-only в доверенный export-контейнер; сохраняет весь каталог, включая незакоммиченные и untracked файлы, до deadline. При долгом экспорте нужен действующий read-only lifecycle pin либо согласованное окно обслуживания, чтобы cleanup не совпал с чтением. Автоматический архив или push retention не создаёт.

Persisted child может владеть собственной копией и чистить её по своей политике. При `running`, ожидании и `recovery_required` копия сохраняется. Уже удалённые volume новая политика не восстанавливает.

Удалённые строки остаются tombstones. Общая history cleanup в этой подсистеме касается только tombstones:

```json
{
  "sprout/history.cleanup.enabled": true,
  "sprout/history.cleanup.ttlMs": 7776000000,
  "sprout/history.cleanup.intervalMs": 86400000
}
```

Defaults: включено, TTL 90 дней, интервал один день. Reconciliation прерванных create, истёкших pins и pending delete работает независимо от этого интервала.

## Backend configuration and diagnostics

Driver и его options задаёт деплой, а не workflow:

```json
{
  "sprout/storages.docker": {
    "driver": "local",
    "driverOptions": {}
  }
}
```

Лимиты ёмкости зависят от driver. Для квоты нужен поддерживающий её driver и его документированная настройка в `driverOptions`; переносимого параметра размера Docker volume здесь нет.

`storages.processorNetworkMode` принимает `host` (default), `bridge` и `none`. Это отдельная настройка от `llm.runtimePolicy.network`:

| Операции processor | Сеть |
|---|---|
| `checkout`, `install_npm_dependencies`, `commit_and_push`, `inspect_remote_head` | Из `storages.processorNetworkMode` |
| `run_project_check`, `inspect_npm_dependencies`, `inspect_workspace`, `inspect_workspace_revision`, `read_workspace_diff` | Всегда `--network none` |

Так запрет сети у агента не отключает remote Git у доверенного processor. Запуск project scripts при этом остаётся без сети.

Административные `create_storage`, `list_storages`, `update_storage`, `delete_storage`, `change_storage_owner` доступны через `diagnostics-master`. Listing — read-only с фильтрами по владельцу, типу, состоянию и времени; глобальный listing требует администратора. Создание/обновление требуют normal approval, удаление/смена владельца — critical. Эти инструменты управления реестром отличаются от workflow-поверхности `storage_*`.

Регрессию изоляции можно проверить на настоящем worker-образе: `SPROUT_PROJECT_CHECK_TEST_IMAGE=<worker-image> TS_NODE_PROJECT=tsconfig.test.json node -r ts-node/register/transpile-only --test test/features/workflows/storage-project-check-isolation.test.ts`. Тест создаёт собственный volume, запускает проверки, перезаписывающие исходники, tracked SQL и Git metadata, и проверяет неизменность оригинала. Без переменной Docker-тест пропускается.
