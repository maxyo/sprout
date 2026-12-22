# 24. Архитектура пакетов

Пакет Sprout — заранее собранный npm-пакет с NestJS-модулем в качестве точки входа. `package.json` описывает поставку и зависимости, а экспортированный `SproutPackageModule` — возможности, которые появятся в сервисе. Отдельного `manifest.json` нет.

Пакетный код исполняется в процессе хоста и считается доверенным. Дескрипторы и политики ограничивают штатные вызовы, но не превращают произвольный TypeScript пакета в изолированную среду.

## Package layout

```text
package.json
tsconfig.build.json
src/
  main.ts
  contracts/
    index.ts
  domain/
  tools/
  integrations/
workflows/
  **/workflow.yaml
agents/
  *.yaml
  *.md
test/
  **/*.test.ts
dist/
```

| Часть | Ответственность |
|---|---|
| `workflows/` | Исходники DSL v3. Каталог компилирует их в неизменяемые графы. |
| `agents/` | Необязательные пакетные агенты. Имя включает пакет, например `@sprout/jira/jira-master`. |
| `src/contracts/` | Схемы, константы и публичные типы. `index.ts` реэкспортирует их без импорта реализации. |
| `src/domain/` | Чистая предметная логика. |
| `src/tools/`, `src/integrations/` | Nest-модули, сервисы, клиенты и адаптеры внешних систем. |
| `src/main.ts` | Точный экспорт `SproutPackageModule`, метаданные и граф модулей. |
| `dist/` | Результат сборки для загрузки и npm pack; не коммитится. |

Пакет может содержать только workflow. Например, `@sprout/analysis` собирает процесс из возможностей зависимостей и не объявляет собственных инструментов или интеграций. Публичный `task-analysis` собран из чужих возможностей: источники читает через `fetch_confluence_planning_documents`, `get_jira_issue` и дочерний `research-repository`; интервьюирует шагом `dialog`; публикует через `publish_task_analysis_page` (первая публикация `approval: inherited`, ревизии — обычные карточки внутри persisted-раунда); передаёт план одним действием `create_jira_work_breakdown` из `@sprout/jira` (`approval: inherited`: подтверждением служит явный ответ «да» в треде), затем `jira-plan-task` и `jira-develop` — последний только по задачам без зависимостей. Раунд правок — inline-тело `repeat`, поэтому его состояние типизировано без отдельного контракта пакета. Отказ публикации ревизии (`confluence.page_version_conflict`), перерисовки схем или неполный ответ ревизора не роняют run: раунд оставляет план прежним, сохраняет неприменённый фидбек в `pendingFeedback` и пишет в тред причину; следующий раунд перечитывает версию страницы (`get_confluence_page`) и публикует поверх неё. Отказ карточки подтверждения ревизии по-прежнему завершает run: `onFailure: return` не перехватывает категорию `approval`. Workflow `task-analysis-diagrams` выбирает схемы под задачу и рисует каждую своим workflow-local агентом, а каталог видов схем, контракты `task-analysis-diagram-*` и детерминированные проверки (`plan_task_analysis_diagrams`, `check_task_analysis_diagram`) приходят из `@sprout/core`, проверка рендера (`validate_mermaid_diagrams`) — из `@sprout/confluence`. Инструктаж агента workflow-local лежит в `identity.task` его YAML: discovery локальных агентов читает только `*.yaml`, поэтому соседний `.md` не загружался бы. Сборщик всё равно требует `src/contracts/index.ts`; он может быть пустым. Объявленный каталог workflow должен существовать и содержать определения.

Транспортные пути фиксированы: `./dist/main.cjs` и `./dist/main.d.ts`. Пакет задаёт npm-имя, версию, зависимости, публикуемые файлы и команды `clean`, `typecheck`, `build`, `prepack`, `pack:check`. Рантайм загружает CommonJS; установка зависимостей и компиляция выполняются до него.

## Authoritative module declaration

Корневой модуль объединяет контракты, инструменты и каталог workflow. Пример ниже показывает регистрацию; схемы и `ExampleReadService`/`ExampleWriteService` должны быть реализованы в пакете. Полностью собранный пример — в [практическом руководстве](../guide/17-tutorial.md).

