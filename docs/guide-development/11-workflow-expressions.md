# Выражения workflow: JavaScript DSL3

Выражения `${...}` — синхронный JavaScript для чтения уже доступных данных, условий и чистых преобразований. Они не вызывают Tools, не читают файлы и не выполняют ввод-вывод. Для внешнего состояния нужен отдельный `tool`, `agent` или `workflow` step.

## Версии и границы

Текущий контракт: DSL v3, compiled graph v8, engine 5, expression program v1. Каждый слот (`when`, `with`, `returns`, `assert`, `mounts`, `select`, `questionSet`) проверяется TypeScript checker’ом в своём точном окружении; результат дополнительно проходит runtime Zod validation.

`${...}` содержит одно JavaScript expression. Используйте обычные операторы `===`, `!==`, `&&`, `||`, `??`, `?:`, optional chaining `?.`, литералы массивов и объектов, native методы массивов и строк:

```js
inputs.items.filter((item) => item.enabled).map((item) => item.name).join(", ")
steps.publish.output?.url ?? null
inputs.count === 0
```

Сырые JavaScript template literals внутри expression разрешены: `` `repo-${inputs.repository}` ``. Это не interpolation workflow: `${...}` внутри template literal остаётся частью исходного JavaScript и не должен ошибочно выделяться как отдельный YAML slot.

Доступны корни `inputs`, `steps`, `context`, `run`, `session`, а в `forEach`/`repeat` также `item`, `index`, `accumulator`, `iteration`. `locals` — compile-time materialization macro: его тело подставляется до проверки expression.

`steps.<id>.runtime.finishedAt` — RFC 3339 timestamp завершения сохранённой попытки шага. Движок берёт его из той же транзакции, которая сохраняет результат, и восстанавливает из `WorkflowStepState.finishedAt` без нового чтения часов. Значение `null` означает отсутствие завершённой отметки, например для частичного `forEach` checkpoint. Пропущенный по условию шаг тоже имеет время фиксации пропуска: timestamp не доказывает выполнение агента или Tool. Если результат требует фактическую отметку, используйте `requirePresent(steps.<id>.runtime.finishedAt, "Completion is missing.")`; `run.startedAt` означает только начало запуска.

## Native JavaScript и чистые helpers

Массивы используют `.map((x) => ...)`, `.filter((x) => ...)`, `.some((x) => ...)`, `.every((x) => ...)`; эти callbacks ограничены текущим значением и не имеют внешнего доступа. Строки используют `.trim()`, `.startsWith(prefix)`, `.split(separator)`, `.substring(start, end)`, `.join(separator)` для массивов.

Безопасные глобальные helpers предоставляются runtime и type environment: `size`, `take`, `compact`, `flattenOne`, `enumerate`, `distinctBy`, `indexBy`, `associateBy`, `sortBy`, `sumBy`, `existsOne`, `mergeShallow`, `requirePresent`, `requireNonEmpty`, `requireMaxSize`, `contains`, `matches`, `lowerAscii`, `upperAscii`, `replaceAll`, `truncateUtf8`, `canonicalSha256`, `deterministicUuid`, `memberOf`, `workflowIndex`, `workflowEqual`, `has`, `string`, `bool`, `int`, `uint`, `double`, `dyn`.

Helpers вызываются функциями, а не через receiver-синтаксис старого языка:

```js
distinctBy(inputs.items, (item) => item.id)
associateBy(inputs.items, (item) => item.id, (item) => item.label)
sortBy(inputs.items, (item) => item.priority)
replaceAll(inputs.title, "draft", "ready")
```

`workflowEqual` нужен для структурного сравнения неизвестных JSON-значений; для примитивов используйте `===`. `memberOf(value, list)` сохраняет JSON equality для membership. `workflowIndex(value, key)` проверяет безопасный индекс или объектный ключ и возвращает элемент либо ошибку.

Все результаты должны быть конечными JSON-значениями. `undefined`, функции, циклы, custom prototypes, `NaN`, `Infinity`, `Date`, `Map`/`Set` и sparse arrays не проходят JSON boundary.

## Assertions и select

`preflight.assert` и step `assert` принимают boolean expressions. Каждая проверка должна иметь понятное сообщение; failure codes — `workflow.input_assertion_failed` и `workflow.assertion_failed`.

`select` заменяет длинные условные конструкции и допускается на любой глубине `value`, `with` и `returns`:

```yaml
value:
  select:
    - when: ${steps.publish.output?.status === "applied"}
      value: {status: applied}
    - value: {status: skipped}
```

Пропущенный или необязательный шаг может иметь `output: null`; используйте `?.` и `??`, а смысл различайте по engine-owned `report.status` или `execution.state`.

## Code steps

`code` предназначен только для чистой обработки данных, когда одно expression становится нечитаемым. Тело — ограниченный синхронный JavaScript function body с входом `inputs`, например:

```yaml
code: |
  const names = inputs.items.filter((item) => item.enabled).map((item) => item.name);
  return names.join(", ");
```

`with` передаёт JSON-объект, а `outputSchema` обязателен и ограничивает возвращаемый результат. Code выполняется в изолированном reusable child process с лимитами 250ms для expression, 2s для code и 64 MiB памяти гостевого QuickJS runtime. Запрещены `Date`, `Math.random`, `import`, `require`, I/O, сеть, async/await, host globals и внешняя мутация.

В сервисе вычисления выполняются асинхронно через управляемый пул дочерних процессов; каждый запрос получает новый гостевой контекст. Отмена, лимит времени и зависание завершают вычисление. Проверка достижимости вычисляет условия лениво: выражения отсечённых веток не исполняются. Синхронный API оставлен для CLI и тестов.

## Совместимость и persisted state

Каталог и dynamic definitions принимают DSL v3. Миграция `1789510000000-remove-legacy-workflow-definitions` адресно удаляет сохранённые определения с целочисленным `dslVersion` 1 или 2. История запусков и остальные данные сохраняются. Повреждённые определения, определения без версии и будущих версий миграция не удаляет. Старые снимки активных запусков несовместимы с compiled graph v8: при восстановлении движок отклоняет неподдерживаемый снимок и не перекомпилирует его по текущему каталогу.

`workflow:explain` показывает expression slots, TypeScript environment и зависимости. `workflow:eval` принимает JavaScript expression и fixture scope; он не запускает workflow и не вызывает Tools.

Для `workflow:eval --steps` timestamp задаётся envelope: `{"draft":{"$output":{},"$runtime":{"finishedAt":"2026-09-16T03:59:47.516Z"}}}`. `$runtime` проходит ту же Zod-схему, что и runtime; отсутствие `$runtime` даёт `finishedAt: null`. Это данные фикстуры, а не свидетельство реального выполнения. В `review-plan` поле `reviewedAt` берётся из завершения независимого reviewer step; `plan.approval.decidedAt` — из завершения цикла планирования с окончательным решением.
