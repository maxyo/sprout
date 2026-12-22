# 15. Свой пакет и инструменты

## Нужен ли вам свой пакет

Пакет объединяет возможности, которые нужно поставлять и версионировать вместе: workflow, контракты, инструменты и интеграции. Если новый workflow относится к уже существующему пакету, добавьте его туда. Отдельный пакет нужен, когда у возможностей свой владелец, зависимости или цикл релиза.

Примеры ниже показывают устройство пакета внутри этого monorepo. Скрипты с путём `../../scripts/` используют сборщик репозитория; внешний пакет должен иметь собственную сборку с тем же форматом артефактов. Полный пример файлов — в [следующей практической главе](17-tutorial.md).

## Скелет

```
packages/example/
  package.json
  tsconfig.build.json
  src/
    main.ts              # обязательный файл: экспортирует SproutPackageModule
    contracts/
      index.ts           # тонкая витрина
      release-digest.ts
    domain/              # чистая логика без провайдеров
    tools/               # Nest-модули и сервисы с @Tool
  workflows/
    release-digest/
      workflow.yaml
  test/
  dist/                  # генерируется, в git не попадает
```

`package.json`:

```jsonc
{
  "name": "@sprout/example",
  "version": "1.0.0",
  "type": "commonjs",
  "main": "./dist/main.cjs",
  "types": "./dist/main.d.ts",
  "exports": {
    ".": {
      "types": "./dist/main.d.ts",
      "require": "./dist/main.cjs",
      "default": "./dist/main.cjs"
    },
    "./contracts": {
      "types": "./dist/contracts/index.d.ts",
      "require": "./dist/contracts/index.cjs",
      "default": "./dist/contracts/index.cjs"
    },
    "./package.json": "./package.json"
  },
  "files": ["dist", "workflows"],
  "scripts": {
    "clean":     "node ../../scripts/package-modules/build-nest-package.mjs --package . --clean",
    "typecheck": "tsc -p tsconfig.build.json --noEmit",
    "build":     "node ../../scripts/package-modules/build-nest-package.mjs --package .",
    "prepack":   "npm run build",
    "pack:check": "npm run build && node ../../scripts/package-modules/build-nest-package.mjs --package . --check && node ../../scripts/package-modules/build-nest-package.mjs --package . --pack-dry-run"
  },
  "peerDependencies": {
    "@nestjs/common": "^11.1.19",
    "@sprout/sdk": "^1.0.0",
    "reflect-metadata": "^0.2.2",
    "rxjs": "^7.8.2"
  },
  "engines": {"node": ">=22"}
}
```

Кастомного `manifest.json` нет и быть не должно: `package.json` отвечает только за npm, а метаданные Sprout живут в модуле.

## Корневой модуль

```ts
// src/main.ts
import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {SproutPackage, provideSproutWorkflowDirectory} from '@sprout/sdk/package';
import {ExampleContractsModule} from './example-contracts.module';
import {ExampleToolsModule} from './tools/example-tools.module';

@SproutPackage({
    metadata: {
        apiVersion: 1,
        name: '@sprout/example',
        version: '1.0.0',
        engineRange: '^5.0.0',
        sdkRange: '^1.0.0',
        dependencies: [],
        workflows: {
            directory: 'workflows',
        },
    },
})
@Module({
    imports: [ExampleContractsModule, ExampleToolsModule],
    providers: [provideSproutWorkflowDirectory('workflows')],
})
export class SproutPackageModule {}
```

Обратите внимание:

- класс называется **ровно** `SproutPackageModule` и экспортируется из `src/main.ts`;
- каталог workflow объявлен **дважды** — в метаданных и провайдером. Оба места обязаны совпадать, иначе загрузка упадёт;
- `name` и `version` в метаданных обязаны совпадать с `package.json`;
- `dependencies` перечисляет другие пакеты Sprout, чьи контракты и workflow вы используете.

## Контракты

```ts
// src/example-contracts.module.ts
import {Module} from '@nestjs/common';
import {getSchemas, provideSproutContracts} from '@sprout/sdk/package';
import * as contracts from './contracts';

@Module({
    providers: [provideSproutContracts(getSchemas(contracts))],
})
export class ExampleContractsModule {}
```

Схемы объявляются через `defineContract` рядом с собой — см. [12 — Контракты](12-authoring-contracts.md). Витрина `src/contracts/index.ts` обязана оставаться тонкой: только реэкспорт схем и типов, без исполняемого кода и без импорта реализации.

## Свой `@Tool`

Инструмент (`Tool`) предоставляет вызываемую операцию агенту или шагу workflow. Пакет объявляет её вход, выход, эффект и доступные поверхности.