```ts
import 'reflect-metadata';
import {Injectable, Module} from '@nestjs/common';
import {
  Tool,
  type SproutMutationToolContext,
  type SproutToolContext,
} from '@sprout/sdk';
import {SproutPackage, getSchemas, provideSproutContracts, provideSproutWorkflowDirectory} from '@sprout/sdk/package';
import * as contracts from './contracts';
import {
  ReadExampleInputSchema,
  ReadExampleOutputSchema,
  PublishExampleInputSchema,
  PublishExampleOutputSchema,
} from './contracts';
import {ExampleReadService, ExampleWriteService} from './domain/example-services';

@Injectable()
class PackageTools {
  @Tool({
    name: 'read_example',
    description: 'Read an example.',
    input: ReadExampleInputSchema,
    output: ReadExampleOutputSchema,
    effect: 'read',
    idempotent: true,
    surfaces: ['agent', 'workflow'],
  })
  read(input: unknown, context: SproutToolContext) {
    return this.readService.read(input, context);
  }

  @Tool({
    name: 'publish_example',
    description: 'Publish an example.',
    input: PublishExampleInputSchema,
    output: PublishExampleOutputSchema,
    effect: 'mutation',
    idempotent: true,
    approvalFloor: 'normal',
    surfaces: ['workflow'],
  })
  publish(input: unknown, context: SproutMutationToolContext) {
    return this.writeService.publish(input, context.action.idempotencyKey);
  }

  constructor(
    private readonly readService: ExampleReadService,
    private readonly writeService: ExampleWriteService,
  ) {}
}

@Module({
  providers: [PackageTools, ExampleReadService, ExampleWriteService],
})
class PackageToolsModule {}

@SproutPackage({
  metadata: {
    apiVersion: 1,
    name: '@sprout/example',
    version: '1.0.0',
    engineRange: '^5.0.0',
    sdkRange: '^1.0.0',
    dependencies: [],
    workflows: {directory: 'workflows'},
  },
})
@Module({
  imports: [PackageToolsModule],
  providers: [provideSproutContracts(getSchemas(contracts)), provideSproutWorkflowDirectory('workflows')],
})
export class SproutPackageModule {}
```

Имя и версия модуля должны совпадать с `package.json`. Метаданные и провайдер каталога workflow также должны указывать одну директорию. Диапазоны зависимостей и SDK сопоставляются с npm-метаданными; `engineRange` задаёт поддерживаемую версию движка.

Пакет `@sprout/scm` использует сохранённые метаданные `steps.<id>.runtime.finishedAt` и поэтому требует `engineRange: '^5.1.0'`. Остальные встроенные workflow-пакеты пока используют `^5.0.0`.

SDK собирает описание возможностей дважды: из декораторов классов и из реальных singleton-экземпляров Nest. Дескрипторы, схемы и принадлежность обработчиков должны совпасть. Подробнее — [сборка каталога](12-workflow-catalog.md).

`@Tool`, `@Webhook` и `@Trigger` относятся к методам. `@PackageIntegration` отмечает сервис, реализующий `SproutIntegrationConnector<TConfig, TCredential>`. Value providers регистрируют контракты, сущности и связи памяти, схемы вызовов, директории и требуемые возможности хоста.

`defineEntity` и `defineRelation` декларативны и не имеют исполняемого обработчика. Сущность может содержать встроенную Zod-схему или ссылку на зарегистрированный контракт. См. [память](18-memory.md).

## One callable: Tool

Операция пакета имеет один дескриптор `SproutTool`. Поле `name` декоратора сохраняется как точный `id`. Для потребителей без Nest-декораторов существуют `SproutToolDefinition` и `defineTool`.

| Поле | Требование |
|---|---|
| Вход и выход | По одной точной схеме или ссылке на контракт для каждой границы |
| `effect` | `read` или `mutation` |
| `idempotent` | Явное булево значение, соответствующее поведению операции |
| `surfaces` | Непустой набор из `agent`, `workflow` |
| `approvalFloor` | Обязательно для изменения: `none`, `normal`, `critical`; запрещено для чтения |
| `integrationIds`, `visibility`, `redaction`, `audit`, `annotations` | Дополнительные требования и свойства того же дескриптора |

В пакетах этого репозитория схемы передаются непосредственно из `defineContract`; линтер не допускает повторного объявления id строкой на месте `inputContractId`/`outputContractId`.

Один обработчик обслуживает обе поверхности. `SproutToolContext.origin` различает `AgentToolOrigin` и `WorkflowToolOrigin`: реальное имя агента либо координаты запуска и шага. Контекст также содержит сигнал отмены, пользователя, снимок пакета, привязки интеграций и диспетчер возможностей хоста.

Изменяющий обработчик получает `SproutMutationToolContext`. Если провайдер поддерживает ключ идемпотентности, передавайте `context.action.idempotencyKey`. Для изменяющего шага workflow хост управляет журналом, подтверждением, арендой и сверкой неизвестного исхода. Эти поля не описываются вручную в YAML. Отдельный вызов инструмента агентом проходит свой MCP-путь; его нельзя автоматически считать долговечным шагом workflow.

