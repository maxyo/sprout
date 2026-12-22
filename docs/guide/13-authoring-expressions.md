# 13. Выражения `${...}`

В DSL3 `${...}` — одно чистое JavaScript expression. Оно читает `inputs`, `steps`, `context`, `run`, `session` и локальные runtime roots, преобразует данные и возвращает JSON-safe значение. Внешние действия выполняются отдельными `tool`, `agent` или `workflow` steps.

```yaml
dslVersion: 3
steps:
  names:
    value: ${inputs.items.filter((item) => item.enabled).map((item) => item.name).join(", ")}
returns:
  count: ${inputs.items.length}
  first: ${inputs.items[0]?.name ?? null}
```

Используйте обычный JavaScript: `===`, `!==`, `&&`, `||`, `??`, `?.`, `?:`, массивы, объекты и native callbacks `.map((x) => ...)`, `.filter`, `.some`, `.every`. Template literal `` `release-${inputs.version}` `` остаётся сырым JavaScript template literal; только внешняя оболочка `${...}` является workflow slot.

## Pure helpers

Для ограниченных и проверяемых операций доступны глобальные функции `size`, `take`, `compact`, `flattenOne`, `enumerate`, `distinctBy`, `indexBy`, `associateBy`, `sortBy`, `sumBy`, `existsOne`, `mergeShallow`, `requirePresent`, `requireNonEmpty`, `requireMaxSize`, `contains`, `matches`, `lowerAscii`, `upperAscii`, `replaceAll`, `truncateUtf8`, `canonicalSha256`, `deterministicUuid`, `memberOf`, `workflowIndex`, `workflowEqual`, `has`, `string`, `bool`, `int`, `uint`, `double`, `dyn`.

```js
distinctBy(inputs.repositories, (repo) => repo.id)
associateBy(inputs.items, (item) => item.id, (item) => item.label)
replaceAll(inputs.title, "draft", "ready")
```

`workflowEqual` используйте для структурных неизвестных значений; для строк, чисел и boolean обычно достаточно `===`. `memberOf(value, list)` проверяет membership с JSON equality. `workflowIndex` безопасно читает индекс или ключ.

## Null и выбор

Пропущенный шаг может иметь `output: null`:

```js
steps.publish.output?.url ?? null
steps.review.output?.findings?.some((finding) => finding.requiresAction) ?? false
```

Для нескольких вариантов используйте `select`:

```yaml
value:
  select:
    - when: ${steps.publish.output?.status === "applied"}
      value: {status: applied}
    - when: ${steps.publish.output?.status === "recovery_required"}
      value: {status: recovery_required}
    - value: {status: skipped}
```

## Code step

Code step оставляйте для чистой многооператорной обработки данных:

```yaml
code: |
  const enabled = inputs.items.filter((item) => item.enabled);
  return enabled.map((item) => item.name).join(", ");
outputSchema: sprout://contracts/names
```

Тело синхронное и получает `inputs` из `with`. `outputSchema` обязателен. Проверка TypeScript выполняется для каждого слота, а runtime проверяет JSON и Zod contract. Лимиты: 250ms для expression, 2s для code, 64MiB на изолированный reusable child process. Нет `Date`, random, import/require, сети, файлов, async/await и host I/O.

Если требуется узнать или изменить внешнее состояние, добавьте Tool/agent/workflow step. Данные, которые можно получить из уже выполненных шагов, обрабатывайте expression или code step.
