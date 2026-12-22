# Sprout packages

Единственный npm workspace для `@sprout/sdk` и девяти пакетов, которые приносят
в сервис workflow, контракты, Tools и интеграции.

| Пакет | Что приносит |
|---|---|
| `@sprout/core` | Provider-neutral контракты задач, планирования и анализа задач (`task-analysis-*`), `classify-task`, `debate` |
| `@sprout/scm` | GitLab: коннектор, Tools, вебхуки, флоу `review` / `develop` / `plan` / `research` |
| `@sprout/jira` | Jira: коннектор, Tools, планирование по тикету |
| `@sprout/confluence` | Confluence: коннектор и Tools |
| `@sprout/calendar` | Google Calendar |
| `@sprout/database` | Read-only инспекция схемы и выборки |
| `@sprout/qa` | Ручное тестирование HTTP-стенда |
| `@sprout/analysis` | Workflow анализа задач: `task-analysis` (источники → интервью в треде → варианты со схемами в Confluence → правки → передача в Jira), выбор схем под задачу (`diagram-planner`) и генерация каждой схемы своим агентом с инструктажом по виду (`task-analysis-diagrams`). Только workflow; каталог видов, контракты и проверки схем — в `@sprout/core`, проверка рендера — в `@sprout/confluence` |

`@sprout/sdk` не является workflow-пакетом и исключён из discovery каталога.

## Куда смотреть дальше

- **Раскладка пакета, загрузка хостом, правила сборки** —
  [docs/guide-development/24-packages.md](../docs/guide-development/24-packages.md).
- **Публичная поверхность SDK** — [packages/sdk/README.md](sdk/README.md) и
  [docs/guide-development/25-sdk.md](../docs/guide-development/25-sdk.md).
- **Справочник DSL v3** —
  [docs/guide-development/10-workflow-dsl.md](../docs/guide-development/10-workflow-dsl.md).
- **Сборка и проверки** —
  [docs/guide-development/28-build-and-release.md](../docs/guide-development/28-build-and-release.md).

## Быстрые команды

```bash
npm run workflow:packages:build     # собрать SDK и все пакеты
npm run workflow:packages:check     # + репродьюсибилити и инвентарь npm pack
npm run workflow:validate           # собрать и проверить каталог
npm run build -w @sprout/core       # один пакет
npm run pack:check -w @sprout/core  # его упаковку
```

Сгенерированные `dist/` не коммитятся. Рантайм не компилирует TypeScript и не
устанавливает зависимости — пакеты должны быть собраны заранее.