Регистрация не выдаёт доступ. Агенту нужны поверхность `agent`, подходящая видимость и точное имя в `tools`; workflow — поверхность `workflow` и разрешённая видимость. Неизвестный или дублирующийся идентификатор отклоняет кандидат каталога.

В DSL вызов записывается как `tool` и `with`. Успешный результат доступен в `steps.<id>.output`; ссылки на него создают зависимость. Компилятор проверяет вход по контракту инструмента.

### Контракты инструмента

При выполнении `contractRef` разрешается в пределах транзитивных зависимостей пакета из закреплённого снимка артефактов. Отсутствующая зависимость даёт отказ до вызова обработчика; активный каталог не подставляется вместо неё.

Во встроенной JSON Schema можно ссылаться на схемы инструмента:

```yaml
$ref: sprout://tools/<tool_id>/output
```

Ссылка на весь input/output сохраняет связь с живым контрактом дескриптора. Фрагмент `#/properties/<name>` материализует выбранную часть схемы. В обоих случаях инструмент должен быть доступен данному пакету как workflow-инструмент; применяются те же границы зависимостей, что и к `tool:`.

Разрешены ссылки на контракты движка, включая `sprout://contracts/mutation-report`. Пакет не может объявить собственный контракт с зарезервированным id движка или под `sprout://tools/`. Подробности — [контракты DSL](10-workflow-dsl.md#4-contracts).

## Build, import, and activation

Отдельный пакет можно собрать и проверить независимо:

```bash
npm run build -w @sprout/core
npm run pack:check -w @sprout/core
```

Общие команды собирают SDK и пакеты в порядке зависимостей:

```bash
npm run workflow:packages:build
npm run workflow:packages:check
```

Проверка сравнивает артефакты побайтово и проверяет состав `npm pack --dry-run`. Приложение импортирует публичные `SproutPackageModule`; `InstalledSproutPackageRegistry` обходит их метаданные и провайдеров. Дублирование владельца, неразрешённый или transient-провайдер и конфликт идентичностей дают отказ.

Активные пакеты задаются массивом npm-имён в `sprout/packages.enabled` (переменная окружения `PACKAGES_ENABLED` содержит JSON-массив). Например: `["@sprout/core", "@sprout/database", "@sprout/rabbitmq"]`. Этот список заменяет набор пакетов целиком; `[]` отключает все пакеты. Без ключа сохраняется автоматическая загрузка production-зависимостей `@sprout/*`, кроме SDK. Для стороннего пакета укажите его npm-имя явно.

Пакет должен быть установлен в образ приложения. Загрузчик не скачивает код при старте и не принимает URL, пути или версии вместо имён. Он импортирует публичный `SproutPackageModule` каждого выбранного пакета до сборки NestJS-графа; ошибка разрешения, дубликат или несовместимый контракт останавливают запуск. Изменение списка требует перезапуска сервиса, но не правки TypeScript. Совместимость зависимостей выбранных пакетов проверяется при построении каталога.

После изменения загрузчика запускайте `test/features/integrations/configured-sprout-packages.test.ts` и `test/features/integrations/installed-sprout-packages.module.test.ts`: они проверяют конфигурацию, сборку NestJS-графа и доступность пакетов и агентов. Одна сборка каталога из `packages/` не проверяет runtime-загрузку.

Discovery сначала инвентаризует пакет, затем исполняет проверенный entrypoint и сопоставляет его с `package.json`. Каталог публикует согласованный набор контрактов, валидаторов, интеграций, инструментов, вебхуков, триггеров, агентов и графов. Текущий формат — compiled graph v8, движок `5.1.0`; версия JavaScript programs — 1.

Снимок хранит точные дайджесты артефакта, дескриптора, обработчика и схемы. Восстановление не должно подменять прежний обработчик текущим. Механизм публикации описан в [главе о каталоге](12-workflow-catalog.md#publication-fence).

## Host boundary

Пакету принадлежат клиент провайдера, конфигурационные схемы, авторизация, инструменты и нормализация событий. Хосту — записи подключений и шифрование, общая маршрутизация OAuth и вебхуков, журнал действий, подтверждения, восстановление, MCP и рабочие копии.

Внешний I/O по штатному контракту проходит через `context.host.invoke`, в том числе `integration.http`. Так сохраняется точная привязка подключения, обработка credentials, аудит и сетевая политика. В дескрипторы и исходники workflow секреты не входят.

Источники на диске должны находиться под разрешёнными корнями. Удалённые npm/Git-источники требуют неизменяемой идентичности и проверяемого происхождения. Пакеты остаются доверенным кодом процесса.

Семейство `storage_*` принадлежит движку; отдельного пакета `@sprout/storage` нет. Его изменяющие шаги используют тот же журнал и проверки, что и изменения пакетных инструментов. См. [рабочие копии](14-workflow-storages.md).
