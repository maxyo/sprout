# 12. Каталог: сборка и публикация

Каталог связывает установленные пакеты в согласованный набор workflow, контрактов, инструментов и интеграций. Bootstrap собирает и проверяет его до публикации. Ошибка одного пакета не должна оставлять читателям частично обновлённый набор возможностей.

## Кто оркестрирует

[`catalog/workflow-catalog-bootstrap.service.ts`](../../src/features/workflows/catalog/workflow-catalog-bootstrap.service.ts), метод `onApplicationBootstrap()`. Последовательность:

```
loadWorkflowPackage(...)                для каждого установленного пакета
assertInstalledPackageMetadata          метаданные совпадают с импортированным модулем
bindInstalledPackage                    сопоставление artifact- и live-хендлеров
materializePackageModules  ×2           artifact и живой Nest-граф
assertInstalledContributionsMatchArtifacts
assertPackageDependencyRanges
buildWorkflowCatalog(...)               компиляция DSL, контракты, агенты
assertCatalogIntegrationsBound
packageBridge.preflight()
packageRuntime.publishPrepared(...)     atomic swap
```

## Discovery пакета

[`catalog/workflow-package-discovery.ts`](../../src/features/workflows/catalog/workflow-package-discovery.ts). Что делает и, главное, что запрещает:

- запрещает legacy `manifest.json` где угодно в пакете;
- разбирает transport из `package.json`: `main` обязан быть ровно `./dist/main.cjs`, `type` не `module`, `peerDependencies['@sprout/sdk']` обязателен;
- **инвентаризует все файлы пакета с SHA-256**;
- перечитывает `package.json` и `dist/main.cjs` и сверяет дайджест — если файл изменился между чтениями, это ошибка «changed while being read»;
- исполняет CJS через `executeVerifiedPackageCommonJs` и принимает **только** экспорт `SproutPackageModule`.

Затем обход `workflows/` рекурсивно ищет файлы с именем ровно `workflow.yaml`.

## Двойная материализация

Ключевая идея загрузки: контрибуция пакета собирается **дважды**.

1. **Artifact** — статически, из классов-провайдеров. Это «чертёж восстановления»: то, что можно узнать о пакете, не поднимая Nest.
2. **Live** — из реальных singleton-инстансов, созданных Nest-модулями пакета.

`assertInstalledContributionsMatchArtifacts` сравнивает `artifactDigest`, `descriptorDigest`, `handlerDigest` и общий `activationDigest`. Расхождение означает, что живой граф отдал не то, что обещал чертёж, — и старт падает.

Зачем: при восстановлении запуска после рестарта нужно понять, что именно исполнялось, не полагаясь на текущий живой обработчик. Artifact даёт эту опору.

Сопоставление хендлеров — `pairInstalledPackageContributionHandlers` в `catalog/package-module-loader.ts`: лишний, недостающий или переиспользованный обработчик даёт `PackageModuleLoadError`.

## Компиляция DSL

`catalog/workflow-catalog-builder.ts` разбирает и компилирует определения. Ошибки `WorkflowCatalogBuildErrorCode` помогают автору найти нарушенный контракт:

`duplicate_workflow`, `workflow_compilation_failed`, `missing_contract`, `undeclared_contract_dependency`, `inline_contract_scope_violation`, `missing_child_workflow`, `child_workflow_cycle`, `concurrent_suspending_foreach`, `agent_output_schema_optional_property`, `agent_session_fork_mismatch`, `agent_runtime_mounts_invalid`, `missing_integration`, `integration_alias_binding_invalid`, `zod_environment_unavailable` и другие.

Что происходит внутри: разбор YAML по Zod-схеме DSL, разворачивание встроенных тел дочерних workflow в отдельные внутренние определения, **резолв схемных ссылок на Tool** (`sprout://tools/<id>/input|output`, см. [10](10-workflow-dsl.md#4-contracts)) — через тот же lookup дескриптора, что и `tool:`-шаг, поэтому surface инструмента и dependency closure компилируемого пакета действуют без исключений, синтез живой Zod из встроенных JSON-схем, построение типового окружения JavaScript, проверка каждого статически представимого выражения, сборка графа и его дайджеста.

Контракты, которыми владеет движок (`sprout://contracts/mutation-report`, контракты storage- и memory-инструментов), видны на всех этих слоях: они попадают в карту контрактов валидатора схем пакета, в типовое окружение каталога и в `engineContracts` воркфлоу — последнее и делает `$ref` на них разрешимым в замыкании контрактов запуска. Пакет не может объявить контракт с таким id, как и что-либо под `sprout://tools/`.

Справочник самого языка — [10](10-workflow-dsl.md), контракт выражений — [11](11-workflow-expressions.md).

## Publication fence

[`catalog/package-runtime-registry.service.ts`](../../src/features/workflows/catalog/package-runtime-registry.service.ts), метод `publishPrepared`:

```
publishing = true
result = await publishCatalog()     // WorkflowCatalogRegistryService.activate(...)
this.active = prepared.registries   // ← swap
this.activeEpoch += 1
publishing = false
commitActiveSnapshot?.(...)
```

Пока флаг `publishing` поднят, `prepare()`, `restorePersisted()` и `activatePrepared()` бросают `PackageRuntimeResolutionError`, а **все читатели проходят через `assertStablePublication()`** и падают, если чтение попало в окно публикации.

`WorkflowCatalogRegistryService.activate()` собирает целиком новый замороженный объект каталога и присваивает его одним присваиванием. Идентификатор снимка всегда `'live'`, а `catalogSnapshotHash` считается как `stableSha256({catalog, policies, modules, sourceConfigDigest})`.

Смысл: **каталог никогда не бывает наполовину новым**. Читатель либо видит прежний целиком, либо новый целиком, либо получает явный отказ.

## Политики пакетов

Runtime-политика адресуется тройкой `{packageName, packageVersion, contentDigest}`, где дайджест — SHA-256 инвентаря. Политика в конфигурации, которая не нашла своего пакета, **роняет старт** — иначе опечатка в имени тихо снимала бы ограничение.

## Валидация вне рантайма

Тот же конвейер доступен из CLI:

```bash
npm run workflow:validate
```

[`workflow-package-catalog-validator.ts`](../../src/features/workflows/workflow-package-catalog-validator.ts) обходит `./packages` (флаг `--root`), пропускает `@sprout/sdk`, грузит каждый пакет, материализует модули, строит каталог, проверяет совместимость с версией движка (`assertEngineCompatibility`) и объявления памяти (`assertMemoryGraphDefinitions`). Печатает сводку и хеш каталога.

Запрет симлинков на директории и путей вне корня — часть валидатора, а не деталь реализации.
