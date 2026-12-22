# Доступ команды к модулям

Политика модулей определяет, какие внешние MCP-серверы и возможности пакетов доступны команде. Она применяется при вызове: видимость инструмента в каталоге не заменяет проверку полномочий.

## Configuration

Единый источник политики — `sprout/modules`; через окружение тот же JSON можно передать в `MODULES_CONFIG`.

В примере `external-reporting` разрешает публикацию, но по умолчанию запрещает удаление. Команда `platform` получает удаление, `support` — отключённый модуль. Workflow-пакет использует своё точное имя как module ID.

```json
{
  "sprout/modules": {
    "defaults": [
      {
        "id": "external-reporting",
        "kind": "external_mcp",
        "enabled": true,
        "capabilities": {
          "publish_report": true,
          "delete_report": false
        },
        "permissions": {
          "credentials": {
            "allowedSources": ["team"],
            "allowedAliases": ["reporting-prod"]
          },
          "resources": {
            "allowedResources": ["api.reporting.example"],
            "allowPrivateNetwork": false
          },
          "approvals": {
            "allowApprovalBypass": false
          }
        }
      },
      {
        "id": "@sprout/example",
        "kind": "workflow",
        "capabilities": {
          "example-read-workflow": true,
          "example-mutating-workflow": false
        }
      }
    ],
    "teams": {
      "platform": [
        {
          "id": "external-reporting",
          "kind": "external_mcp",
          "enabled": true,
          "capabilities": {
            "delete_report": true
          }
        }
      ],
      "support": [
        {
          "id": "external-reporting",
          "kind": "external_mcp",
          "enabled": false
        }
      ]
    }
  }
}
```

Запись команды переопределяет defaults. Повторяющиеся module IDs внутри одной коллекции отклоняются при проверке конфигурации. Если политики для модуля нет, он включён по умолчанию.

У external MCP capability — точное имя удалённого инструмента. У возможностей пакета module ID — точное имя пакета, capability — ID workflow, инструмента, интеграции, webhook или trigger-дескриптора. Разрешение одной capability не означает разрешение остальных.

## Runtime Enforcement

MCP dispatch проверяет политику до вызова обработчика. Внешний MCP дополнительно проверяет источники credentials, selectors и сетевые ресурсы. Workflow проверяет имя пакета и capability до выполнения шагов; пакетный инструмент — перед обработчиком.

Команда берётся из канонического `McpToolContext.teamId`. Slack/Telegram workspace остаётся транспортной метаданной `chat.tenantId`. Workflow закрепляет `teamId` при admission, сохраняет его в дочерних запусках и recovery; `step.context` не позволяет подменить команду.

При разборе отказа проверяйте следующие границы:

- Credential source, alias и scope должны проходить настроенные allow/deny-списки. Если задан `allowedAliases`, отсутствие alias не обходит проверку; то же верно для `allowedScopes` и scope.
- Private network требует явного разрешения и может быть дополнительно ограничена `allowedResources`. У external MCP есть также собственная настройка `allowPrivateNetwork`; разрешение на уровне модуля не отменяет его проверки протокола, redirects и URL с credentials.
- Approval bypass по умолчанию разрешён политикой модулей. `permissions.approvals.allowApprovalBypass: false` запрещает его; значение команды переопределяет default. Само разрешение bypass не отменяет остальные проверки доступа.

Это отдельная политика от [egress контейнера агента](../guide-development/17-runtime-egress.md). Разрешение private network для внешнего MCP не открывает приватные адреса Docker-агенту.

## Credential Boundaries

Политика разрешает selectors, а не содержит секреты. Runtime выдаёт credentials через профильные сервисы на время вызова. Team credentials по-прежнему требуют alias или scope, разрешений пользователю/workflow и подходящего provider scope.

Не помещайте OAuth tokens, PAT, пароли или auth headers в module policy и audit details. Публичная ссылка на подключение не даёт права получить его credential.

## Audit Behavior

Audit фиксирует загрузку, валидацию, регистрацию, включение, отключение и ошибки. Инвентарь активных package capabilities заменяется под тем же publication fence, что и каталог/runtime snapshot. Audit добавлений и удалений отправляется после замены в памяти в режиме best effort: отсутствие записи не доказывает, что активации не было.

Центральная redaction заменяет распознанные секреты и чувствительные поля на `[REDACTED]`. Автор обработчика всё равно обязан передавать безопасные audit details. Используйте audit для диагностики; действующие полномочия определяются конфигурацией и runtime-проверками.
