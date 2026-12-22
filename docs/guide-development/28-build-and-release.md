# 28. Сборка, проверки, релиз

Сборка создаёт артефакты сервера, пакетов и панели. Проверки устанавливают их совместимость, а deploy переносит образы и активирует их после резервного копирования. Ниже эти этапы разделены, чтобы было понятно, какую команду запускать при конкретном изменении.

## Сборка пакетов

Рантайм **не компилирует TypeScript и не ставит зависимости**. Он загружает только
заранее собранный CommonJS. `build`, `test:root`, `lint`, `typecheck` и
`workflow:validate` делают полную сборку; `dev` использует отдельный кэшируемый
preflight.

```bash
npm run workflow:packages:build   # SDK и пакеты в порядке зависимостей
npm run workflow:packages:check   # то же + репродьюсибилити + инвентарь pack + сверка entities.lock.json
```

### Четыре скрипта

[`scripts/package-modules/build-sdk-package.mjs`](../../scripts/package-modules/build-sdk-package.mjs) — собирает SDK во временный staging и публикует атомарно (`copy → rename`, затем удаление лишнего). Команды `build` и `clean`.

[`build-nest-package.mjs`](../../scripts/package-modules/build-nest-package.mjs) — один пакет. Операции: `build`, `--clean`, `--check`, `--pack-dry-run`.

Конвейер сборки: проверка раскладки → `tsc -p tsconfig.build.json` в staging → бандлинг каждого `./dist/*.cjs` из `exports` через `esbuild-wasm` (CJS, node22, `treeShaking`, `keepNames`, без sourcemap) → удаление эмитированных `.js`, остаются только `.cjs` и `.d.ts` → атомарная публикация.

**Что проверяется до сборки** — это фактический контракт раскладки пакета:

- `main` ровно `./dist/main.cjs`, `types` ровно `./dist/main.d.ts`;
- условные `exports` для `.` и `./contracts` с точными таргетами;
- `rootDir: "src"` в `tsconfig.build.json`;
- `src/main.ts` и `src/contracts/index.ts` существуют и являются обычными файлами, не симлинками;
- `manifest.json` отсутствует.

Внешними при бандлинге остаются `@nestjs/*`, `@sprout/sdk*`, `reflect-metadata`, `rxjs` и все `peerDependencies`.

[`build-all-packages.mjs`](../../scripts/package-modules/build-all-packages.mjs) — обход `packages/*`: пропускает SDK и каталоги без `package.json`, падает на `manifest.json` и на имени вне `@sprout/*`. Сортирует топологически по внутренним зависимостям и детектит цикл.

[`build-dev-packages.mjs`](../../scripts/package-modules/build-dev-packages.mjs) —
dev-only preflight для SDK и пакетов. Он хэширует исходники, конфиги и скрипты
сборки, сверяет дайджесты `dist` и транзитивно учитывает артефакты зависимостей.
Состояние и общий с полной package-сборкой lock лежат в
`node_modules/.cache/sprout`, поэтому два publisher-а не пишут один `dist`
одновременно.

Флаги:

| Флаг | Что |
|---|---|
| без флагов | собрать всё по порядку |
| `--check` | собрать + для каждого пакета репродьюсибилити и `pack --dry-run` + smoke распакованных артефактов |
| `--prepare-runtime <node_modules>` | упаковать и распаковать пакеты в целевой `node_modules` как настоящие зависимости |

`--check` и `--prepare-runtime` взаимоисключающи.

### Инкрементальная dev-сборка

```bash
npm run workflow:packages:dev
npm run workflow:packages:dev -- --force
```

Первая команда переиспользует точно совпавшие артефакты и пересобирает только
изменившиеся компоненты; `--force` игнорирует кэш. Полная
`workflow:packages:build` остаётся обязательной для гейтов, CI и релиза.

`workflow:packages:dev` не работает как watcher: после правки `packages/*/src`
перезапустите `npm run dev` или повторите preflight вручную. Изменения root `src/`
по-прежнему подхватывает `tsc --watch`; его `tsBuildInfo` между запусками хранится
в `node_modules/.cache/sprout`. Рядом хранится точный inventory server emit:
повреждение или неполный `dist` сбрасывает incremental state, а успешный watch-cycle
удаляет JS от удалённых исходников, не затрагивая `dist/panel`. Приложение стартует
только после initial compile без ошибок.

### Воспроизводимость

`--check` пересобирает пакет во временный каталог и **побайтово** сравнивает с `dist`. Расхождение — ошибка «is not reproducible; different files: …».

