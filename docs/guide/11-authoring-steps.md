# 11. Шаги и поток данных

Workflow состоит из шагов, связанных данными и условиями. Карта `steps` даёт каждому шагу имя; ссылка на результат другого шага задаёт зависимость. Например, сначала нужно разобрать changelog, чтобы передать записи агенту.

Фрагменты в этой главе показывают отдельные конструкции. Для запуска их нужно включить в полный workflow с входной схемой, агентами и интеграциями. Пакет `example` собран целиком в [сквозном примере](17-tutorial.md).

```yaml
steps:
  parse:
    tool: parse_changelog
    with:
      changelog: ${inputs.changelog}

  summary:
    agent: digest-writer
    outputSchema:
      type: object
      additionalProperties: false
      required: [text]
      properties:
        text:
          type: string
          description: Короткое резюме переданных записей changelog.
    with:
      entries: ${steps.parse.output.entries}
```

Идентификатор шага — буква, дальше буквы, цифры, `_` и `-`, до 128 символов. **Пишите в `snake_case`**: тогда в выражениях работает короткая форма `steps.parse.output`, а не громоздкая `steps["parse-changelog"].output`.

**Порядок объявления шагов ничего не задаёт.** Он существует только для читаемости.

## Что есть у любого шага

| Поле | Что делает |
|---|---|
| `when` | Одно выражение. Если оно ложно, шаг пропускается |
| `after` | Список идентификаторов шагов: только порядок, без передачи данных |
| `assert` | До 64 проверок; выполняются после того, как `when` допустил шаг, и до начала работы |

```yaml
audit:
  workflow: audit
  after: [install]
  assert:
    - message: Зависимости должны быть установлены до аудита.
      items:
        - ${steps.install.output.status == "installed"}
  with:
    scope: ${inputs.scope}
```

Объект шага **строгий**: незнакомое поле — ошибка.

## `tool` — вызов инструмента

```yaml
publish:
  tool: upsert_jira_description_block
  when: ${steps.plannable.output.plannable && steps.guard.output.unchanged}
  approval: inherited
  onFailure: return
  with:
    issueKey: ${inputs.issueKey}
    plan: ${locals.settled_plan}
    repository: ${locals.primary_repository}
    baseRef: ${locals.primary_base_ref}
```

Читающие и изменяющие инструменты пишутся **одинаково**. Разницу выводит компилятор из описания инструмента.

