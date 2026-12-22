# Справочник Workflow DSL v3

Workflow — типизированный граф вызовов инструментов, агентов и дочерних workflow. Компилятор разрешает контракты и возможности до активации каталога; движок затем выполняет готовый граф и сохраняет его состояние.

Эта глава описывает поля и правила языка. Для первого знакомства начните с [руководства автора](../guide/10-authoring-intro.md) и [полного учебного пакета](../guide/17-tutorial.md). За подробностями отдельных механизмов обращайтесь к [JavaScript-выражения](11-workflow-expressions.md), [динамическим определениям](13-workflow-dynamic.md), [storages](14-workflow-storages.md) и [пакетам](24-packages.md).

Примеры ниже показывают отдельные границы и предполагают соответствующие input/output-контракты и соседние шаги. Production-примеры: [review](../../packages/scm/workflows/review/workflow.yaml), [patch](../../packages/scm/workflows/patch/workflow.yaml), [audit](../../packages/scm/workflows/audit/workflow.yaml).

## 1. Where a workflow lives

YAML лежит в каталоге, объявленном через `@SproutPackage.metadata.workflows.directory` и `provideSproutWorkflowDirectory(...)`, обычно `workflows`. Discovery рекурсивно ищет `workflow.yaml`:

```text
packages/scm/
  src/
    contracts/**        # Zod contracts and a thin index barrel
    domain/**           # provider-neutral reusable logic
    integrations/**     # clients, connectors, and provider-specific Tools
  workflows/
    review/
      workflow.yaml           # name: review (entrypoint and common orchestration)
      agents/
        discussion-assessor.yaml
    patch/
      workflow.yaml           # name: patch  (entrypoint)
      agents/
        patch-author.yaml
    audit/
      workflow.yaml           # name: audit         (internal)
      agents/
        review-scout.yaml
        correctness-auditor.yaml
        ...
```

Вложенность каталогов служит организации файлов. Идентичность в каталоге задаёт уникальное поле `name`; дочерний workflow вызывают по нему, а не по пути. Пути `agents/` и `evals/` считаются от объявляющего `workflow.yaml`.

Динамические определения используют ту же DSL v3. Сохранённая v1 видна в списке с `dsl_version_unsupported`, но требует пересоздания перед запуском. Ошибка отдельного v2-определения даёт ему `compilation_failed`, не ломая весь список.

## Integration aliases

Workflow объявляет требуемые подключения как map alias → provider. Конкретные подключения выбираются вне source:

```yaml
integrations:
  source: gitlab
  tracker: jira
steps:
  change:
    tool: get_pull_request
    with:
      repository: ${inputs.repository}
      pullRequestNumber: ${inputs.pullRequestNumber}
  issue:
    tool: observe_jira_issue
    with:
      issueKey: ${inputs.issueKey}
```

Если у шага нет `integrations`, компилятор связывает каждый нужный provider с единственным root alias этого провайдера. Ноль или несколько кандидатов — ошибка с указанием шага, provider и aliases. При неоднозначности mapping задаётся явно:

```yaml
integrations:
  source: gitlab
  mirror: gitlab
steps:
  change:
    tool: get_pull_request
    integrations:
      gitlab: source
```

Mapping Tool/agent должен точно покрывать требуемых провайдеров: без пропусков, лишних записей и несовпадения provider. Дочерний workflow отображает свои aliases в aliases родителя; при однозначности работает такое же автосвязывание. Правило распространяется на `branch`, `forEach`, `repeat` и inline workflow.

`integrations: {}` запрещён: когда подключений не требуется, поле опускают. В compiled graph mapping всегда явный, поэтому удаление избыточного authored mapping не меняет graph digest. Каждый root alias обязателен при launch, даже если использующий его условный шаг не выполнится.

## 2. A shape worth copying

`review` объединяет подготовку копии, аудит, разбор обсуждений, план подтверждения и итоговый результат. Provider reads и публикация остаются обычными Tool-шагами. Дочерний `audit` выделен потому, что содержит самостоятельную переиспользуемую работу нескольких моделей.

Маршрут SCM review вычисляет `review-route` (`code`) из принятого `plan.routing` и ответа `get_pull_request_diff`; LLM не выбирает между `automated`, `focused`, `full`. Автоматический маршрут допускает только low/low/local, полный diff ≤3 файлов/80 строк, без риск-флагов, удаления/переименования, защищённых/внеплановых путей и обязательных семантических test-case proofs. Среднее ограниченное изменение получает один `focused-reviewer` для correctness/tests. High/unknown, cross-component/system, >15 файлов/500 строк, опасные пути, дополнительные обязательные домены и явный full сохраняют полный аудит. Фактический diff может только повысить требования.

