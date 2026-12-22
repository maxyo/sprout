# 17. Сквозной пример

Соберём `release-digest`: workflow принимает changelog, разбирает строки инструментом и просит агента написать короткое резюме. Результат — объект `{summary, entryCount}`. На этом примере видно, какую работу удобно выполнить обычным кодом, а какую поручить модели.

Пример рассчитан на checkout Sprout с установленными зависимостями и собранным SDK. Для проверки каталога внешние доступы не нужны. Для вызова агента нужен настроенный сервис и подходящий API-ключ LLM; для запуска из чата — канал. GitLab, Jira и другие интеграции не используются.

Все пути ниже отсчитываются от корня репозитория. Первые четыре шага собирают пакет; затем добавим workflow, агента и проверку сценария. Блоки об ошибках объясняют, какое правило защищает компилятор.

---

## Шаг 1. Скелет пакета

```
packages/example/
  package.json
  tsconfig.build.json
  src/
    main.ts
    example-contracts.module.ts
    example-tools.module.ts
    contracts/
      index.ts
    tools/
  workflows/
```

`packages/example/package.json` — возьмите шаблон из [15 — Скелет](15-authoring-package.md#скелет), заменив имя на `@sprout/example`.

`packages/example/tsconfig.build.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Node16",
    "moduleResolution": "Node16",
    "rootDir": "src",
    "outDir": "dist",
    "declaration": true,
    "declarationMap": false,
    "sourceMap": false,
    "strict": true,
    "useDefineForClassFields": false,
    "esModuleInterop": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
```

Конфигурация включает только исходники пакета. Корневой `tsconfig.json` не наследуется: его пути и `rootDir` относятся к самому сервису.

`packages/example/src/main.ts` — окончательная точка входа. Два импортируемых модуля создадим в следующих шагах:

```ts
import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {SproutPackage, provideSproutWorkflowDirectory} from '@sprout/sdk/package';
import {ExampleContractsModule} from './example-contracts.module';
import {ExampleToolsModule} from './example-tools.module';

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
    imports: [ExampleContractsModule, ExampleToolsModule],
    providers: [provideSproutWorkflowDirectory('workflows')],
})
export class SproutPackageModule {}
```

> **Что сломается, если** назвать класс иначе или забыть его экспортировать: загрузка пакета не найдёт точку входа, и каталог не соберётся. Имя `SproutPackageModule` фиксировано.

---

## Шаг 2. Контракты

`packages/example/src/contracts/release-digest.ts`:

```ts
import {defineContract, z} from '@sprout/sdk/package';

export const ChangelogEntrySchema = defineContract(
    'sprout://contracts/example-changelog-entry',
    z.object({
        type: z.string().trim().min(1).max(32)
            .describe('Вид изменения: fix, feat, chore и подобные.'),
        scope: z.string().trim().max(64)
            .describe('Затронутая часть системы; пустая строка, если не указана.'),
        summary: z.string().trim().min(1).max(512)
            .describe('Однострочное описание изменения из исходного текста.'),
    }).strict(),
);

export const ReleaseDigestInputSchema = defineContract(
    'sprout://contracts/example-release-digest-input',
    z.object({
        changelog: z.string().trim().min(1).max(65_536)
            .describe('Сырой текст changelog, по одной записи на строку.'),
    }).strict(),
);

export const ReleaseDigestOutputSchema = defineContract(
    'sprout://contracts/example-release-digest-output',
    z.object({
        summary: z.string().trim()
            .describe('Человеческое резюме релиза; пустая строка, если записей не было.'),
        entryCount: z.number()
            .describe('Сколько записей удалось разобрать.'),
    }).strict(),
);
```

Обратите внимание на `entryCount`: здесь именно `z.number()`, без `.int().nonnegative()`.

Заманчиво написать `z.number().int().nonnegative()` — счётчик же не бывает отрицательным. Но это поле мы будем заполнять выражением, и компилятор откажет:

```
compatibility with constrained consumer schema cannot be proven
(producer=number, consumer={"maximum":9007199254740991,"minimum":0})
```

В этом примере тип результата выражения не доказывает диапазон потребителя. Поэтому оставляем `z.number()` на данной границе. Это ограничение проверки совместимости, а не общий запрет числовых ограничений: если диапазон важен для контракта, задайте и проверьте его в источнике данных или отдельной проверке, которую поддерживает движок.

`packages/example/src/contracts/index.ts`:

```ts
export * from './release-digest';
```

Зарегистрируйте схемы в `packages/example/src/example-contracts.module.ts`:

```ts
import {Module} from '@nestjs/common';
import {getSchemas, provideSproutContracts} from '@sprout/sdk/package';
import * as contracts from './contracts';

@Module({
    providers: [provideSproutContracts(getSchemas(contracts))],
})
export class ExampleContractsModule {}
```

Объявлены три зарегистрированных контракта: запись changelog, вход workflow и выход workflow. `z` берётся из SDK; отдельную зависимость `zod` добавлять не требуется.

> **Что сломается, если** убрать `.describe()` у поля: `npm run workflow:schema-descriptions:audit` пожалуется на отсутствие описания. В строгом режиме это ошибка, а не предупреждение — и это правильно, потому что описания читает модель.

---

## Шаг 3. Свой инструмент

`packages/example/src/tools/example-tools.ts`:

```ts
import {Injectable} from '@nestjs/common';
import {Tool, type SproutToolContext} from '@sprout/sdk';
import {z} from '@sprout/sdk/package';
import {ChangelogEntrySchema, ReleaseDigestInputSchema} from '../contracts';

const ParseOutputSchema = z.object({
    entries: z.array(ChangelogEntrySchema).max(500)
        .describe('Разобранные записи changelog в порядке появления.'),
}).strict();

const LINE = /^(\w+)(?:\(([^)]*)\))?:\s*(.+)$/u;

@Injectable()
export class ExampleTools {
    @Tool({
        name: 'parse_changelog',
        description: 'Разбирает текст changelog на типизированные записи.',
        input: ReleaseDigestInputSchema,
        output: ParseOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
    })
    parseChangelog(rawInput: unknown, _context: SproutToolContext): unknown {
        const {changelog} = ReleaseDigestInputSchema.parse(rawInput);
        const entries = changelog
            .split('\n')
            .map((line) => LINE.exec(line.trim()))
            .filter((match): match is RegExpExecArray => match !== null)
            .map((match) => ({
                type: match[1],
                scope: match[2] ?? '',
                summary: match[3],
            }));
        return ParseOutputSchema.parse({entries});
    }
}
```

Создайте `packages/example/src/example-tools.module.ts`:

```ts
import {Module} from '@nestjs/common';
import {ExampleTools} from './tools/example-tools';

@Module({
    providers: [ExampleTools],
})
export class ExampleToolsModule {}
```

Этот модуль уже импортирован в показанном `src/main.ts`. Парсер принимает строки формы `type(scope): текст` или `type: текст`; остальные строки пропускает. Это упрощённый формат учебного changelog, поэтому произвольный Markdown changelog он не разбирает.

> **Что сломается, если** добавить к читающему инструменту `approvalFloor: 'normal'`: сборка каталога откажет — уровень подтверждения бывает только у изменяющих инструментов. И наоборот, изменяющий инструмент **обязан** его объявить.

---

## Шаг 4. Установка пакета

```jsonc
// корневой package.json, в dependencies
"@sprout/example": "^1.0.0"
```

```ts
// src/features/integrations/packages/installed-sprout-packages.module.ts
import {SproutPackageModule as ExampleSproutPackageModule} from '@sprout/example';

const INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE = Object.freeze([
    // ... существующие
    resolveInstalledSproutPackageImport('@sprout/example', ExampleSproutPackageModule),
] as const);
```

```bash
npm install
npm run workflow:packages:build
```

Сборка проверяет пакет и TypeScript. Каталог `workflows` пока пуст — это допустимо. На следующем шаге добавим первое определение и проверим его через `workflow:validate`.

---

## Шаг 5. Минимальный workflow

`packages/example/workflows/release-digest/workflow.yaml`:

```yaml
dslVersion: 3
name: release-digest
description: Превращает сырой changelog в короткое резюме релиза.
goal: Дать команде понятный текст о том, что вошло в релиз.
inputSchema: sprout://contracts/example-release-digest-input
outputSchema: sprout://contracts/example-release-digest-output
steps:
  parse:
    tool: parse_changelog
    with:
      changelog: ${inputs.changelog}
returns:
  summary: ""
  entryCount: ${steps.parse.output.entries.size()}
```

```bash
npm run workflow:validate
```

**Теперь сломайте это специально.** Замените `inputSchema` на встроенную схему без `additionalProperties`:

```yaml
inputSchema:
  type: object
  required: [changelog]
  properties:
    changelog:
      type: string
      description: Сырой текст changelog.
```

Проверка откажет:

```
Contract "sprout://inline-contracts/e202b8c1…" at "/":
object schemas must declare additionalProperties explicitly
(use false for a closed contract)
```

DSL требует явно выбрать, допускает ли объект дополнительные поля. Без этого решения схема отвергается ещё при валидации каталога. Верните `additionalProperties: false` — или, как здесь, ссылку на зарегистрированный контракт.

> **Что сломается, если** написать `entryCount: ${steps.parse.output.entries.size() / 2}` в расчёте на целое: число в workflow одно — JSON-число, и деление даёт дробный результат. Целое требуется только там, где позиция по смыслу целая: индекс коллекции и лимиты вроде `take(n)`.

---

## Шаг 6. Агент

`packages/example/workflows/release-digest/agents/digest-writer.yaml`:

```yaml
name: digest-writer
identity:
  description: Пишет короткое человеческое резюме по записям changelog.
  task: |
    Ты пишешь резюме релиза для команды разработки.

    На входе — разобранные записи changelog. Напиши 2–4 предложения:
    что изменилось для пользователя, что важно знать при обновлении.

    Правила:
    - опирайся только на переданные записи, ничего не додумывай;
    - верни результат в поле text;
    - если записей нет, верни пустую строку в text;
    - не перечисляй записи подряд — обобщай.
llm:
  profile: fast
runtime:
  mode: direct
tools: []
delegation:
  delegable: false
```

Подключаем агента и добавляем шаг:

```yaml
agents:
  include:
    - ./agents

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
          description: Резюме релиза; пустая строка, если записей не было.
    with:
      entries: ${steps.parse.output.entries}

returns:
  summary: ${steps.summary.output.text}
  entryCount: ${steps.parse.output.entries.size()}
```

> **Что сломается, если** объявить в выходной схеме агента необязательное свойство — например, убрать `text` из `required`: сборка откажет с `property ... is not required`. У схем, которые заполняет модель, обязательны все свойства на всех уровнях; отсутствие значения выражается явным `null` или пустой строкой.

---

## Шаг 7. Условие и таблица выбора

Если changelog не содержит ни одной распознанной записи, звать модель незачем. Добавим условие — и сразу столкнёмся с главной особенностью пропущенных шагов.

```yaml
  summary:
    agent: digest-writer
    when: ${steps.parse.output.entries.size() > 0}
    outputSchema:
      type: object
      additionalProperties: false
      required: [text]
      properties:
        text:
          type: string
          description: Резюме релиза; пустая строка, если записей не было.
    with:
      entries: ${steps.parse.output.entries}

returns:
  summary:
    select:
      - when: ${has(steps.summary.output) && steps.summary.output != null}
        value: ${steps.summary.output.text}
      - value: ""
  entryCount: ${steps.parse.output.entries.size()}
```

Пропущенный шаг **никуда не девается**: он завершается с `output: null`. Поэтому читать `steps.summary.output.text` напрямую нельзя — на пустом changelog это упадёт.

Таблица `select` решает это явно: строки проверяются по порядку, побеждает первая истинная, и ровно одна безусловная строка стоит последней как гарантированный ответ.

> **Что сломается, если** убрать последнюю безусловную строку: сборка откажет с `select requires exactly one unconditional row`. Таблица обязана иметь ответ на все случаи.

---

## Шаг 8. `assistantGuide`

Опишите, для какой просьбы подходит workflow. Этот блок помогает ассистенту сопоставить запрос с нужным процессом; сам по себе он не гарантирует выбор моделью.

```yaml
assistantGuide:
  summary: >-
    Читает сырой текст changelog и возвращает короткое резюме релиза
    для сообщения команде.
  useWhen:
    - Пользователь просит пересказать, что вошло в релиз.
    - Нужно превратить changelog в понятный текст для рассылки.
  doNotUseWhen:
    - Пользователь просит выпустить релиз, а не описать его.
    - Нужен полный список изменений, а не обобщение.
  sideEffects:
    - Нет. Workflow только читает переданный текст.
  launchConditions:
    - Передан непустой текст changelog.
```

Теперь у ассистента есть описание для просьбы «расскажи, что вошло в релиз, вот changelog». Проверить доступность workflow можно через `$workflows` и его справку.

Обратите внимание на `doNotUseWhen`: без него ассистент вполне может попробовать применить workflow там, где он не подходит.

---

### Итоговый `workflow.yaml`

После всех дополнений файл должен выглядеть так. Используйте его для проверки, если редактировали пример по шагам:

```yaml
dslVersion: 3
name: release-digest
entrypoint: true
description: Превращает changelog в короткое резюме релиза.
goal: Дать команде понятный текст о том, что вошло в релиз.
assistantGuide:
  summary: Короткое резюме по переданному changelog.
  useWhen:
    - Нужно пересказать изменения релиза для команды.
  doNotUseWhen:
    - Нужно выпустить релиз или изменить код.
  sideEffects:
    - Вызывает модель; внешние системы не изменяет.
  launchConditions:
    - Передан непустой changelog и доступна модель.
agents:
  include: [./agents]
inputSchema: sprout://contracts/example-release-digest-input
outputSchema: sprout://contracts/example-release-digest-output
steps:
  parse:
    tool: parse_changelog
    with:
      changelog: ${inputs.changelog}
  summary:
    agent: digest-writer
    when: ${steps.parse.output.entries.size() > 0}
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
returns:
  summary:
    select:
      - when: ${steps.summary.output != null}
        value: ${steps.summary.output.text}
      - value: ""
  entryCount: ${steps.parse.output.entries.size()}
```

```bash
npm run workflow:validate
```

Успешный output workflow — этот объект. Карточка запуска сначала показывает принятие и ход работы; после завершения результат можно прочитать через `/workflow status <runId>` (в Slack — `$workflow status <runId>`).

## Шаг 9. Eval

`packages/example/workflows/release-digest/evals/basic.case.yaml`:

```yaml
id: release-digest-summarizes-entries
description: Завершает workflow и сохраняет число разобранных записей.
type: workflow
trials: 1
passThreshold: 1
timeoutMs: 600000
suites: [release-digest]
matrix:
  providers: [codex]
workflow: self
inputsFile: ./fixtures/input.basic.json
checks:
  - kind: envelope_success
  - kind: output_field_equals
    field: entryCount
    value: 3
  - kind: no_leak
```

`packages/example/workflows/release-digest/evals/fixtures/input.basic.json`:

```json
{
  "changelog": "feat(api): добавлен эндпоинт экспорта\nfix(auth): исправлено обновление токена\nchore: обновлены зависимости"
}
```

```bash
npm run test:eval:offline   # проверить, что случай корректен
EVAL_CASE=release-digest-summarizes-entries EVAL_PROVIDER=codex npm run test:eval
```

Здесь проверяются завершение и точное число `entryCount`; качество резюме этот кейс не оценивает. Текст модели может различаться между запусками, поэтому проверка качества должна описывать содержательные требования, а не ожидать одну буквальную строку.

В примере выбрана только среда Codex. Для реального eval подготовьте её credentials и Docker-окружение по [инструкции eval](../../test/eval/README.md). Добавляйте Claude в matrix, если настроены и его доступы.

> **Что сломается, если** положить случай не рядом с workflow: загрузка откажет — `workflow: self` требует, чтобы файл лежал в каталоге `evals` своего workflow.

---

## Шаг 10. Запуск

```bash
npm run build
npm start
```

В Slack:

```
$workflow release-digest {"changelog": "feat(api): добавлен эндпоинт экспорта\nfix(auth): исправлено обновление токена"}
```

В канале появится живая карточка: два шага, `parse` и `summary`, статусы меняются на месте. Нажмите «Подробнее» → «Открыть» на шаге `summary` — увидите модель, потраченные токены, входные данные и системный промпт, который получил агент.

Итоговый результат — объект `{summary, entryCount}`, проверенный вашей выходной схемой.

---

## Что дальше

Готовый пример можно наращивать:

- добавьте изменяющий инструмент с `approvalFloor: 'normal'` — и увидите, как перед его выполнением приходит подтверждение ([05 — Аппрувы](05-approvals.md));
- добавьте `forEach` по нескольким репозиториям ([11 — Шаги](11-authoring-steps.md#foreach--ограниченный-веер));
- сделайте разведчика, чью сессию форкают несколько агентов ([14 — Сессии и форк](14-authoring-agents.md#сессии-и-форк));
- посмотрите, как устроены боевые workflow: [`packages/core/workflows/debate/workflow.yaml`](../../packages/core/workflows/debate/workflow.yaml) — компактный и полный, [`packages/scm/workflows/review/workflow.yaml`](../../packages/scm/workflows/review/workflow.yaml) — пример аудита и публикации находок. Правки кода выполняет отдельный `patch`.