Фрагмент ниже показывает метаданные двух обработчиков. `ChangelogParser`, `DigestPublisher` и схемы публикации относятся к вашему пакету и должны быть реализованы отдельно. Полностью реализованный читающий инструмент есть в [сквозном примере](17-tutorial.md#шаг-3-свой-инструмент).

```ts
import {Injectable} from '@nestjs/common';
import {Tool, type SproutToolContext, type SproutMutationToolContext} from '@sprout/sdk';
import {
    ParseChangelogInputSchema,
    ParseChangelogOutputSchema,
    PublishDigestInputSchema,
    PublishDigestOutputSchema,
} from '../contracts';

@Injectable()
export class ExampleTools {
    @Tool({
        name: 'parse_changelog',
        description: 'Разбирает текст changelog на отдельные записи.',
        input: ParseChangelogInputSchema,
        output: ParseChangelogOutputSchema,
        effect: 'read',
        idempotent: true,
        surfaces: ['agent', 'workflow'],
    })
    parse(input: unknown, context: SproutToolContext): unknown {
        return this.parser.parse(input);
    }

    @Tool({
        name: 'publish_digest',
        description: 'Публикует сводку во внешнюю систему.',
        input: PublishDigestInputSchema,
        output: PublishDigestOutputSchema,
        effect: 'mutation',
        idempotent: true,
        approvalFloor: 'normal',
        surfaces: ['workflow'],
    })
    publish(input: unknown, context: SproutMutationToolContext): Promise<unknown> {
        return this.publisher.publish(input, context.action.idempotencyKey);
    }

    constructor(
        private readonly parser: ChangelogParser,
        private readonly publisher: DigestPublisher,
    ) {}
}
```

Что задаёт описание:

| Поле | Смысл |
|---|---|
| `name` | Канонический идентификатор в `snake_case`; по нему инструмент вызывают отовсюду |
| `description` | Читает модель — пишите по делу |
| `input`, `output` | Точные схемы; передавайте те же значения, что объявлены контрактами |
| `effect` | `read` или `mutation` |
| `idempotent` | Правда о том, безопасен ли повтор |
| `surfaces` | `agent`, `workflow` или оба |
| `approvalFloor` | **Обязателен для `mutation`**: `none`, `normal` или `critical` |
| `integrationIds` | Каким провайдерам требуется подключение |
| `visibility` | Ограничение видимости, вплоть до списка конкретных workflow |

Правила, которые ломают сборку, если их нарушить:

- у читающего инструмента **не может** быть `approvalFloor`;
- у изменяющего он **обязан** быть;
- workflow может поднять требуемый уровень, но не опустить.

**Один обработчик обслуживает обе поверхности.** Различить вызовы можно по `context.origin`: для агента там его идентичность, для workflow — координаты запуска и шага. Изменяющий обработчик дополнительно получает `context.action.idempotencyKey` — используйте его, если внешняя система умеет идемпотентность.

**Регистрация Tool — это не выдача прав.** Чтобы агент мог им пользоваться, точное имя должно стоять в его списке `tools`. Чтобы им мог пользоваться workflow, инструмент должен допускать поверхность `workflow` и быть видимым для этого workflow.

## Установка пакета в сервис

Три шага.

**1.** Положите пакет в `packages/` — рабочее пространство npm уже настроено на `packages/*`.

**2.** Добавьте его в зависимости корневого `package.json`.

**3.** Импортируйте модуль в [`src/features/integrations/packages/installed-sprout-packages.module.ts`](../../src/features/integrations/packages/installed-sprout-packages.module.ts):

```ts
import {SproutPackageModule as ExampleSproutPackageModule} from '@sprout/example';

const INSTALLED_SPROUT_PACKAGE_IMPORTS_VALUE = Object.freeze([
    // ...
    resolveInstalledSproutPackageImport('@sprout/example', ExampleSproutPackageModule),
] as const);
```

Затем соберите:

```bash
npm run workflow:packages:build
npm run workflow:validate
```

**Рантайм не ставит зависимости и не компилирует TypeScript.** Он загружает только заранее собранные файлы, поэтому сборка обязательна перед запуском.

## Права команды

Установленный пакет становится модулем в терминах политики доступа: его идентификатор — это имя пакета, а возможность — точное имя workflow или инструмента. Модуль без явной политики включён по умолчанию. См. [18 — Модули и права](18-operations.md#модули-и-права-команд).

## Чего это руководство не описывает

Создание собственных **интеграций** — коннекторов к внешним системам, вебхуков и триггеров — выходит за рамки. Если вам нужно поддержать новую систему, читайте [24 — Архитектура пакетов](../guide-development/24-packages.md) и [21 — Подключения](../guide-development/21-integrations.md).

Там же описано, как собирается контрибуция пакета, как считаются хеши артефактов и как каталог активируется атомарно.