- `integrations` обычно не пишут: провайдеры инструмента привязываются к единственному подходящему псевдониму корня автоматически. Явная карта нужна, только если псевдонимов с этим провайдером несколько — см. [10 — Введение](10-authoring-intro.md#псевдонимы-интеграций).
- `outputSchema` у `tool`-шага писать **нельзя** — это ошибка. Схема результата приходит из описания инструмента.
- Читающий инструмент не принимает `approval`. С `onFailure: return` он может вернуть обработанную ошибку в `outcome.failure`; подробнее ниже.
- Изменяющий принимает `approval`, но только чтобы **поднять** требуемый уровень. Обычно его просто опускают.
- `approval: inherited` переносит подтверждение изменяющего шага на **запуск workflow**: карточки на сам шаг не будет, а уровень подтверждения запуска станет не ниже пола этого шага. Ставьте его только в workflow, который запускается **как корень запуска**: в дочернем workflow, вызываемом обычным `workflow:`-шагом, унаследованный уровень не резолвится и запуск падает — см. [22 — Аппрувы](../guide-development/22-approvals.md#манифест-принадлежит-корню-запуска).

## `agent` — вызов модели

```yaml
discussion_draft:
  agent: discussion-assessor
  llm:
    profile: smart
    reasoningEffort: high
  session:
    policy: required
    strategy: fork
    forkOf: warmup
    bindTo: ${inputs.scope}
  outputSchema: sprout://contracts/discussion-assessment-draft
  with:
    review: ${steps.audit.output}
```

`outputSchema` обязателен — либо здесь, либо в настройках агента по умолчанию. Подробности про профили, сессии, форки, комнаты и рабочие копии — в [14 — Агенты и рабочие копии](14-authoring-agents.md).

## `workflow` — дочерний запуск

По имени:

```yaml
audit:
  workflow: audit
  execution: persistedChild
  when: ${inputs.mode == "review"}
  with:
    scope: ${inputs.scope}
    plan: ${steps.plan.output}
```

`execution` — `nested` (по умолчанию, живёт внутри родительского запуска) или `persistedChild` (отдельно сохраняемый запуск, к которому можно вернуться при восстановлении).

Дочерний workflow можно объявить телом прямо в шаге. Это удобно для локальной группы действий, у которой один вызывающий. Пример ниже принимает список заголовков и возвращает одну строку; для этой группы отдельный файл не требуется.

Встроенное тело **не может** объявлять `dslVersion`, `name`, `entrypoint`, `agents`, `integrations` и `assistantGuide` — оно наследует агентов и интеграции владельца.

Его `inputSchema` и `outputSchema` — либо зарегистрированный контракт, либо встроенная JSON Schema прямо здесь. У встроенного тела ровно один вызывающий, в том же файле, поэтому обычное правило «выход дочернего workflow, который читает родитель, обязан быть зарегистрированным контрактом» на него не распространяется: родитель по-прежнему читает `steps.<id>.output.*` с полной типизацией.

```yaml
summarise:
  workflow:
    inputSchema:
      type: object
      additionalProperties: false
      required: [titles]
      properties:
        titles:
          type: array
          description: Заголовки, собранные веером.
          items: {type: string, description: Один заголовок.}
    outputSchema:
      type: object
      additionalProperties: false
      required: [headline]
      properties:
        headline:
          type: string
          description: Однострочная сводка.
    steps:
      join:
        value:
          headline: ${inputs.titles.join(", ")}
    returns: ${steps.join.output}
  with:
    titles: ${steps.research.output.completed.map(entry => entry.output.title)}
```

Как только у тела появляется второй вызывающий — заводите контракт с идентификатором: это и есть сигнал, что граница перестала быть локальной.

## `branch` — маршрутизация по литералу

```yaml
provider:
  branch:
    value: ${inputs.change.provider}
    allowedValues: [gitlab, github, bitbucket]
    cases:
      - value: gitlab
        target: {step: observe}
      - value: github
        target: {step: unsupported}
      - value: bitbucket
        target: {step: unsupported}
```

Значения ветвей — литералы, уникальные. Нужен либо `default`, либо `allowedValues`, полностью покрытый ветвями: компилятор требует доказательства, что обработаны все варианты.

Цель — шаг или дочерний workflow. Невыбранный шаг-цель завершается с `output: null`.

## `forEach` — ограниченный веер

```yaml
research:
  forEach:
    items: ${inputs.repositories}
    key: ${item.alias}
    maxItems: 20
    maxConcurrency: 1
    execution: persistedChild
    workflow: research-repository
    ordering: input
    onFailure: retainCompleted
    with:
      alias: ${item.alias}
      repository: ${item.repository}
      baseRef: ${item.baseRef}
      purpose: ${inputs.purpose}
      questions: ${inputs.questions}
```

Здесь элемент `inputs.repositories` содержит `alias`, `repository` и `baseRef`; общие `purpose` и `questions` объявлены во входе родителя. В корне требуется интеграция `source: gitlab` и зависимость пакета на SCM.

- `maxItems` (1–1000) и `execution` **обязательны**, у `execution` нет значения по умолчанию.
- `maxConcurrency` — 1–50, по умолчанию `1`.
- `ordering` — `input` или `completion`; `onFailure` — `fail` или `retainCompleted`.
- Внутри доступны `item` и `index`.
- Ключи должны быть уникальны после приведения к строке.

Результат: `{completed: [{key, output}], missingKeys: [...]}`.

> Параллельный `forEach` над дочерним workflow, который умеет приостанавливаться (задаёт вопрос, делает изменение, ждёт подтверждения), **не компилируется**. Ставьте `maxConcurrency: 1`.

### Веер над одним инструментом или агентом

Если дочерний workflow был бы обёрткой вокруг ровно одного вызова, вместо `workflow` пишите `tool` или `agent`:

```yaml
research:
  forEach:
    items: ${inputs.repositories}
    key: ${item.alias}
    maxItems: 20
    tool: get_repository_info
    with:
      repository: ${item.repository}
```

В этом варианте элементы списка также содержат `alias` и строковый путь `repository`. Поле `position` передавать нельзя: его нет во входе `get_repository_info`.

- `with` проверяется против входного контракта самого инструмента — ровно так же, как у обычного шага `tool`.
- Выход элемента — выход инструмента; конверт `{completed, missingKeys}` не меняется.
- `execution` здесь по умолчанию `nested`; `maxItems`, `maxConcurrency`, `ordering` и `onFailure` работают как обычно.
- У агента добавьте `inputSchema` (контракт или встроенная схема — она описывает вход одной итерации) и `outputSchema`; можно указать `llm` и `session`. У инструмента эти поля запрещены: его контракты берутся из дескриптора.
- Блок `defaults.agent` самого workflow сюда не доходит — он подмешивается только в шаги верхнего уровня. `defaults` локального агента доходят.

## `repeat` — ограниченный цикл

```yaml
autofix_loop:
  repeat:
    initial: ${steps.loop_initial.output}
    until: ${accumulator.stop}
    maxIterations: 3
    execution: persistedChild
    workflow: repair-round
    with:
      accumulator: ${accumulator}
      iteration: ${iteration}
```

`until` проверяется перед первой итерацией и после каждой завершившейся. `maxIterations` — от 1 до 10, `execution` всегда `persistedChild`.

Результат: `{accumulator, iterations, maxIterationsReached}`.

`repeat` принимает те же `tool` и `agent` вместо `workflow`. Помните: аккумулятор — это выход вызываемого. `initial` проверяется против него, `until` типизируется по нему, поэтому инструмент здесь уместен только когда его выходной контракт и есть нужное состояние цикла.

## `questionSet` — вопрос человеку

```yaml
clarification:
  questionSet:
    idempotencyKey: ${inputs.task.id}
    policy: first
    timeoutMs: 3600000
    questions:
      - id: scope
        prompt: Какой репозиторий нужно менять?
```

`policy` — `first` (достаточно одного ответа), `all` (нужны все) или `quorum`. Для `all` и `quorum` требуется список отвечающих.

## `value` — литерал, проекция или таблица

```yaml
request:
  value:
    issueKey: ${inputs.issueKey}
    document: ${steps.plan.output.document}
  outputSchema: sprout://contracts/plan-publication-request
```

Или таблица выбора:

```yaml
publication_report:
  select:
    - when: ${steps.publication.report.status == "skipped"}
      value: {status: skipped, reasonCode: publication_not_started}
    - when: ${steps.publication.report.status == "applied"}
      value: {status: applied, reasonCode: publication_completed}
    - when: ${steps.publication.report.status == "recovery_required"}
      value: {status: recovery_required, reasonCode: publication_outcome_unknown}
    - value: {status: not_applied, reasonCode: publication_failed}
```

Таблица `select` может стоять и внутри полей `value` на любой глубине:

```yaml
approval_plan:
  value:
    approve: ${steps.checks.output.green}
    reasonCode:
      select:
        - when: ${!steps.checks.output.green}
          value: checks_not_successful
        - value: approval_ready
  outputSchema: sprout://contracts/scm-approval-plan
```

Если результат `value`-шага читают дальше, задайте `outputSchema` — иначе путь к его полям не будет типизирован.

Чисто служебную проекцию можно скрыть из обычного плана и отчёта:

```yaml
publication_report:
  report: internal
  value: ${steps.publication.outcome}
  outputSchema: sprout://contracts/publication-report
```

Успешный `report: internal` показывается только в подробностях; упавший остаётся
видимым. Так можно помечать только шаги без эффектов: `value`, `select`, проверки
и read-only Tools. Агентов, дочерние workflow и mutation Tools скрывать нельзя.

## Передача данных: `with`

Один и тот же `with` используется для инструментов, агентов, дочерних workflow, ветвей и циклов. Принимает объект, одно выражение или таблицу выбора.

**Объект**, листья которого вычисляются рекурсивно:

```yaml
with:
  task: ${inputs.task}
  context:
    issue: ${steps.issue.output}
    requestedBy: ${context.userId}
```

**Одно выражение**, которое обязано дать объект:

```yaml
with: ${steps.plan.output.request}
```

**Таблица `select`** — целиком или на любой глубине внутри объекта:

```yaml
with:
  repository: ${inputs.repository}
  branch:
    select:
      - when: ${inputs.mode == "diff"}
        value: ${inputs.targetBranch}
      - value: ${steps.observe.output.observation.sourceBranch}
```

Каждый вариант проверяется на этапе сборки против входного контракта потребителя, поэтому неподходящая строка — ошибка сборки, а не падение в рантайме.

Опущенный `with` означает пустой объект.

Строка, состоящая **ровно из одного** `${...}`, сохраняет тип значения. Смешанная строка — `"Найдено ${x.size()} штук"` — превращает вставки в текст и годится только для скаляров: объект или список в строку не подставить.

## Порядок и зависимости

Здесь легче всего ошибиться, поэтому разберём подробно.

```mermaid
flowchart TD
    A["observe"] -->|данные| B["plan"]
    B -->|данные| C["publish"]
    I["install"] -.->|after| D["audit"]
    P["provider"] -. branch .-> E["gitlab_leaf"]
    P -. branch .-> F["unsupported"]
    S["optional_step<br/>when: false<br/>output: null"] -->|данные, но null| C

    style S fill:#e0e0e0,stroke:#999,color:#333
```

Три вида связей:

- **Данные.** Любая ссылка `steps.<id>` в `with`, `when`, `assert` или `returns` **сама создаёт зависимость**. Специально её объявлять не нужно.
- **`after`.** Только порядок. Он ничего не отсекает: даже если шаг-источник был пропущен, он всё равно отпустит зависимый шаг дальше.
- **`branch`.** Выбирает цель по значению выражения. Независимое условие `when` также может пропустить шаг.

Граф обязан быть ациклическим. Объявление подряд ничего не упорядочивает.

Независимые готовые шаги могут выполняться параллельно, в пределах лимита `runtimePolicy.limits.parallelSteps`. Если в пачку попадает работа, способная приостановиться, она сериализуется. Лимит принадлежит объявляющему графу и **не** наследуется дочерним воркфлоу: воркфлоу, сериализующий свои шаги вокруг общего рабочего каталога, ничего не говорит о ребёнке со своим. Общие бюджеты — токены, время, вызовы тулов — наследуются как раньше.

## Пропущенный шаг никуда не девается

Если `when` ложно, шаг остаётся в графе и получает `output: null`. Зависимые шаги должны учитывать этот вариант: зависимость гарантирует завершение предшественника, но не непустой результат.

Перед чтением поля обязательно проверяйте:

```yaml
# идентификатор в форме имени
when: ${has(steps.approval.output) && steps.approval.output != null}
```

```yaml
# идентификатор с дефисом — только скобки
when: ${"output" in steps["publication-plan"] && steps["publication-plan"].output != null}
```

## Ошибки чтения и дочерних workflow

Если ошибка чтения или дочернего workflow предусмотрена процессом, задайте этому шагу `onFailure: return`. Например, недоступность необязательного источника можно включить в итоговый отчёт и продолжить работу с остальными данными.

Обрабатываются только категории `execution`, `provider`, `availability`. При таком отказе `output` и `execution` равны `null`, а `steps.<id>.outcome.failure` содержит `{code, message}`. У успешного или пропущенного шага failure равен `null`. Отдельного поля `steps.<id>.failure` нет.

Agent-шаг эту настройку не поддерживает. Для mutation действует отдельный протокол ниже: неизвестный внешний исход нельзя свести к обычной ошибке чтения.

## Ошибки изменяющих инструментов

По умолчанию (`onFailure: fail`) неудача изменяющего инструмента останавливает выполнение. Сохраняйте это поведение, если у workflow нет явного сценария обработки отказа.

`onFailure: return` нужен, только когда workflow **действительно умеет** обработать неудачу. Тогда у шага появляются дополнительные поля:

```
steps.publication.output       результат инструмента или null
steps.publication.execution    { state, actionRef, failure, recovery }
steps.publication.outcome      { output, execution, failure: null }
```

У mutation поле `outcome.failure` равно `null`: причину `not_applied` читайте в `execution.failure`, а неизвестный исход — в `execution.recovery`.

А готовый плоский отчёт движок отдаёт сам — у **любого** изменяющего инструмента,
независимо от `onFailure`:

```
steps.publication.report       { status, errorCode, errorMessage, actionRefs }
```

Это контракт `sprout://contracts/mutation-report`: закрытый объект, все четыре
поля всегда есть, guard не нужен. `status` — это `applied`, `not_applied`,
`recovery_required` или `skipped` (шаг не выполнялся: `when` не пустил или ветка
не выбрала). `errorCode` и `errorMessage` заполнены только при `not_applied`,
`actionRefs` пуст у пропущенного шага.

Свой отчёт удобно собирать поверх этого, дописывая только доменные коды:

```yaml
publication-report:
  select:
    - when: ${steps.publication.report.status == "skipped"}
      value: '${steps.publication.report.mergeShallow({"reasonCode": "publication_skipped"})}'
    - value: '${steps.publication.report.mergeShallow({"reasonCode": steps.publication.report.errorCode ?? "publication_not_applied"})}'
  outputSchema: sprout://contracts/review-mutation-report
```

`steps.<id>.report.status == "skipped"` — единственный безопасный способ спросить,
выполнялся ли условный изменяющий шаг: у пропущенного шага `execution` нет вовсе.
У шагов без изменений (`value`, агент, read-only инструмент) поля `report` нет —
обращение к нему не пройдёт компиляцию. Не путайте его с полем шага
`report: internal`, которое управляет видимостью шага в плане.

`state` принимает три значения:

| `state` | Что произошло | `output` |
|---|---|---|
| `applied` | Применено | результат инструмента |
| `not_applied` | Точно не применено | `null` |
| `recovery_required` | Неизвестно, применилось ли | `null` |

**Ветвитесь по `state`**, а не по наличию записи в журнале: запись создаётся до вызова и сама по себе ничего не доказывает.

`not_applied` и `recovery_required` видны и в [живой карточке запуска](03-workflows.md#живая-карточка-запуска): такой шаг не показывается «готовым». В основном плане исход показывается только иконкой; текст «не применено» или «требует восстановления» доступен в деталях. Так что `onFailure: return` не скрывает неудачу от пользователя — он передаёт её workflow.

## Дальше

- [12 — Контракты](12-authoring-contracts.md) — чем описывать вход и выход.
- [13 — Выражения](13-authoring-expressions.md) — что можно писать в `${...}`.
