# 01. Окружение и запуск

## Что нужно

- **Node.js `22.21.1`** — версия закреплена в [`.nvmrc`](../../.nvmrc), CI берёт её оттуда же.
- **npm** (workspaces).
- **Docker и образ воркера** — для изолированных агентов, операций с рабочими копиями и включённых проверок Docker. Имя образа задаётся обязательным параметром `llm.runtimeDockerImage`; сборка TypeScript этот образ не создаёт.
- **OpenSSL** — для ключа шифрования.

## Первый запуск

```bash
nvm use
npm ci
npm run web:install
cp deploy/config.example.json config.json
openssl rand -base64 32
```

В `config.json` заполнить минимум два ключа:

```jsonc
{
  "sprout/integration.encryptionKey": "<32 байта в base64>",
  "sprout/llm.runtimeDockerImage": "<образ воркера>"
}
```

> `llm.runtimeDockerImage` **отсутствует в файле-примере**, хотя обязателен. Без него старт падает с `llm.runtimeDockerImage is required.`

### Образ воркера

`npm run build` собирает приложение и панель, но не Docker-образ агента. Из корня репозитория выполните:

```bash
docker build -f deploy/docker/worker.Dockerfile -t sprout-worker:local .
```

Для сборки нужны работающий Docker и сеть для загрузки зависимостей. Укажите `sprout-worker:local` в `sprout/llm.runtimeDockerImage` до запуска сервиса или используйте уже собранный совместимый образ.

### Запуск приложения

Дальше:

```bash
npm run build      # пакеты, сервер и веб-панель
npm start          # CONFIG_FILE=./config.json node dist/main.js
curl localhost:3100/health/ready
```

## Цикл разработки

```bash
CONFIG_FILE=./config.json npm run dev
```

`npm run dev` запускает package preflight, затем
[`scripts/dev.mjs`](../../scripts/dev.mjs). Важно знать четыре детали:

1. Перед ним `workflow:packages:dev` сверяет content-addressed кэш в
   `node_modules/.cache/sprout` и собирает только изменившиеся пакеты и зависящие от них.
2. Запускает root `tsc --watch` с постоянным `tsBuildInfo` в
   `node_modules/.cache/sprout`; точный inventory не позволяет переиспользовать
   повреждённый `dist` и удаляет emit переименованных исходников, сохраняя `dist/panel`.
3. Запускает `node --enable-source-maps --watch dist/main.js` только после первой
   компиляции с нулём ошибок, а не просто после обнаружения старого entrypoint.
4. **Вынимает `--inspect*` из `NODE_OPTIONS`** и передаёт их приложению, а не
   компилятору — иначе отладчик цеплялся бы к `tsc`.

Падение `tsc --watch` роняет весь процесс.

Изменения в root `src/` подхватываются watcher-ом, но `packages/*/src` он не собирает:
после правки пакета перезапустите `npm run dev` или повторите package preflight вручную:

```bash
npm run workflow:packages:dev
npm run workflow:packages:dev -- --force  # принудительно пересобрать всё
```

## Гейты перед коммитом

```bash
npm run typecheck        # сборка пакетов + tsc по tsconfig.test.json + тесты пакетов
npm run lint             # сборка пакетов + eslint по областям (src, packages, test, web, остальное)
npm run test             # test:root + test:packages + test:eval:offline
npm run workflow:validate # сборка и валидация каталога workflow
```

Прогонять всё целиком после каждой правки не нужно — достаточно того, что относится к затронутой части. Как запустить один тест — [07 — Тесты](07-testing.md#как-запустить-один-тест).

**Что гоняет CI** ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml), джоба `local-quality`): `npm ci` → `npm --prefix web ci` → `typecheck` → `panel:client:check` → `build:web` → Playwright → `lint` → `test:coverage` → `test:eval:offline`.

Обратите внимание, чего в CI **нет**: `workflow:validate` и `workflow:packages:check` напрямую не вызываются. Каталог собирается только косвенно через `typecheck` (который делает `workflow:packages:build`, но не `--check`). Если вы правите DSL или структуру пакета — прогоняйте их руками.

## Подводные камни

**Пакеты нужно собрать хотя бы раз.** `node_modules/@sprout/*` — симлинки в
`packages/*`, а пути в `tsconfig.json` указывают в `packages/*/dist/*.d.ts`.
`npm run dev` сам соберёт отсутствующие или устаревшие артефакты. Скрипты
`test:root`, `lint`, `typecheck` делают полную сборку; перед ручным запуском
одиночного теста выполните `npm run workflow:packages:dev` или
`npm run workflow:packages:build`.

**Docker нужен и для тестов части подсистем.** Eval-сьюта поднимает контейнеры; офлайн-режим `test:eval:offline` — нет.

**База до fresh baseline автоматически не переносится.** Схема, не прошедшая базовую миграцию, вызывает `database_reset_required`. Для баз, уже созданных на baseline, последующие миграции применяются при старте. Подробности — [05 — Персистентность](05-persistence.md#fresh-only-baseline).

Панель: контракты, генерация клиента, авторизация и целевые проверки описаны в [29-panel](29-panel.md).
