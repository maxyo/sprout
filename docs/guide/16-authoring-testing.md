# 16. Проверка и тесты

## Что запускать

Выбирайте проверку по вопросу, на который нужен ответ:

| Проверка | Что устанавливает |
|---|---|
| `npm run workflow:validate` | Пакеты, контракты и графы совместимы; каталог собирается |
| `npm run workflow:explain -- --workflow <name>` | Какие зависимости и типы видит компилятор у шагов |
| `npm run workflow:eval -- --workflow <name> --inputs <fixture> --step <id>` | Что вычисляют выражения шага на заданных данных; инструменты и агенты не запускаются |
| `npm run workflow:schema-descriptions:audit` | У полей контрактов есть описания |
| Тесты затронутого пакета | Детерминированная логика работает на проверяемых сценариях |
| `npm run test:eval:offline` | Eval-кейсы и runner проходят проверки без Docker и моделей |
| `npm run test:eval` | Выбранные сценарии выполняются в Docker eval-окружении |

`workflow:validate` собирает пакеты и проверяет весь каталог: метаданные, зависимости, контракты, инструменты, графы и совместимость с движком. Команда не запускает workflow и не доказывает правильность ответа модели.

```bash
npm run workflow:validate
npm run workflow:validate -- --summary-only
```

Для другого каталога пакетов используйте `--root <путь>`. В сводке workflow может быть больше, чем файлов `workflow.yaml`: встроенные тела компилируются в отдельные внутренние определения.

При изменении TypeScript добавьте относящиеся к нему `typecheck`, lint и тесты. Полный перечень команд и запуск одного файла — в [руководстве разработчика](../guide-development/07-testing.md).

## Evals

Eval — это сценарный тест workflow: реальный запуск с фиксированным входом и проверками результата. Они лежат рядом с самим workflow:

```
workflows/release-digest/
  workflow.yaml
  evals/
    basic.case.yaml
    fixtures/
      input.basic.json
```

```yaml
id: release-digest-groups-entries
description: Разбивает changelog на записи и не теряет исправления.
type: workflow
trials: 1
passThreshold: 1
timeoutMs: 1200000
suites: [release-digest]
matrix:
  providers: [codex, claude]
workflow: self
inputsFile: ./fixtures/input.basic.json
checks:
  - kind: envelope_success
  - kind: output_field_contains
    field: summary
    value: fix
  - kind: no_leak
```

Ключевые правила:

- подхватываются только файлы `*.case.yaml`; всё остальное в каталоге — данные;
- `workflow: self` привязывает случай к соседнему `workflow.yaml`. Иначе случай не пройдёт загрузку;
- `inputs` и `inputsFile` взаимоисключающи;
- сценарные данные живут в YAML и JSON, а не в коде: запускалка остаётся универсальной.

Основные проверки workflow: `envelope_success`, `workflow_outcome`, `output_field_equals`, `output_field_contains`, `output_field_matches`, `output_collection_contains`, `workflow_step_output_equals`, `workflow_step_output_collection_contains`, `prompt_cache`, `llm_judge`, `no_leak`. Проверки взаимодействий с провайдерами, памяти и динамических определений описаны в [руководстве Docker eval](../../test/eval/README.md).

**Не адресуйте по индексу массив, порядок которого выбирает модель.** Ищите элемент по признакам:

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

Случай, которому нужен репозиторий, объявляет фикстуру:

```yaml
workflow: self
repository:
  fixture: typescript-fulfillment-service
  patch: tests-untested-branch.patch
  storageName: scm-review-workspace
```

Имя хранилища обязано совпадать с тем, что монтирует агент. Запускалка подставляет `{{storageId}}`, `{{storageName}}`, `{{baseSha}}` и `{{headSha}}`.

Запуск:

```bash
EVAL_CASE=release-digest-groups-entries EVAL_PROVIDER=codex npm run test:eval
npm run test:eval:offline   # только проверка корректности самих случаев
```

Фильтры `EVAL_CASE`, `EVAL_SUITE` и `EVAL_PROVIDER` обязаны выбрать существующий случай — опечатка не пройдёт молча.

## Почему компилятор отказал

| Сообщение или код | Причина |
|---|---|
| `Unrecognized key` на шаге `tool` | Поле не входит в набор шага. Схему результата и служебные детали задаёт компилятор |
| `requires an available workflow Tool` | Инструмента нет, он скрыт от этого workflow или не допускает поверхность `workflow` |
| `must not declare approval` | У читающего инструмента указали `approval` |
| `declares approval ... below required floor` | Попытка понизить требуемый уровень подтверждения |
| `must be an absolute contract identifier` | Идентификатор контракта относительный |
| `must not contain a contract version` | В идентификатор зашили `/v1/` или `.v1` |
| `references unknown step "x"` | Выражение, `after` или ветка называют несуществующий шаг |
| `workflow graph contains a cycle` | Рёбра данных, `after` или ветвления замкнулись |
| `no executable step while unfinished steps remain` | Шаг ждёт условия, которое никогда не наступит |
| `has JavaScript expressions but no exact Zod type environment` | На границе с выражениями нет живого контракта |
| `select requires exactly one unconditional row` | В таблице выбора нет безусловной строки или она не последняя |
| `branch requires default or an exhaustive allowedValues list` | Ветвление не доказало, что покрывает все варианты |
| `property ... is not required` | В выходной схеме агента есть необязательное свойство |
| `inline_contract_scope_violation` | Встроенная схема названа не в том месте, где объявлена: например, родитель читает вывод **именованного** дочернего workflow со встроенной схемой (у встроенного тела это разрешено) |
| `agent_session_fork_mismatch` | Форк и источник сессии разрешаются в разные модели или режимы |
| `concurrent_suspending_foreach` | Параллельный `forEach` над приостанавливаемым дочерним workflow |
| `agent_output_schema_optional_property` | То же, что `property ... is not required`, на уровне каталога |
| `missing_contract`, `undeclared_contract_dependency` | Контракт не зарегистрирован или пакет не объявил зависимость |
| Чтение `steps.x.output.field` падает | `x` может дать `null`; сначала проверьте пропущенный шаг |

Отдельно: если вы читаете поле шага и получаете `null` там, где не ждали, — почти наверняка у шага есть `when` либо он является целью `branch`. См. [11 — Пропущенный шаг никуда не девается](11-authoring-steps.md#пропущенный-шаг-никуда-не-девается).

## Порядок работы

1. Правка → `npm run workflow:validate`.
2. Точечные тесты затронутого пакета.
3. Выбранный Docker eval, если нужно проверить поведение модели или выполнение сценария; заранее подготовьте его окружение.
4. `npm run build` и перезапуск.
