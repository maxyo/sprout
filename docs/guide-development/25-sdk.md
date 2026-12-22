# 25. SDK

`@sprout/sdk` — публичная граница между хостом и пакетами. Этот раздел про то, **как хост его потребляет**; полный контракт для автора пакета — в [`packages/sdk/README.md`](../../packages/sdk/README.md), который уезжает в npm вместе с пакетом.

## Точки входа

Экспорты SDK заданы в `packages/sdk/package.json`. Основные программные точки входа:

| Subpath | Что |
|---|---|
| `.` | общий барьер; **не** экспортирует `z` |
| `./package` | всё пакетное: декораторы, `define*`, `provideSprout*`, контексты, ошибки. **Единственное место, откуда реэкспортируется `z`** |
| `./tools` | декоратор `Tool`, метаданные, контексты вызова, редакция |
| `./integrations` | контракты подключений, типы авторизации, коды ошибок выбора |
| `./storages` | контракты операций с рабочими копиями и их лимиты |
| `./entities` | декларации памяти, зарезервированные имена свойств |
| `./extensions` | манифест внешнего модуля (data-only) |
| `./version`, `./compatibility`, `./version-range` | версии и собственная реализация semver-диапазонов |
| `./package.json` | метаданные npm-пакета; не модуль из `src/` |

Практическое следствие: пакет пишет `import {Tool} from '@sprout/sdk'` и `import {SproutPackage, z, provideSprout*} from '@sprout/sdk/package'`.

**Асимметрия, о которую легко споткнуться:** `provideSproutAgentDirectory` доступен только через `@sprout/sdk/package` и не реэкспортируется из корня — в отличие от `provideSproutWorkflowDirectory`.

## Декораторы

| Декоратор | Цель | Ключевое |
|---|---|---|
| `@Tool` | метод | единственный способ объявить вызываемую возможность; `approval` в пакетном `@Tool` **запрещён** — используйте `approvalFloor` и необязательный `resolveApproval` |
| `@SproutPackage` | класс модуля | метаданные вешаются как non-configurable свойство; `contribution` и `runtimeProvider` объявляются только вместе |
| `@PackageIntegration` | класс коннектора | сам вешает `@SproutDescriptorProvider` и сканирует прототип на методы коннектора |
| `@Webhook` | метод | получает сырые заголовки и тело |
| `@Trigger` | метод | возвращает ключ идемпотентности |
| `@SproutInputValidatorDescriptor` | метод | семантический валидатор входа workflow |

`@Tool` пишет метаданные через `Reflect.defineMetadata`, поэтому **`reflect-metadata` должен быть импортирован раньше** — в пакетах это первая строка `src/main.ts`.

## Контексты вызова

```ts
SproutToolContext = SproutAgentToolContext | SproutWorkflowToolContext
```

Различаются полем `origin`: у агента — его имя, у workflow — координаты запуска и шага (`runId`, `stepId`, `stepAttemptId`, `catalogSnapshotId`). Один обработчик обслуживает обе поверхности и различает их по `origin`.

Изменяющий обработчик получает `SproutMutationToolContext` с блоком `action`: `idempotencyKey`, `actionSetId`, `actionId`, `approvalLevel`. Ключ идемпотентности следует передавать во внешнюю систему, если она это поддерживает.

Пакетный mutation tool может объявить `resolveApproval(input, context): 'none' | 'normal' | 'critical' | Promise<...>`. `input` уже разобран точной Zod-схемой; `context: SproutToolContext` содержит доверенную выбранную интеграцию и её конфигурацию. Resolver должен быть детерминированным, без сетевых запросов и побочных эффектов: он вызывается до подтверждения и повторно перед исполнением. Исключение, некорректный результат или повышение уровня после подтверждения запрещают вызов обработчика. Статический `approvalFloor` остаётся обязательным и не может быть понижен resolver-ом. Read tools не принимают resolver; host-owned tools используют прежний `approval`.

Resolver входит в immutable handler digest и восстанавливается вместе с точным пакетом; старые пакеты без resolver сохраняют прежний digest. В workflow вычисленный уровень входит в digest durable action set, а интеграция берётся из закреплённых credential bindings. Прямой MCP использует тот же resolver через центральную approval-политику. Для `inherited` запусков вычисленный ненулевой уровень требует отдельного exact action approval: текущая launch-аттестация не фиксирует результат resolver-а по материализованному запросу. Подробнее — [22-approvals](22-approvals.md).

Доступ к возможностям хоста — только через `context.host.invoke(...)`, и только к тем, что пакет объявил в `provideSproutHostCapabilities([...])`.

## Контракты

`defineContract(id, schema)` возвращает **ту же** схему, поэтому экспортируемый символ одновременно является контрактом и обычным Zod-значением. Каталогов-списков нет: `getSchemas(...namespaces)` собирает объявления из barrel'а пакета.

Идентификатор обязан быть абсолютным (`scheme://...`) и **не должен содержать версию** — версионирование несёт дайджест схемы.

`defineEntity` также принимает `memoryGuidance: {write, recall, update}` — три
массива ограниченных по размеру правил для модели — и `contextSubject: {fields, labels?}`
для распознавания предмета беседы по строковым полям записи. SDK валидирует их
через `EntityMemoryGuidanceSchema` и `EntityContextSubjectSchema`; хост проверяет
поля по схеме сущности. Метаданные публикуются вместе с определением и входят в
дайджест контракта памяти. Правила применения — в [разделе памяти](18-memory.md).

## Проверка совместимости при загрузке

Хост не доверяет пакету на слово. Что сверяется (подробности — [24](24-packages.md) и [12](12-workflow-catalog.md)):

- `packageJson.name` = спецификатор импорта = `metadata.name`, то же для версии;
- модуль экспортирует ровно `SproutPackageModule`, и это тот же объект класса;
- `satisfiesVersionRange(SDK_PACKAGE_VERSION, declaration.sdkRange)`;
- `satisfiesVersionRange(WORKFLOW_ENGINE_VERSION, declaration.engineRange)`;
- диапазоны межпакетных зависимостей, запрет двух версий одного пакета;
- совпадение статической контрибуции с живой по дайджестам.

## Пример внешнего модуля

[`packages/sdk/examples/custom-repository/`](../../packages/sdk/examples/custom-repository/) — живой пример потребления SDK извне. `external-module.ts` реально компилируется и требуется тестом `test/features/external-modules/sdk-package.test.ts`: тест создаёт временный проект с симлинком на SDK, проверяет TypeScript-компиляцию и загрузку выбранных экспортов через CommonJS. Это проверка потребления контракта, а не полный тест установки из npm.

В сборку SDK пример не попадает (`exclude` в tsconfig), но входит в tarball как исходник.