`get_pull_request_diff` возвращает `headSha`, `baseSha`, `complete`, `files`. Полнота требует числового `changes_count`, точного совпадения количества файлов, неизменных base/head до и после чтения, явных `collapsed: false`/`too_large: false`, согласованных флагов добавления/удаления/переименования и полных счётчиков строк unified hunks. Отсутствующие признаки, включая старую версию GitLab без этих полей, означают `complete: false`, а не пустое безопасное изменение. См. [GitLab Merge requests API](https://docs.gitlab.com/api/merge_requests/#list-merge-request-diffs).

`project-checks` запускает build/lint/typecheck/test; `checked-workspace` подтверждает неизменный чистый SHA после них. `reviewResult` собирает строго типизированный результат: automated имеет `audit.status: policy_skipped`, пустые domainReports/evidences и явный `verification.independentReview: policy_skipped`. Успех требует хотя бы одной выполненной проверки; not_configured не считается выполненной. Остальные маршруты сохраняют независимый аудит. Ошибки проверок, неполная проверка рабочей копии и финальное изменение head блокируют принятие. В `verification` записываются маршрут, причины, SHA и исходный отчёт проверок; старый успех не переносится на новый SHA. `review-change-round` сохраняет ограниченный ремонт конкретных замечаний, ожидаемый SHA для patch, повторное определение маршрута и лимит трёх раундов.


```yaml
observe:
  tool: get_pull_request
  with:
    repository: ${inputs.change.repository}
    pullRequestNumber: ${inputs.change.changeNumber}

publication:
  tool: post_pull_request_review_comments
  when: ${inputs.apply && inputs.publication.publish}
  with: ${inputs.publication.request}
```

Effect, input/output, idempotency, floor, integrations и surfaces принадлежат Tool descriptor. Поэтому синтаксис чтения и изменения одинаков, а журнал mutation ведёт движок.

В `audit` scout готовит общую ориентацию и наблюдения по доменам. Аудиторы fork-ают его сессию; явный input каждого содержит общие факты и относящиеся к нему observations. Типизированные JavaScript-проекции собирают черновики в решение. Публикация и approval выполняются отдельными mutation-шагами.

При `plan.domains: auto` (также default для отсутствующего plan/domains) scout рекомендует домены и глубину, а workflow всегда добавляет базовый `correctness`. Ручной непустой список используется напрямую; при наличии required test case IDs добавляется `tests`. Аудиторы получают уже конкретный непустой список.

Публикация review comments обязательна и использует `onFailure: fail`: известный отказ завершает run как `failed`, неизвестный внешний исход — как `recovery_required`. Дополнительные действия с обсуждениями и approval могут обрабатывать failure через report.

## 3. Root fields

```yaml
dslVersion: 3
name: review
description: ...
goal: ...
assistantGuide: {...}
agents: {include: [...], definitions: [...]}
inputSchema: sprout://contracts/review-input
inputValidator: some.validatorId
preflight: {assert: [...]}
outputSchema: sprout://contracts/review-output
runtimePolicy: {...}
partialOutcome: {...}
locals: {...}
defaults: {...}
steps: {}
returns: ...
```

Это обзор полей, а не полное определение для копирования. `steps` — map по ID; порядок записей влияет на представление, но не задаёт зависимости. Для новых шагов удобно lowercase `snake_case`, чтобы обращаться через `steps.step_id`. Существующие ID с дефисами требуют bracket access.

| Поле | Правило |
|---|---|
| `dslVersion` | Только `3` |
| `name` | `^[a-z][a-z0-9]*(?:[._/-][a-z0-9]+)*$`, до 256 символов, уникально в каталоге |
| `entrypoint` | По умолчанию `true`; `false` скрывает внутренний workflow из прямого списка/запуска |
| `description`, `goal` | Необязательные, trimmed, 1–2 000 символов без control characters |
| `assistantGuide` | Необязательные `summary`, `useWhen`, `doNotUseWhen`, `sideEffects`, `launchConditions`; списки по 1–20 записей. Заполняйте для публичного запуска |
| `agents` | Локальные `include` и `definitions`, по умолчанию пустые |
| `integrations` | Alias → provider для всех требуемых подключений |
| `inputSchema`, `outputSchema` | Обязательный contract ID или inline JSON Schema |
| `inputValidator` | Literal ID semantic validator пакета; после нормализации схемой, до persistence/child execution |
| `preflight.assert` | 1–64 assertions после нормализации input, до сохранения run |
| `runtimePolicy` | Только сужение эффективной политики хоста |
| `partialOutcome` | Обязателен при effective exhaustion `partial_if_supported` |
| `locals`, `defaults` | Макросы и defaults для authoring, подробнее ниже |
| `steps` | Не менее одного шага, ID уникальны внутри workflow |
| `returns` | Обязательный результат, проверяемый по `outputSchema` |

Materialization разворачивает `locals`, сливает `defaults` с шагами и удаляет оба корня до парсинга. Проверки видят уже итоговый шаг; в compiled graph этих authoring-блоков нет.

### 3.1 `locals` — named expressions

`locals` позволяет один раз назвать повторяющуюся группу полей или выражение:

```yaml
locals:
  change_ref:
    repository: ${inputs.change.repository}
    pullRequestNumber: ${inputs.change.changeNumber}
  observed_head_sha: ${steps.observe.output.observation.headSha}

steps:
  observe:
    tool: get_pull_request
    with: ${locals.change_ref}

  publish:
    tool: post_pull_request_review_comments
    with:
      repository: ${locals.change_ref.repository}
      pullRequestNumber: ${locals.change_ref.pullRequestNumber}
      expectedHeadSha: ${locals.observed_head_sha}
      comments: ${steps["publication-plan"].output.comments}
```

Local — макрос: его тело подставляется в каждое место использования. Ссылка на `steps.observe.output` добавляет data edge только потребителям local. Типы проверяются как у обычного выражения; ограничения контекста сохраняются. Например, local со ссылкой на `steps` нельзя использовать в `questionSet.responders`, где разрешён только `inputs`.

| Форма | Подстановка |
|---|---|
| `${locals.name}` | Всё тело: дерево значений или одно выражение |
| `${locals.name.a.b}`, `${locals.name["a-b"]}` | Поддерево либо доступ к результату single-expression local |

Например, если `request` равен `${steps.assessment.output.request}`, `${locals.request.repository}` разворачивается в `${(steps.assessment.output.request).repository}`.

`${size(locals.items)}` и `"repo ${locals.name}"` не поддержаны: macro нельзя произвольно включать внутрь более крупного JavaScript/строкового выражения. Перенесите окружающее вычисление в само local.

Ограничения:

- До 64 уникальных имён `^[a-z][a-z0-9_]*$`. Зарезервированные корни `inputs`, `steps`, `context`, `run`, `session`, `item`, `index`, `accumulator`, `iteration`, `locals` нельзя использовать как имена.
- Разрешены чтения `inputs`, `context`, `run`, `steps.*` и других locals. Цикл ссылок даёт ошибку с указанием цикла.
- Использование возможно в step bodies, `preflight.assert` и `returns`. Неизвестное имя или путь внутрь буквальной строки — ошибка.
- Inline workflow не наследует locals владельца. У него своя input/output-граница и собственные `steps`/`locals`.

Пример использования — [review](../../packages/scm/workflows/review/workflow.yaml): пары repository/pullRequestNumber и параметры checkout не приходится повторять в каждом потребителе.

### 3.2 `defaults` — behavioural step defaults

```yaml
defaults:
  agent:
    llm: {profile: smart, reasoningEffort: medium}
  value:
    report: internal
```

Defaults применяются только к шагам указанного kind, которые сами не задали поле:

| Kind | Разрешённые defaults |
|---|---|
| `agent` | `report`, `llm`, `session` |
| `tool`, `workflow`, `branch`, `forEach`, `repeat`, `questionSet`, `value` | Только `report` |

Identity, `with`, `when`, `after`, `assert`, `approval`, `onFailure` не имеют defaults. Неизвестный или пустой ключ — ошибка. Корневой `defaults.agent` **не принимает `outputSchema`**.

Сначала выполняется merge, затем проверка. Поэтому `defaults.agent.report: internal` отвергается так же, как `report: internal` непосредственно на agent-шаге: defaults не могут скрыть runtime effects.

Приоритет: явное поле шага → `defaults` локального агента (`session`, `outputSchema`) → `defaults.<kind>` workflow. Defaults могут ссылаться на locals: подстановка идёт после merge. Пример общей LLM-настройки — [debate](../../packages/core/workflows/debate/workflow.yaml).

### Передача памяти в agent-шаг

Опциональное поле `memoryDelivery` — JavaScript-выражение, возвращающее массив
`{text: string, references: {entity: string, id: string}[]}`. Оно участвует в
проверке типов, вычислении зависимостей, `workflow:explain` и `workflow:eval`.
Runtime проверяет результат Zod-схемой: до 64 артефактов, до 256 000 символов
текста и 800 ссылок в каждом. Поле поддерживается и у agent-callee внутри loops.

```yaml
author:
  agent: patch-author
  memoryDelivery: >-
    ${[{text: steps.recall.output.contextJson, references: steps.recall.output.contextReferences}]}
  with:
    memoryContext: ${steps.recall.output.contextJson}
```

Метаданные не добавляют текст в prompt: тот же `text` должен присутствовать
целиком как строковое значение в `with`. Adapter проверяет равенство значения,
а AgentService проверяет наличие его JSON-представления после обёрток prompt.
Если workflow фильтрует или обрезает контекст, он передаёт соответствующие
оставшемуся тексту ссылки. Доставка записывается на фактической границе provider
call или успешного CLI spawn; подготовка и отсутствующий в prompt текст не
создают событий использования. Подробности — [18-memory](18-memory.md).

## 4. Contracts

Contract ID должен быть абсолютным literal без сегмента версии, например `sprout://contracts/review-input`. Версионирование идёт через schema digest.

Переиспользуемая схема объявляется в `src/contracts/**`. `defineContract` возвращает тот же Zod-объект:

```ts
export const ReviewInputSchema = defineContract(
    'sprout://contracts/review-input',
    z.object({/* ... */}).strict(),
);
```

Модуль собирает объявления, экспортированные contracts barrel:

```ts
import * as contracts from './contracts';

provideSproutContracts(getSchemas(contracts))
```

В `@Tool` передаётся этот же объект как `input`/`output`; повторять ID отдельно не нужно.

Именованный Zod-контракт нужен, когда значение использует TypeScript, другая схема или родитель, читающий output **именованного** child workflow. Его inline output недоступен другому compile unit. При этом input именованного child может быть inline: `with` проверяется на стороне child.

У inline workflow один caller в том же compile unit, поэтому обе границы могут быть inline с полной типизацией чтения родителем. Для локального envelope допустима такая схема:

```yaml
inputSchema:
  type: object
  additionalProperties: false
  required: [task, plan]
  properties:
    task:
      $ref: sprout://contracts/task
    plan:
      $ref: sprout://contracts/technical-plan
```

Inline разрешён для workflow input/output (включая inline body), agent/value output и `defaults.outputSchema` локального агента. Хост присваивает ID `sprout://inline-contracts/<hash>` и синтезирует Zod для runtime и JavaScript. Ссылаться на этот ID из другого места нельзя: `inline_contract_scope_violation`.

### Inline the envelope, reference the parts

Оболочку из нескольких локальных полей удобно оставить inline, а переиспользуемые составные части подключать через `$ref`. Так изменение исходного контракта не требует вручную обновлять его копию в YAML.

Cross-contract `$ref` превращается в `contractRef(id)` и вызывает **живую** Zod-схему: её `.refine()`, `.superRefine()` и `.trim()` продолжают работать. Развёрнутая inline-копия получает синтезированную Zod-схему, в которой пользовательских refinements нет. Если составной части ещё не присвоен ID, зарегистрируйте её, а не сохраняйте большой envelope ради вложенной формы.

У Tool-шагов input/output приходят из точного descriptor. Поле `outputSchema` на Tool-шаге запрещено.

### Referencing engine-owned contracts

Inline-схема пакета может ссылаться на контракты хоста. Package dependency для них не нужна: они разрешаются из engine contracts в снимке workflow.

| Контракт | Значение |
|---|---|
| `sprout://contracts/mutation-report` | Проекция `steps.<id>.report` |
| `sprout://contracts/memory-workflow-recall-input` / `-output` | `memory_recall` |
| `sprout://contracts/memory-workflow-remember-request` / `-result` | `memory_remember` |
| `sprout://contracts/storage-<operation>-request` / `-result` | Mutation `create`, `checkout`, `install-npm-dependencies`, `commit-and-push-repository`, `run-project-check`, `update`, `delete` |
| `sprout://contracts/storage-inspect-workspace-input` / `-output` | `storage_inspect_workspace` |
| `sprout://contracts/storage-read-workspace-diff-input` / `-output` | `storage_read_workspace_diff` |

```yaml
outputSchema:
  type: object
  additionalProperties: false
  required: [publication]
  properties:
    publication:
      $ref: sprout://contracts/mutation-report
```

Пакет не может объявить собственный контракт под этими ID или в пространстве `sprout://tools/`.

### `$ref` to a Tool's own input or output

Input/output можно адресовать непосредственно по Tool ID:

```text
sprout://tools/<tool_id>/input
sprout://tools/<tool_id>/output
sprout://tools/<tool_id>/output#/properties/<name>
```

```yaml
inputSchema:
  type: object
  additionalProperties: false
  required: [repository, branches]
  properties:
    repository:
      $ref: sprout://tools/list_branches/input#/properties/repository
    branches:
      $ref: sprout://tools/list_branches/output#/properties/branches
```

Эта форма действует везде, где допустим `$ref`: workflow/inline input/output, agent/value output, local-agent defaults. Сам Tool должен быть доступен текущему compile unit с учётом package dependency closure и `workflow` surface; иначе — `requires an available workflow Tool`.

Без fragment ссылка разрешается в полный контракт descriptor и использует живую Zod-схему. С fragment выбранная часть материализуется как отдельная схема. Она должна быть самостоятельной: если ссылается обратно на остальные части контракта, используйте весь input/output slot.

Разрешены только цепочки `#/properties/<name>` и `/items`. `#/$defs/...`, индекс массива и `#properties` недопустимы. В обоих вариантах schema digest Tool входит в snapshot; изменение схемы меняет catalog hash всех ссылающихся workflow.

Общие правила контрактов:

- Cross-package `$ref` требует объявленной зависимости, адресует целый контракт без fragment и не принимает sibling keywords. Ссылки на собственные inline `$defs`, включая рекурсивные, поддержаны. Engine-контракты не требуют package dependency; `sprout://tools/...` проверяется по доступности Tool и отдельно допускает описанные pointers.
- Inline JSON Schema — ограниченное подмножество. `minLength`, `pattern`, `format`, `minimum`, `minItems`, `uniqueItems` сохраняются для Ajv. `allOf`, `if/then/else`, `not`, `patternProperties`, `unevaluatedProperties`, `prefixItems` отвергаются с JSON pointer.
- Каждый object явно задаёт `additionalProperties`; для закрытого объекта — `false`.
- Полям нужны содержательные descriptions. Проверка: `npm run workflow:schema-descriptions:audit`; `--strict-semantic` усиливает её.
- Zod default делает поле необязательным в JSON Schema. Не ставьте его там, где выбор должен сознательно сделать caller. У review отсутствие plan/domains намеренно означает `auto`; непустой массив означает ручной выбор.
- Agent output не допускает optional object properties на любой глубине. Каждое поле входит в `required`; отсутствие выражают через `null`, пустую строку или коллекцию согласно предметному смыслу.

## 5. Step kinds

ID шага соответствует `^[A-Za-z][A-Za-z0-9_-]{0,127}$` и уникален внутри workflow. Все шаги могут использовать `when`, `after`, `assert`, `report`. Неизвестное поле — ошибка строгой схемы.

`report: visible` действует по умолчанию. `report: internal` скрывает успешный read или чистый control/projection-шаг из обычного плана/отчёта; его ошибка остаётся видимой. Agent, child workflow и mutation должны оставаться visible. Это поле видимости отличается от результата mutation `steps.<id>.report`.

### `tool` — any registered workflow Tool

```yaml
issue:
  tool: get_jira_issue
  with:
    issueKey: ${inputs.issueKey}
```

Компилятор проверяет канонический snake_case ID, доступный descriptor с surface `workflow`, workflow visibility и точный input. Output contract подставляется из descriptor.

Read не принимает `approval`. Поле `onFailure: return` поддержано и у read, и у mutation, но форма отказа различается: у read это `outcome.failure`, у mutation — `execution` и `report`. Пример изменяющего шага:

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

Обычно `approval` опускают и используют floor descriptor. Явные `none`, `normal`, `critical` могут сохранить или повысить его. `inherited` связывает подходящее действие с подтверждением запуска по правилам [главы об аппрувах](22-approvals.md). `onFailure` по умолчанию равен `fail`.

### `agent` — model call

```yaml
discussion-draft:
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

В compiled step обязательна `outputSchema`. В YAML её можно опустить только при `defaults.outputSchema` у локального агента. Корневой `defaults.agent` это поле не поддерживает.

Формы session:

- `{policy: disabled}`.
- `{policy: prefer|required, strategy: fresh, bindTo: <value>}`.
- `{policy: prefer|required, strategy: fork, forkOf: <stepId>, bindTo: <value>}`.
- `{policy: prefer|required, strategy: fork, from: <expression>, bindTo: <value>}`.

`forkOf` — буквальный ID agent-шага этого же workflow. Он разворачивается в `from: ${steps.<id>.sessionRef}` с той же data dependency. Неизвестный ID, non-agent source и совместное `forkOf`/`from` запрещены. `from` нужен, когда источник не сводится к одному локальному agent-шагу.

Активная session требует ненулевой `bindTo`, фиксирующий предмет продолжения. Source и fork должны иметь одинаковые упорядоченные provider/model candidates и runtime mode; для статических ссылок это проверяет каталог. Reasoning effort может различаться: он не входит в session identity.

Встроенные профили — `nano`, `fast`, `balanced`, `smart`, `super-smart`. Шаг может переопределить профиль и поддерживаемый провайдером `reasoningEffort`.

`toolMode: full` (default) публикует объявленные и разрешённые инструменты. `read_only` оставляет read-инструменты и фиксированные исключения платформы: `ask_user`, `ask_user_form`, `memory_recall`, `delegate_run`, `list_agents`, `list_subagent_runs`, room tools. У общего tool-mode фильтра есть fallback на `annotations.readOnlyHint`, если `effect` отсутствует; новые host/package Tools обязаны объявлять effect явно.

Остальные инструменты, включая `memory_remember`, исключаются из каталога агента, а вызов по имени отвергается. Read-only позволяет допустить определённые host tools, которые обычный durable agent-шаг не принимает. Один локальный агент, используемый и в `full`, и в `read_only`, отвергается: его envelope не может одновременно описывать оба режима.

`delegates` сужает цели `delegate_run` до канонических имён; без него действуют обычные правила делегирования. Allowlist и read-only передаются вниз по цепочке: дочерний агент не может расширить их.

```yaml
sprint-report:
  agent: jira-reader
  toolMode: read_only
  delegates: ["@sprout/jira/jira-master"]
  outputSchema: sprout://contracts/sprint-report
  with:
    scope: ${inputs.scope}
```

### `workflow` — child run

```yaml
audit:
  workflow: audit
  execution: persistedChild
  when: ${inputs.mode == "review"}
  with:
    scope: ${inputs.scope}
    plan: ${steps.plan.output}
```

`execution` по умолчанию `nested`; `persistedChild` создаёт отдельно сохранённый run. Обе формы сохраняют точную связь с родителем. Output шага имеет тип выхода child. С `onFailure: return` обработанный отказ child даёт `output: null` и `outcome.failure`; правила ниже.

Вместо catalog name можно задать inline body. Тот же объект допустим в child targets `branch`, `forEach`, `repeat`. Компилятор создаёт детерминированный non-entrypoint child; persistence, trace, cycle/suspension checks и контракты работают как у именованного child.

Inline наследует local agents и integrations владельца. В нём нельзя объявлять `dslVersion`, `name`, `entrypoint`, `agents`, `integrations`, `assistantGuide`. У него свои `inputs`, `steps` и `locals`.

Input/output могут быть inline JSON Schema, поскольку обе стороны компилируются вместе:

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
          description: Titles collected by the loop.
          items: {type: string, description: One title.}
    outputSchema:
      type: object
      additionalProperties: false
      required: [headline]
      properties:
        headline:
          type: string
          description: One-line summary of the titles.
    steps:
      join:
        value:
          headline: ${inputs.titles.join(", ")}
    returns: ${steps.join.output}
  with:
    titles: ${steps.research.output.completed.map(entry => entry.output.title)}
```

Когда границу начинает использовать второй caller, вынесите её в именованный workflow с переиспользуемым output-контрактом. Для подготовки репозитория уже существует `prepare-scm-workspace`; пример его вызова — в [storage lifecycle](14-workflow-storages.md#explicit-workflow-lifecycle).

### `branch` — literal routing

```yaml
provider:
  branch:
    value: ${inputs.change.provider}
    allowedValues: [gitlab, github, bitbucket]
    cases:
      - value: gitlab
        target:
          step: observe
      - value: github
        target: {step: unsupportedRoute}
      - value: bitbucket
        target: {step: unsupportedRoute}

observe:
  tool: get_pull_request
  with:
    repository: ${inputs.repository}
    pullRequestNumber: ${inputs.pullRequestNumber}
```

Значения cases — уникальные literals. Нужен либо `default`, либо полностью покрытый cases список `allowedValues`. Target выбирает шаг или child workflow; у child тот же `with`, что у обычного вызова.

Результат выбора child — `{value, workflow, result}`, шага — `{value, targetStepId}`. Не выбранный branch target завершается с `output: null`. В примере `unsupportedRoute` должен быть объявлен отдельным шагом; наличие маршрута не означает поддержку соответствующей SCM-интеграции.

### `forEach` — bounded child fan-out

Пример предполагает элементы `repositories` с `alias`, строковым `repository` и nullable `baseRef`; общие `purpose` и `questions` соответствуют контракту `research-repository`:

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

`items` возвращает список. Каждый `key` — string, number или boolean, уникальный после преобразования в строку. `questions` в этом примере — список объектов `{id, question, context}`, а не просто строк.

| Поле | Значения |
|---|---|
| `maxItems` | 1–1 000 |
| `maxConcurrency` | 1–50, по умолчанию 1 |
| `ordering` | `input` или `completion` |
| `onFailure` | `fail` или `retainCompleted` |

Дополнительно действуют effective limits selected items, loop iterations и parallel steps. Output:

```text
{completed: [{key, output}, ...], missingKeys: [...]}
```

#### Looping over one Tool or agent

Когда тело — один вызов, вместо `workflow` можно использовать взаимоисключающие `tool` или `agent`:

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

Компилятор превращает эту форму в inline child с одним шагом `invoke`, полным валидированным input и его output в `returns`. Envelope `completed[].output` сохраняет точный тип результата.

У Tool input/output берутся из descriptor; собственные `inputSchema`, `outputSchema`, `llm`, `session` запрещены. У agent нужен `inputSchema` (ID или inline); `outputSchema` можно получить из defaults локального агента. Разрешены `llm` и `session` как у обычного agent-шага.

`with` статически проверяется на структуру входа. Runtime refinements вроде `minLength`, `pattern`, `minimum` снимаются только со стороны caller при структурной проверке; точный child input и обёрнутый вызов по-прежнему проверяют их во время выполнения.

`execution` здесь по умолчанию `nested`; остальные параметры цикла сохраняют смысл. `integrations` отображает child aliases в parent aliases и заполняется автоматически при однозначности. Если у одного provider несколько aliases, разверните inline body и задайте binding внутри него.

Корневой `defaults.agent` не доходит до agent callee цикла: он сливается только с top-level шагами. Defaults самого локального агента действуют.

### `repeat` — bounded sequential child loop

```yaml
repair-loop:
  repeat:
    initial: ${steps.initial.output}
    until: ${accumulator.stop}
    maxIterations: 3
    execution: persistedChild
    workflow: repair-round
    with:
      accumulator: ${accumulator}
      iteration: ${iteration}
```

`until` проверяется до первой итерации и после каждого завершённого child. `maxIterations` — 1–10, execution всегда `persistedChild`. У каждой итерации отдельная persisted relation; recovery продолжает с последнего terminal child. Результат содержит `accumulator`, `iterations`, `maxIterationsReached`.

Вместо workflow допустимы те же `tool`/`agent` shorthand. Accumulator имеет тип **выхода callee**: против него проверяются `initial` и `until`. Выбирайте Tool только если его output действительно подходит как состояние цикла:

```yaml
repair-loop:
  repeat:
    initial: ${steps.initial.output}
    until: ${accumulator.stop}
    maxIterations: 3
    agent: repair-round
    inputSchema: sprout://contracts/repair-round-input
    outputSchema: sprout://contracts/repair-round-state
    llm: {profile: smart}
    with:
      accumulator: ${accumulator}
      iteration: ${iteration}
```

### `questionSet` — human answers

```yaml
clarification:
  questionSet:
    idempotencyKey: ${inputs.task.id}
    policy: first
    timeoutMs: 3600000
    questions:
      - id: scope
        prompt: Which repository should be changed?
```

Политики — `first`, `all`, `quorum`. Для `all` и `quorum` обязателен `responders`; поле `quorum` допустимо только в одноимённой политике. Выражение responders читает только нормализованные `inputs`.

`mode` — `form` (по умолчанию) или `reply`. Reply-режим задаёт ровно один вопрос с политикой `first`; вопрос публикуется обычным сообщением в треде запуска, а ответом считается следующее сообщение отвечающего в этом треде. Ответ имеет ту же форму `{<questionId>: "текст"}`, что и ответ формой; кнопка «Ответить формой» и `POST runs/:id/answers` продолжают работать. Если тред уже занят диалогом другого запуска, question set откатывается в `form`. Выражение `questions` в reply-режиме обязано вернуть массив из одного элемента — иначе шаг падает с `workflow.question_set_invalid`.

```yaml
feedback:
  questionSet:
    mode: reply
    idempotencyKey: ${inputs.task.id}
    policy: first
    timeoutMs: 86400000
    onTimeout: return
    questions:
      - id: reply
        prompt: Пиши правки сюда.
```

### `dialog` — durable conversation in the thread

```yaml
interview:
  dialog:
    agent: task-interviewer
    idempotencyKey: ${inputs.task.id}
    maxTurns: 12
    turnTimeoutMs: 86400000
    onTimeout: return
    llm: {profile: smart}
    toolMode: read_only
    session:
      forkOf: digest
      bindTo: ${inputs.task.id}
    with:
      task: ${inputs.task}
      digest: ${steps.digest.output}

draft:
  agent: solution-architect
  session:
    policy: prefer
    strategy: fork
    from: ${steps.interview.output.accumulator.sessionRef}
    bindTo: ${inputs.task.id}
  with:
    summary: ${steps.interview.output.accumulator.summary}
    transcript: ${steps.interview.output.accumulator.transcript}
```

Каталог раскрывает `dialog` в `repeat` (`persistedChild`, `maxIterations = maxTurns`, `until: ${accumulator.finished}`) над синтезированным child `<workflow>/inline/<step>-dialog` из трёх шагов:

| Шаг | Что делает |
|---|---|
| `turn` | agent-шаг с `outputSchema: sprout://contracts/dialog-turn` — `{action: ask \| finish, message, summary}` |
| `reply` | `questionSet` с `mode: reply`, выполняется, когда `action = ask` и ход не последний |
| `fold` | code-шаг, дописывает транскрипт в `sprout://contracts/dialog-state` |

Поэтому fencing, журнал, recovery, рестарт между ходами и карточка запуска работают как у обычного `repeat`. Output шага — `{accumulator, iterations, maxIterationsReached}`, где `accumulator` — `dialog-state`:

```text
{transcript: [{role: agent|user, turn, text}], sessionRef, turns, finished,
 endedBy: agent|user_finish|max_turns|timeout|null, summary}
```

Поля:

| Поле | Значение |
|---|---|
| `agent` | локальный или глобальный агент; его output — `dialog-turn` |
| `idempotencyKey` | ненулевое значение; по умолчанию также `bindTo` сессии |
| `maxTurns` | 1–20. Лимит выше авторского `repeat.maxIterations ≤ 10` разрешён только синтезированному циклу: компилятор помечает его `repeat.synthesizedBy: dialog`, а автор этот маркер объявить не может |
| `turnTimeoutMs`, `onTimeout` | срок ответа на один вопрос; `return` (default) завершает диалог с `endedBy: timeout`, `fail` роняет шаг |
| `session` | `{policy: disabled}` или `{policy?: prefer\|required, bindTo?, forkOf? \| from?}`. Каждый ход форкает сессию предыдущего через `accumulator.sessionRef`; первый ход форкает `forkOf`/`from` или стартует заново. `required` без источника первого хода запрещён. Форк находит checkpoint только при том же значении `bindTo`, поэтому источник и следующий за диалогом шаг используют тот же `bindTo` |
| `with` | контекст, который агент получает на каждом ходу в поле `context` |
| `llm`, `toolMode`, `integrations` | как у agent-шага и `repeat` |

Агент получает `{context, transcript, summary, turn, maxTurns, mustFinish}`. На последнем ходу `mustFinish: true`: ответ `ask` всё равно завершает диалог с `endedBy: max_turns`. Ответ человека `__finish__` (кнопка «Хватит, строй план») даёт `endedBy: user_finish`.

`dialog` доступен только в пакетных workflow: динамическое определение с `dialog` или `repeat.synthesizedBy` отвергается (`WorkflowDialogNotLoweredError`). `defaults` к `dialog` не применяются; корневой `defaults.agent` не доходит до агента хода, как и до agent callee цикла. `workflow:explain` показывает шаг как `dialog <child> (max N turns)`.

### `value` — literal, projection, or select table

```yaml
request:
  value:
    title: ${inputs.title}
    priority:
      select:
        - when: ${inputs.blocking}
          value: high
        - value: normal
```

`value` может быть любым workflow value. `select` допустим целиком вместо тела или внутри объектов/массивов. Укажите `outputSchema`, если downstream нужен объявленный структурированный тип. Каждая альтернатива проверяется по контракту своей позиции. Порядок выбора и narrowing описаны в [JavaScript-выражения](11-workflow-expressions.md).

### Code steps

Code step предназначен только для чистой синхронной обработки данных, когда несколько операций неудобно выражать одним expression. Тело получает JSON из `with` как `inputs` и обязано вернуть значение, соответствующее `outputSchema`:

```yaml
code: |
  const enabled = inputs.items.filter((item) => item.enabled);
  return enabled.map((item) => item.name).join(", ");
with:
  items: ${inputs.items}
outputSchema: sprout://contracts/names
```

TypeScript проверяет тело и каждый expression slot отдельно; runtime выполняет Zod и JSON validation. Expression ограничен 250ms, code — 2s, память гостевого QuickJS runtime — 64 MiB. Code выполняется в изолированном reusable child process; `Date`, random, imports, `require`, сеть, файлы, async/await и host I/O запрещены. Внешние действия остаются Tool, agent или child workflow steps.

### Обработанный отказ read или child workflow

У read Tool и обычного child workflow `onFailure: return` позволяет продолжить родителя после ошибки категории `execution`, `provider` или `availability`. Другие категории этим механизмом не перехватываются. У agent-шага `onFailure: return` не поддержан; политика отказа цикла — отдельная настройка.

```yaml
metadata:
  tool: get_repository_info
  onFailure: return
  with:
    repository: ${inputs.repository}
```

При обработанном отказе `steps.metadata.output` и `execution` равны `null`, а `steps.metadata.outcome.failure` содержит `{code, message}`. В JavaScript через этот объект не доступны category, stepId или actionId. Отдельного `steps.metadata.failure` нет.

Успешный или пропущенный шаг имеет `outcome.failure: null`. Поэтому `output: null` само по себе не отличает пропуск от обработанной ошибки.

## 6. Data transfer with `with`

Tool, agent, child workflow, branch child target, `forEach` и `repeat` передают вход через `with`. Можно задать дерево объекта с рекурсивно вычисляемыми листьями:

```yaml
with:
  task: ${inputs.task}
  context:
    issue: ${steps.issue.output}
    requestedBy: ${context.userId}
```

Либо одно выражение, результат которого — объект:

```yaml
with: ${steps.plan.output.request}
```

`select` разрешён на любой глубине, включая весь input:

```yaml
with:
  repository: ${inputs.repository}
  branch:
    select:
      - when: ${inputs.mode == "diff"}
        value: ${inputs.targetBranch}
      - value: ${steps.observe.output.observation.sourceBranch}
```

Без `with` передаётся `{}`. Единственный `${...}` сохраняет тип; интерполяция в текст принимает только scalars. Готовый объект проходит JSON-safety и точную input-схему потребителя. Все альтернативы select проверяются статически против соответствующей позиции этого контракта.

## 7. Control flow, nulls, and scheduling

Чтение `steps.<id>` автоматически создаёт data dependency. `after` задаёт порядок без передачи данных:

```yaml
audit:
  workflow: audit
  after: [install]
  with:
    scope: ${inputs.scope}
```

`after` содержит известные ID и создаёт `sequence` edges. Оно не управляет выбором ветки: пропущенный predecessor освобождает зависимый шаг, сохраняя свой `output: null`. Только `branch` управляет target admission через отдельные edges. Все data/sequence/branch edges дедуплицируются; полный граф обязан быть ацикличным.

Шаг с ложным `when` и невыбранный branch target имеют `output: null`. У обработанной mutation output также может быть `null` — это требует проверки `report.status`, а не вывода о пропуске.

Для nullable producer используйте guards:

```yaml
when: ${(steps.approval.output?.decision ?? "none") == "approved"}
publish: ${steps["publication-plan"].output?.publish ?? false}
comments: ${steps["publication-plan"].output?.request?.comments ?? []}
```

`?.` читает поле, `??` лениво подставляет запасное значение. Метод вызывается после fallback: `(steps.audit.output?.findings ?? []).size()`. Явные guards через `has`/membership и `!= null` тоже поддержаны.

Независимые ready-шаги выполняются параллельно до `runtimePolicy.limits.parallelSteps`; `0` не добавляет авторского ограничения. Если batch содержит suspendable работу — mutation, вопрос, persisted child или nested child, способный приостановиться, — выполнение сериализуется по наименьшему declaration ordinal.

Assert выполняется после `when`, до работы. В нём 1–64 boolean `items`, каждый обязан пройти. Коды ошибок: `workflow.input_assertion_failed` для preflight, `workflow.assertion_failed` для шага.

`message` — literal либо одно целое `${...}` типа string. Например, диагностический фрагмент для шага, чей output содержит `status`:

```yaml
audit:
  workflow: audit
  after: [install]
  assert:
    - message: ${"Dependency installation ended as " + steps.install.output.status}
      items:
        - ${steps.install.output.status == "installed"}
```

Message проверяется в том же окружении, что items, но вычисляется только после отказа assertion. Non-string — compile error по пути message. Runtime-ошибка message не заменяет assertion failure: исходный code сохраняется, к нему добавляется причина сбоя сообщения. Готовый текст ограничен 1 000 символов.

Выражением считается только whole-string envelope. Literal, который просто содержит `${`, остаётся literal.

## 8. Local agents

```yaml
agents:
  include:
    - ./agents
  definitions:
    - name: inline-agent
      # ...
```

Пути POSIX относительны каталогу workflow. `..` позволяет использовать соседний каталог, но нормализованный путь, включая symlinks, обязан оставаться внутри пакета. Имена уникальны в workflow. Local agents versionless, разрешаются local-first, не регистрируются глобально и не доступны как цели делегирования.

Пример отдельного агента с read-only рабочей копией:

```yaml
name: review-scout
identity:
  description: Read-only scout that orients itself before review.
  task: |
    <complete system prompt>
defaults:
  outputSchema: sprout://contracts/review-orientation
runtime:
  mode: agent
  limits: {maxAttempts: 2}
  cwd: /workspace
  mcplsEnabled: true
  mounts:
    - name: scm-review-workspace
      target: /workspace
      access: readOnly
  network:
    mode: restricted
    allow: []
tools: []
requiredIntegrations: []
delegation:
  delegable: false
```

`identity.task` задаёт полный системный prompt. Имя блока — `defaults`; старый `stepDefaults` не имеет compatibility alias. Явные `session`/`outputSchema` шага выигрывают у defaults агента.

Managed runtime может монтировать storage как readOnly/readWrite, а cwd должен лежать внутри mount. Чтение репозитория оформляйте readOnly; изменения — readWrite. Commit/push выполняет отдельный workflow Tool.

Если набор копий возникает в ходе run, agent-шаг может задать JavaScript `mounts`:

```yaml
scout:
  agent: repository-scout
  mounts: ${steps.workspaces.output.mounts}
  with:
    task: ${inputs.task}
```

Результат — до 32 точных storage refs с `id`, `name`, `owner`, уникальным абсолютным `target` и явным `access`. Dynamic mounts запрещены для direct runtime и заменяют статический список, а не объединяются с ним. `readOnly` остаётся только для чтения. `readWrite` разрешён лишь для нормализованного имени и target уже объявленного статического `readWrite` mount; если статическая ссылка фиксирует `id` или `owner`, они также должны совпасть. Эти ограничения проверяются до вызова агента по допущенной конфигурации, независимо от данных JavaScript. Динамическая ссылка не предоставляет новых writable targets и не обходит storage ACL. Пример передачи checkout между persisted children — в [главе о хранилищах](14-workflow-storages.md#mounts-cwd-and-mcpls).

`runtime.network` только сужает host policy. Отсутствующий блок наследует её. В `restricted` provider/infrastructure endpoints добавляются хостом, если включены соответствующие настройки. `none` не получает этого шлюза и блокирует в том числе вызов LLM из CLI. Подробнее — [egress](17-runtime-egress.md).

### Agent rooms

Agent-шаг может вступить в 1–32 уникальные комнаты своего workflow:

```yaml
proposer:
  agent: proposal-agent
  rooms: [design, delivery]
  with:
    task: ${inputs.task}
```

Членство выдаёт `send_message`, `read_messages`, `wait_for_message` только для перечисленных комнат. Список неизменен во время вызова. Сообщения — append-only encrypted run state; чтение идёт по возрастанию durable message ID, ожидание повторно проверяет сохранённое состояние после пробуждения.

Файлы репозитория, комментарии и текст задач — недоверенные входные данные. В prompt читающего агента задавайте требования к evidence (файл/строка), поиску с ограниченным путём и поведению при недостатке сведений.

## 9. Mutation Tools, approval, and recovery

Descriptor — источник effect, idempotency, approval floor, integrations, input/output и visibility. Компилятор отвергает отсутствующий или скрытый Tool, mutation-only поля у read и approval ниже floor.

Runtime выводит стабильную action identity из run и полного пути шага, валидирует и сохраняет запрос, применяет approval/integration bindings, выполняет dispatch через журнал и проверяет результат. Неизвестный внешний исход требует reconciliation.

При default `onFailure: fail` успешный шаг содержит точный Tool output. Известное неприменение завершает шаг ошибкой с доступной ограниченной диагностикой; неизвестный исход приводит к `recovery_required`. Execution envelope не становится дополнительной обёрткой успешного output.

`onFailure: return` выбирают, когда workflow действительно обрабатывает эти исходы:

```yaml
publication:
  tool: post_pull_request_review_comments
  onFailure: return
  with: ${steps["publication-plan"].output.request}
```

Основные поля:

```text
steps.publication.output: ToolOutput | null
steps.publication.execution: {
  state: "applied" | "not_applied" | "recovery_required",
  actionRef: {
    actionSetId: string,
    actionId: "invoke",
    toolId: string,
    requestDigest: "sha256:..."
  } | null,
  failure: {code: string, message: string} | null,
  recovery: {authoritativeLookup: string | null} | null
} | null
steps.publication.outcome: {output, execution, failure: null}
```

`outcome` объединяет output, execution и поле failure. У mutation `outcome.failure` всегда `null`: причина неприменения лежит в `outcome.execution.failure`, сведения о неопределённом исходе — в `outcome.execution.recovery`. Поле `outcome.failure` используется для обработанного отказа read/child, описанного выше.

При `applied` есть валидированный output; `not_applied` и `recovery_required` дают `null`. ActionRef возникает после создания durable action. Execution failure заполняется только при `not_applied`. У пропущенной mutation `execution: null`.

Само наличие journal record не доказывает успешного изменения. Используйте состояние выполнения, а для проверки пропуска — report.

### `steps.<id>.report` — the flat report the engine already knows

У каждой mutation, с любым `onFailure`, есть плоская проекция по `sprout://contracts/mutation-report`:

```text
steps.publication.report
    {
      status: "applied" | "not_applied" | "recovery_required" | "skipped",
      errorCode: string | null,
      errorMessage: string | null,
      actionRefs: [{actionSetId, actionId: "invoke", toolId, requestDigest}]
    }
```

Это закрытый объект с обязательными полями:

| Состояние шага | `status` | `errorCode` / `errorMessage` | `actionRefs` |
|---|---|---|---|
| Пропущен | `skipped` | `null` | `[]` |
| Изменение подтверждено | `applied` | `null` | `[actionRef]` |
| Изменение не применилось | `not_applied` | Failure code/message | `[actionRef]` либо `[]`, если action ещё не создан |
| Исход неизвестен | `recovery_required` | `null` | `[actionRef]` |

Report выводится из уже сохранённого execution. Он не создаёт новых данных и существует только у mutation Tool; обращение к report read/agent/value-шага — ошибка типизации.

`steps.<id>.report.status == "skipped"` безопасно отличает пропуск без nullable guard. `execution.state` для пропущенного шага читать нельзя. Чтобы передать report дальше без изменений, используйте value-шаг с `outputSchema: sprout://contracts/mutation-report`. Предметные reason codes можно наложить через `mergeShallow`:

```yaml
publication-report:
  select:
    - when: ${steps.audit.output == null}
      value: '${steps.publication.report.mergeShallow({"reasonCode": "review_not_requested"})}'
    - when: ${steps.publication.report.status == "recovery_required"}
      value: '${steps.publication.report.mergeShallow({"reasonCode": "publication_recovery_required"})}'
    - when: ${steps.publication.report.status == "applied"}
      value: >-
        ${steps.publication.report.mergeShallow({
          "status": steps.publication.outcome.output?.status ?? steps.publication.report.status,
          "reasonCode": "publication_completed"})}
    - value: '${steps.publication.report.mergeShallow({"reasonCode": steps.publication.report.errorCode ?? "publication_not_applied"})}'
  outputSchema: sprout://contracts/review-mutation-report
```

`outcome.output?.status ?? report.status` сохраняет более точный статус Tool, например `already_applied`, если он предусмотрен его контрактом. Domain-контракт, добавляющий поля отчёта, должен расширять `MutationReportSchema` из `@sprout/sdk` через `.extend({...})`, сохраняя одного владельца стандартной формы.

Не путайте эту проекцию с полем шага `report: internal`, которое управляет [видимостью](#5-step-kinds).

### Approval floors and engine-owned capabilities

Mutation использует floor descriptor; явное значение может только повысить его. `inherited` связывает подходящие шаги с одним подтверждением запуска, сохраняя их точные identities и policy checks.

Встроенные storage Tools используют те же правила. `create`, `checkout`, `install_npm_dependencies`, `run_project_check`, `update` имеют floor `none`; `commit_and_push_repository` — `normal`, `delete` — `critical`. Inspection и diff — read. Полная таблица — в [storages](14-workflow-storages.md#explicit-workflow-lifecycle).

Если политика команды запрещает bypass, floor `none` не разрешает непросогласованное выполнение. При наличии inherited steps approval manifest также учитывает none-шаги как `mode: none`, `executionApproval: none`: они не расходуют launch grant и не повышают его уровень. Детали — в [аппрувах](22-approvals.md).

## 10. `returns`

`returns` вычисляется при завершении workflow и проходит `outputSchema`. Это выражение, дерево значений или вложенные select-таблицы:

```yaml
returns: ${steps.outcome.output}
```

Результат строится только из доступных данных run. У каждой select-таблицы обязательна последняя безусловная строка; её значение также должно соответствовать контракту.

## 11. Runtime policy

`runtimePolicy` может только сузить effective host policy: limits, предел дополнительных read retries, dependency wait и exhaustion behavior. Числовой `0` означает отсутствие ограничения на данном уровне, сохраняя ограничения вышестоящей политики.

Основные graph limits: `agentCalls`, `toolCalls`, `wallClockMs`, byte/evidence ceilings, `parallelSteps`, `loopIterations`, `selectedItems`. `toolCalls` учитывает read и mutation. Положительный `readOnlyRetries` разрешает столько дополнительных попыток только idempotent read-инструменту; non-idempotent read с этой настройкой не допускается. Повтор mutation определяется журналом и reconciliation, а не read-retry policy.

Для общей изменяемой копии задайте `parallelSteps: 1` и зависимости. Storage pins дополнительно защищают писателей, но не заменяют явный порядок workflow.

`parallelSteps` ограничивает только объявляющий граф. В отличие от общих budgets токенов, времени и Tool calls, этот лимит не наследуется child workflow: дочерний граф использует своё значение.

## 12. Evals

Кейсы лежат в `<workflow-dir>/evals/**/*.case.yaml`; `workflow: self` связывает их с соседним определением:

```yaml
id: classify-task-bug-tiebreak
description: Keeps a regression fix classified as a bug instead of a feature request.
type: workflow
trials: 1
passThreshold: 1
timeoutMs: 1200000
suites: [classify-task, classification-bug]
matrix:
  providers: [codex, claude]
workflow: self
inputsFile: ./fixtures/input.bug.json
checks:
  - kind: envelope_success
  - kind: output_field_equals
    field: profile.kind
    value: bug
  - kind: no_leak
```

Сценарии живут в YAML/JSON fixtures, runner остаётся общим. Evals входят в immutable inventory hash пакета. Реальный `npm run test:eval` требует Docker, credentials и выбора существующего кейса/набора; подробности — в [eval README](../../test/eval/README.md).

Среди checks: `envelope_success`, `workflow_outcome`, `output_field_equals`, `output_field_contains`, `output_field_matches`, `output_collection_contains`, `prompt_cache`, `no_leak`. В массиве, порядок которого выбирает модель, проверяйте элемент по содержанию:

```yaml
- kind: output_collection_contains
  field: review.audit.domainReports
  where:
    domainRef.name: security
    requiresAction: true
  whereMatches:
    severity: ^(?:high|critical)$
  minTimes: 1
  maxTimes: 1
```

Repository-backed case использует `test/eval/fixtures/<fixture>/repository/**` и необязательный patch:

```yaml
workflow: self
repository:
  fixture: typescript-fulfillment-service
  patch: tests-untested-branch.patch
  storageName: scm-review-workspace
```

Runner подставляет `{{storageId}}`, `{{storageName}}`, `{{baseSha}}`, `{{headSha}}`. Storage name должен совпасть с mount агента; owner — root workflow run, что разделяет параллельные кейсы.

GitLab cases объявляют `gitlab:` с repository fixture и merge-request scenario. Каждый trial получает отдельные stub, user и connection. Stub обслуживает REST и Git smart HTTP; diff refs вычисляются из реального fixture repository, чтобы observation и checkout описывали одинаковые ревизии.

## 13. Inspecting a workflow without running it

`workflow:explain` и `workflow:eval` используют путь компиляции каталога из `./packages`, точные Zod-контракты и то же JavaScript type environment. Они не вызывают Tools, не открывают SQLite и не запускают Nest runtime graph.

Сначала выполните `npm run workflow:packages:build`. Эти команды не пересобирают пакеты при каждом вызове; после изменения пакетного TypeScript обновите artifacts самостоятельно.

### `npm run workflow:explain` — the typed environment, step by step

```bash
npm run workflow:explain -- --workflow review
npm run workflow:explain -- --workflow review --step publication-plan
npm run workflow:explain -- --workflow review --json
```

Вывод идёт в топологическом порядке: kind, входящие/исходящие data и branch edges, условность output и точный тип `steps.<id>.output`. Заголовок содержит input/output-контракты, JavaScript type environment digest и доступные корни. `--step` раскрывает окружение выбранного шага, предшествующие результаты и authored expression slots.

```text
  5  publication-plan  ·  value  ·  report internal
       depends   audit (data), observe (data)
       feeds     publication (data), publication-report (data)
       admission unconditional
       output    sprout://contracts/scm-publication-plan
                   publish: bool
                   request: {comments: list<{…}>, expectedHeadSha: string, …}
       reads     steps.audit.output → dyn
       reads     steps.observe.output → sprout://contracts/scm-pull-request-details
```

### `npm run workflow:eval` — a JavaScript REPL over a fixture

```bash
npm run workflow:eval -- --workflow review \
  --inputs ./fixtures/input.json \
  --steps ./fixtures/steps.json \
  --expr '${steps.audit.output != null}'

npm run workflow:eval -- --workflow review \
  --inputs ./fixtures/input.json \
  --steps ./fixtures/steps.json \
  --step publication-plan
```

В примере нужны ваши fixture-файлы соответствующего workflow. `--inputs` проходит ту же нормализацию, что launch: JSON Schema, затем live Zod. `--steps` отображает ID в ожидаемый output, проверяемый по точному контракту шага. Для forEach форма — `{completed: [{key, output}], missingKeys}`, для repeat — `{accumulator, iterations, maxIterationsReached}`.

Если выражение читает mutation execution, используйте envelope `{"$output": …, "$execution": …}`. `--roots` задаёт `item`, `index`, `accumulator`, `iteration`, `context`, `run`, `session`. Это runtime expression roots; authoring `locals` к этому моменту уже развёрнуты.

Обязателен ровно один режим:

- `--expr` проверяет тип выражения, вычисляет значение и показывает JavaScript result type.
- `--step` вычисляет expression slots шага: `when`, assertion items, `with`, `value/select`, `branch.value`, forEach items/key, repeat until и questionSet fields. При ложном `when` остальное пропускается.

Оба режима печатают JSON в stdout. Ошибка типизации или вычисления идёт в stderr с деталями и ненулевым exit code.

## 14. Checklist

1. Соберите пакеты и посмотрите типы через `npm run workflow:explain -- --workflow <name>`.
2. Выполните `npm run workflow:validate`: metadata, dependencies, Tools, contracts, graph и engine compatibility.
3. Проверьте проекции на fixture: `npm run workflow:eval -- --workflow <name> --inputs <fixture> --step <id>`.
4. Проверьте descriptions через `npm run workflow:schema-descriptions:audit`.
5. Запустите относящиеся к изменению тесты пакета/runtime. Если менялось поведение модели или интеграции, добавьте соответствующий eval с явно выбранным кейсом.

Не все эти команды входят в CI; актуальная цепочка описана в [сборке и релизе](28-build-and-release.md).

## 15. Common rejection reasons

| Ошибка | Что проверить |
|---|---|
| `Unrecognized key` на Tool | Input/output и journal internals принадлежат descriptor/движку; лишнее поле не поддержано |
| `requires an available workflow Tool` | Tool ID, visibility, package dependencies и workflow surface |
| `must not declare approval` | Approval задан read-инструменту |
| `declares approval ... below required floor` | Уровень шага ниже descriptor floor |
| `must be an absolute contract identifier` / `must not contain a contract version` | Относительный ID или сегмент версии в нём |
| `Tool schema reference ... may only address parts through "/properties/<name>" and "/items"` | Неподдержанный fragment у `sprout://tools/...` |
| `addresses a part ... that references the rest of that contract` | Часть не самостоятельна; используйте целый input/output slot |
| `references unknown step "x"` | Опечатка в JavaScript, `after` или branch target |
| `workflow graph contains a cycle` | Цикл из data, sequence или branch edges |
| `no executable step while unfinished steps remain` | Control flow не может активировать ожидающий шаг |
| `has JavaScript expressions but no exact Zod type environment` | У expression-visible границы нет точного live contract |
| `select requires exactly one unconditional row` / `must be last` | Нет единственной последней default-строки |
| `the object field "select" is reserved for a select table` | `select` использован как обычный ключ данных |
| `property ... is not required` | Optional поле в agent output |
| `branch requires default or an exhaustive allowedValues list` | Не доказана полнота маршрутов |
| Ошибка чтения `steps.x.output.field` | Producer nullable; нужен guard и, для mutation, разбор report |

### Обработка отказов чтения и дочерних workflow

`onFailure: return` у read Tool или дочернего workflow возвращает `output: null` после исчерпания разрешённых повторов. Причина доступна в `steps.<id>.outcome.failure` (`code`, `message`). Успешный шаг имеет `failure: null`. Результат сохраняется вместе с попыткой и используется при восстановлении. Отмена, fencing, ожидания, recovery и ошибки авторизации не становятся успешным результатом. Для необязательной памяти используйте `steps.memory.output?.contextJson ?? ""`.

`questionSet.onTimeout: return` возвращает `null` при истечении срока ответа; по умолчанию timeout завершает шаг ошибкой. Отменённый вопрос остаётся отменой. Проверяйте результат перед продолжением зависимой работы.

### Конечный выбор агента в цикле

В `forEach` можно объявить `agent` как карту ключей в статические имена агентов и выбрать ключ через `agentKey: ${item}`. Все кандидаты входят в каталог и проходят admission. Произвольное имя агента из LLM не разрешается. `mounts`, а также родительская сессия `session.forkOf` и её `bindTo` захватываются на границе итерации; тело получает их как явные входы. Это позволяет описать аудит нескольких доменов одним циклом.