Смысл: артефакт пакета участвует в дайджестах каталога и в проверке «статическая контрибуция совпадает с живой». Невоспроизводимая сборка сделала бы эти проверки бессмысленными.

### Инвентарь пакета

`--pack-dry-run` запускает `npm pack --dry-run --json` и проверяет содержимое:

- обязаны присутствовать `package.json` и все `./dist/*` из `exports`;
- **запрещены** `manifest.json`, `src/`, `test/`;
- если в пакете есть непустые `workflows/` или `agents/`, они обязаны попасть в tarball.

Затем `smokePackedArtifacts` распаковывает всё во временный `node_modules` и проверяет, что `require(pkg)` даёт ровно `{SproutPackageModule}` и что имя с версией совпадают с метаданными.

## Валидация каталога

```bash
npm run workflow:validate
npm run workflow:schema-descriptions:audit        # + --semantic --strict-semantic
```

Что делает `workflow:validate` — [12](12-workflow-catalog.md#валидация-вне-рантайма).

Аудит описаний ищет отсутствующие и шаблонные `.describe()` в контрактах пакетов. Описания читает модель, поэтому в строгом режиме шаблонное описание — ошибка, а не предупреждение.

## Сборка панели

`deploy/ansible/deploy.sh` держит неблокирующий `flock` на `${XDG_CACHE_HOME:-$HOME/.cache}/sprout/deploy.lock` от начала сборки до завершения playbook/cleanup. Второй запуск того же controller user, в том числе из другого checkout, завершается с кодом 75 до сборки и remote-операций. Lock-файл не удаляется; descriptor закрывается при выходе процесса. Это блокировка одного контроллера/пользователя, а не распределённый lock нескольких независимых CI-хостов.

Production entrypoint образа и `npm start` — `dist/supervisor.js`; он наблюдает за отдельным процессом `main.js` ([контроль event loop](26-observability.md#внешний-контроль-event-loop)). Перед удалением старого контейнера systemd проверяет `test -f` для конфига; неизвестная директива `ConditionPathIsRegular` не используется. Startup health gate по умолчанию допускает 90 попыток с интервалом 2 секунды, согласованно с 180-секундным лимитом supervisor; миграция памяти выполняется до старта отдельно.

Прогрев worker сначала выполняет ограниченный `docker image inspect`. Загруженный деплоем локальный образ используется без обращения к registry. Если образ отсутствует, pull выполняется в фоне и не блокирует HTTP startup; при первом запуске Docker по-прежнему может скачать отсутствующий образ. Доступность внешнего registry не является проверкой наличия локального release.

SPA панели живёт в [`web/`](../../web) и **не входит в npm workspaces**: workspaces — это
`packages/*`, а попадание React в корневой `node_modules` утащило бы его в продакшн-образ,
который копирует `node_modules` целиком. У `web/` свой `package.json` и свой lock-файл.

```bash
npm run web:install   # npm ci внутри web/ — один раз после клона и при смене зависимостей
npm run build:server  # только сервер: пакеты + rm -rf dist + tsc
npm run build:web     # только SPA: vite build в dist/panel
npm run build         # build:server, затем build:web
```

Порядок в `build` значим: `build:server` делает `rm -rf dist`, поэтому `build:web`
обязан идти после — иначе собранный бандл будет стёрт.

`test:root`, `test:coverage` и `test:eval` вызывают **`build:server`**, а не `build`:
тестам SPA не нужен, а пересборка фронтенда на каждом запуске стоила бы заметного времени.

## Проверки

```bash
npm run typecheck   # сборка пакетов + tsc по tsconfig.test.json + тесты пакетов
npm run lint        # сборка пакетов + eslint по областям (src, packages, test, web, остальное)
npm run test        # test:root + test:packages + test:eval:offline
```

Про наборы тестов и запуск одиночного — [07](07-testing.md).

## CI

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml), одна джоба `local-quality` на push в любую ветку и на PR:

```
npm ci → npm --prefix web ci → typecheck → panel:client:check → build:web → test:panel:web → lint → test:coverage → test:eval:offline
```

`typecheck` включает `typecheck:web` (`tsc -p web/tsconfig.json --noEmit`), а `lint` покрывает
`web/src/**/*.{ts,tsx}` отдельным ярусом `eslint.config.cjs` с browser-глобалами. Джоба задаёт
`NODE_OPTIONS=--max-old-space-size=6144`: стандартной кучи Node на раннере GitHub проверке типов
не хватает.

### Манифест сущностей памяти

`packages/entities.lock.json` фиксирует каждую объявленную сущность и связь памяти
(`id`, `kind`, `name`, `packageName`). Сборка пакетов сверяет манифест с фактическими
объявлениями: **добавление бесплатно** и записывается автоматически, а исчезновение
или переименование записи — ошибка сборки.

Манифест защищает совместимость уже записанных данных. Реестр памяти удаляет снятые с публикации объявления, а удаление
вида узла, в котором есть строки, TypeGraph отказывается мигрировать — подсистема
памяти ляжет на следующем старте. Рантайм такое переживает только до перезапуска;
настоящая гарантия — этот файл. Снятие вида с публикации поэтому делается осознанной
правкой манифеста вместе с процедурой миграции данных.

**Чего в CI нет:** `workflow:validate` и `workflow:packages:check` напрямую не вызываются. Каталог собирается только косвенно через `typecheck`, репродьюсибилити и инвентарь pack не проверяются вовсе. Если вы правите DSL, раскладку пакета или его `exports` — прогоняйте эти команды руками.

## Деплой

```bash
deploy/ansible/deploy.sh path/to/inventory.yml
```

Скрипт собирает образы приложения и воркера локально, раскладывает Docker archive
в набор content-addressed файлов и последовательно активирует хосты. На сервере
этот набор хранится в root-only cache: Ansible сравнивает checksum каждого файла
и передаёт только новые слои и изменившийся manifest. После проверки всех файлов
роль собирает временный tar для `docker image load`, сверяет identity обоих
образов и удаляет tar; layer cache остаётся для следующего деплоя. Первый запуск
на хосте остаётся полной загрузкой.

Поведение роли, которое важно знать:

- деплой **последовательный**;
- неизменившиеся слои app/worker повторно по SSH не передаются; cache по умолчанию
  находится в `/var/cache/sprout/image-layout`;
- перед остановкой сервиса роль **отказывается работать**, если есть активные аренды запусков или живые контейнеры воркеров, и повторяет проверку после остановки;
- до остановки требует новый `sprout_release_id`, если для предыдущей попытки уже есть backup directory: исходный rollback set не перезаписывается;
- сохраняет прежний config на хосте и снимает/проверяет холодные резервные копии основной и memory SQLite;
  integrity и graph-запросы открывают только завершённую копию через
  `file:<URL-encoded-path>?mode=ro&immutable=1`, переданный отдельным argv.
  Это предотвращает создание `-wal`/`-shm` при проверке копии в WAL-режиме;
  для работающих баз `immutable=1` использовать нельзя;
- до активации нового конфига запускает offline `legacy-team-import.cli.js`: preflight импортирует legacy team settings и declared connections в временную копию cold backup, затем apply пишет через repository в остановленную БД. Опциональный `sprout_upgrade_database_approvals` включает проверенный upgrade уже сохранённых DB bindings в той же транзакции с сохранением identity/credentials/grants и audit. Конфликт останавливает активацию; ключ шифрования старого/pending config должен совпасть. Credentials не печатаются и не копируются на controller. Явные operator vars, точный normal override и ограничения описаны в [30 — Offline-импорт](30-teams-access.md#offline-команда-импорта);
- после активации нового конфига и до старта сервиса запускает из нового app-образа
  `memory-schema-migrate.cli.js` для существующего `memory.sqlite`; ошибка миграции
  останавливает деплой, а холодная копия уже готова для ручного восстановления;
- контейнер миграции получает те же `STORAGE_PATH` и `MEMORY_STORAGE_PATH`, что
  и сервис: основная БД нужна для списка команд, memory-БД — для миграции их графов;
- после запуска требует прохождения проб `startup` и `ready`;
- **автоматического отката нет** — неудачная активация просто останавливается.

Требования к управляющей машине — [`deploy/ansible/README.md`](../../deploy/ansible/README.md).

## Образы

- `deploy/docker/app.Dockerfile` — приложение. Builder копирует корневой `logo.svg`: панель импортирует этот общий asset из `BrandLogo.tsx`, поэтому одного `COPY web ./web` недостаточно.
- `deploy/docker/worker.Dockerfile` — воркер агента; сюда копируются скрипты из `docker/`.
- `test/eval/Dockerfile.eval` и `Dockerfile.worker` — образы eval-контура.

Deploy передаёт в образ приложения `APP_VERSION`, `APP_REVISION` и UTC-время
`APP_BUILD_TIME`; панель диагностики показывает эти метаданные. Для сборки из
изменённой рабочей копии дополнительно фиксируйте digest образа: Git revision
сам по себе не описывает незакоммиченные изменения.

Codex CLI `0.164.0`, Claude CLI `2.1.310` и Claude Agent SDK `0.3.310` пиннуются **одновременно** в `deploy/docker/worker.Dockerfile` и `test/eval/Dockerfile.eval`; расхождение ловит `test/platform/deploy-tooling.test.ts`. Codex `0.147.0` получает устаревший каталог без GPT-6; смена имени модели без обновления worker-образа недостаточна.

### Якорь `/npm-cache` в worker-образе

`deploy/docker/worker.Dockerfile` создаёт `/npm-cache` через `install -d -o node -g node`
рядом с `/workspace`. Это точка монтирования общего межсессионного npm-кэша
(`storages.npmCacheVolume`, см. [14-workflow-storages](14-workflow-storages.md#shared-npm-cache)):
Docker при первом монтировании пустого named volume копирует владельца и права
из каталога-якоря в образе.

**Пересборка и раскатка worker-образа обязательны до того, как кэш включён.**
Если хост монтирует volume в образ без этого каталога, Docker создаёт точку
монтирования от `root`, процессор работает под `node`, и первый же `npm ci`
падает с `EACCES` на `/npm-cache`. Порядок безопасного включения: собрать и
задеплоить новый worker-образ → только потом выставить `storages.npmCacheVolume`.
Если кэш уже пытались включить на старом образе, снимите volume
(`docker volume rm sprout-npm-cache`) после обновления образа, чтобы root-owned
каталог не сохранился.

Панель: контракты, генерация клиента, авторизация и целевые проверки описаны в [29-panel](29-panel.md).

Read-only SQLite-запросы deployment preflight ждут кратковременную блокировку до 5 секунд. Долгая блокировка остаётся ошибкой; ожидание не отменяет проверку активных workflow, processing conversation leases и reserved direct-provider попыток перед остановкой сервиса. Истёкшие leases, pending/terminal conversation turns и settled/released/charged-unknown usage не блокируют deployment.

### Кэш загрузок сборки приложения

`app.Dockerfile` использует BuildKit cache mount `sprout-npm` для корневого и web `npm ci`. Lock-файлы по-прежнему определяют версии и integrity; `--prefer-offline` использует проверенные кэшированные архивы. Аудит npm не выполняется во время сборки. Загрузка ограничена 60 секундами на попытку и тремя повторами; исчерпание повторов остаётся ошибкой сборки, до остановки сервиса. Кэш загрузок builder не является volume воркеров `/npm-cache`.


### DNS контейнера приложения

Для окружения с внутренним DNS задайте в inventory `sprout_dns_servers`, например
`["10.74.0.2"]`. Роль добавляет отдельный `--dns` для каждого адреса при создании
контейнера приложения. По умолчанию список пуст и используется DNS Docker.
Настройка не меняет системный resolver хоста и другие контейнеры. Проверяйте DNS
из контейнера: успешный `getent` на хосте не гарантирует разрешение VPN-доменов
в Docker. Для применения требуется повторный деплой.


### Применение конфига к существующим образам

`SPROUT_USE_EXISTING_IMAGES=1 SPROUT_RELEASE_ID=<известный-релиз> deploy/ansible/deploy.sh <inventory>`
пропускает сборку и использует два локальных образа с указанным тегом. Явный
`SPROUT_RELEASE_ID` обязателен; отсутствие любого образа останавливает операцию
до подключения к серверу. Проверка точных image ID, доставка, холодные бэкапы,
миграция и health-гейты выполняются как обычно. Этот режим не выкладывает
текущие изменения исходников и не означает, что образ соответствует HEAD.

### Автоматическая очистка после деплоя

Ansible после успешной активации применяет `sprout_retention_generations: 2`:
сохраняет два последних холодных бэкапа (включая бэкап текущего деплоя) и образы
текущего и предыдущего релизов. Предыдущий релиз фиксируется до остановки сервиса.
Образы, используемые любыми контейнерами, включая остановленные, дополнительно
защищены. Старые теги удаляются только из `sprout-app` и `sprout-worker`, без
`--force` и глобального prune. Симлинки и каталоги без обычных SQLite-бэкапов
не считаются поколениями бэкапов.

Перед очисткой повторно проверяются startup/readiness и имя запущенного образа.
Ошибка активации исключает очистку; ошибка очистки завершает Ansible с ошибкой,
не откатывая работающий сервис. Повторить только очистку можно тегом
`sprout_retention` с явными `sprout_release_id` и `sprout_previous_release_id`;
команда приведена в [deploy/ansible/README](../../deploy/ansible/README.md).
