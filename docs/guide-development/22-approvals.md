# 22. Подтверждения

Подтверждение связывает решение человека с конкретным действием и его параметрами. Разрешение проверяется при потреблении, поэтому повторный клик или устаревшая попытка не должны разрешать другое действие.

Глобальный модуль `features/approvals`. Отвечает на вопрос «можно ли выполнить это изменяющее действие» и **ничего не отправляет в каналы сам**.

## Сервисы

[`approvals/approval.service.ts`](../../src/features/approvals/approval.service.ts):

| Метод | Что делает |
|---|---|
| `authorize()` | решает, нужен ли аппрув, и создаёт запрос |
| `resolve()` | применяет ответ человека |
| `consumeGrant()` | одноразовое потребление выданного разрешения |
| `getRequest()` | чтение |
| `expire()` | терминализация по таймауту |

Эмитит `workflow.approval.changed`.

`approval-maintenance.service.ts` тикает раз в 5 секунд: истекает просроченные, разгребает `approval_delivery_outbox`, чистит по retention. Каналы регистрируют себя через `registerDeliveryHandler(channel, handler)`.

**Граница модуля:** подсистема пишет в outbox и вызывает зарегистрированные обработчики. Куда именно уедет карточка — Slack, Telegram или ещё куда-то — она не знает.

## Политика

`approvals/approval-policy.ts`:

- `requiresApprovalForAction()` — нужен ли аппрув для конкретного действия;
- `intersectApprovalPolicies()` — **при пересечении двух политик выигрывает более строгая**;
- `approvalPolicyDigest()` — дайджест, входящий в снимок запуска.

Режимы: `full_auto`, `critical_only`, `approvals_for_all` (по умолчанию). Ключ `approval.policy.minimumNoApprovalLevel` — это **пол**: он только сужает то, что разрешено выполнять без вопроса.

Уровни действия: `none`, `normal`, `critical`. Уровень принадлежит дескриптору инструмента (`approvalFloor`); workflow может его **поднять**, но не опустить — компилятор каталога это проверяет.

`none` — это пол, а не обход. Мутация с полом `none` (например, storage-операции над рабочей копией, см. [14-workflow-storages](14-workflow-storages.md)) исполняется без карточки: action set сразу переходит `prepared → executing`, а инвариант `assertActionSetApprovalInvariant` требует, чтобы у него **не было** ни одного `approval use`. Если модульная политика команды запрещает approval-bypass, эффективный пол шага поднимается выше `none`, и запуск падает закрыто (`DynamicWorkflowApprovalError`) вместо исполнения без подтверждения.

## Уровень пакетного инструмента по запросу

Mutation tool пакета может дополнительно объявить `resolveApproval(input, context)`. Хост разбирает input точной схемой, резолвит только допущенную интеграцию и вычисляет максимум статического пола, объявленного уровня шага и результата resolver-а. Это происходит до создания запроса подтверждения и до записи durable action set. Полученный уровень входит в сохранённый digest; изменение уровня при возобновлении не переписывает прежнее разрешение.

В MCP и workflow уровень проверяется повторно непосредственно перед dispatch. Если resolver выбросил ошибку, вернул неизвестный уровень или теперь требует более сильного подтверждения, обработчик не вызывается. У мутации остаются прежние свойства журнала и идемпотентности: `none` не превращает изменяющий инструмент в read-only.

Для `approval: inherited` результат `none` сохраняет штатное наследование. `normal` или `critical` переключает action set на отдельное exact action approval: нынешняя launch-аттестация содержит статический манифест, но не результат resolver-а для материализованных аргументов и выбранной интеграции. Проверки исходной launch-аттестации и immutable bindings сохраняются. Агентский `approval: none` также не отменяет ненулевое требование пакетного resolver-а.

## Одноразовость

Выданное разрешение потребляется ровно один раз (`consumeGrant`), с терминальным CAS. Standalone-операции после рестарта **не возобновляются автоматически**: разрешение, выданное до падения, не превращается в право сделать действие после.

## Кто может отвечать

`approverConstraints.requireRequesterMatch: true` — только автор запроса. Это проверяется на стороне сервиса, а не канала.

## Fail-closed

Ситуации, в которых подтверждение отклоняется молча, без показа вопроса:

- нет идентификатора запросившего;
- нет треда или личного диалога, куда отправить карточку;
- сводка параметров слишком велика, чтобы показать её целиком;
- пользователь не входит в `access.allowedUsers`;
- недоступна сама служба подтверждений.

Логика простая: непоказанный вопрос считается неотвеченным. Показать нельзя — значит, выполнить нельзя.

## Связь с движком

Прямые MCP-аппрувы внутри запуска каталожного workflow **запрещены**: мутация обязана идти через допущенный `actionSet` (`mcp/approvals/mcp-approval.service.ts`). Иначе появился бы путь изменения, не попадающий в журнал действий.

Для динамических определений каждая мутация обязана явно объявить уровень: `inherited` (привязка к единственному одобрению запуска), `none`, `normal` или `critical`.

### Манифест аппрувов

Если хотя бы один шаг каталожного workflow объявил `approval: inherited`, компилятор строит `dynamicApproval` — манифест по **всем** мутирующим шагам. Шаг без явного `approval` получает `mode` своего пола, поэтому у storage-операций это `mode: 'none'` с `executionApproval: 'none'`.

Как манифест читается на запуске (`engine/dynamic-action-approval.ts`):

| `mode` | Где оказывается шаг | Исполнение |
|---|---|---|
| `inherited` | `inheritedActions`; поднимает `requiredApproval` гранта запуска | `{approvalLevel: 'none', authorization: 'dynamic_launch'}` |
| `none` | нигде: не входит ни в `inheritedActions`, ни в `exactActionSets`, грант не поднимает | `{approvalLevel: 'none', authorization: 'exact_action'}` |
| `normal` / `critical` | `exactActionSets` | `{approvalLevel: mode, authorization: 'exact_action'}` |

Эффективный пол хоста проверяется для **каждого** шага манифеста, включая `none`: если хост поднял пол выше объявленного режима, `resolveDynamicWorkflowApproval` падает с той же ошибкой, что и для недостаточного явного уровня.

### Манифест принадлежит корню запуска

`resolveDynamicWorkflowApproval` вызывается только для **корневого** графа запуска (`workflow-engine-launch.service.ts`), а результат живёт в снапшоте одним полем `dynamicApproval`. Отсюда две границы, которые надо держать в голове при разметке `inherited` в каталоге.

**Отдельный дочерний запуск получает собственный launch-апрув.** `launchPersistedChildFromSnapshot` (`workflow-engine-launch.service.ts:2250-2331`) для `catalog-v1` не переиспользует родительскую аттестацию: он заново резолвит манифест дочернего графа, строит `DynamicWorkflowLaunchApprovalSubject` с `rootWorkflowRunId = childRunId` и пишет отдельную `catalogLaunchApprovalAttestationJson` с `authorization_required`. Родительское подтверждение на такой шаг не распространяется. (Для `dynamic-v1` наоборот: субъект и аттестация наследуются от родителя.) Это работает и на второй уровень вложенности: persisted-ребёнок внутри persisted-ребёнка запускается штатно — `persistedChildCallerContext` требует, чтобы `dynamicLaunchApprovalSubject.rootWorkflowRunId` родителя совпадал с **самим родителем** для `catalog-v1` (субъект всегда self-rooted) и с корнем цепочки запусков для `dynamic-v1` (субъект унаследован). Возвращаемый `callerContext.rootWorkflowRunId` при этом всегда остаётся id корня всего дерева запусков, а не id родителя.

**Nested-дочерний workflow вообще не может нести манифест.** При `execution: nested` дочерний граф исполняется внутри родительского запуска, но `context.snapshot.dynamicApproval` остаётся родительским. `resolveWorkflowActionSetExecutionApproval` получает `compiledWorkflow` дочернего графа и, увидев у него `dynamicApproval`, требует соответствующий `dynamicApproval` из снапшота — которого нет:

```
DynamicWorkflowApprovalError: Dynamic workflow action execution requires its immutable approval resolution.
```

Компилятор и `workflow:validate` этого не ловят: манифест собирается пографово, а связь «кто чей nested-родитель» на этом уровне не видна. Поэтому `approval: inherited` в каталоге ставится **только** в workflow, который запускается как корень запуска — своего собственного запуска в том числе. Пример: `packages/scm/workflows/develop/implement/workflow.yaml` — `entrypoint: false`, но шаг `develop.implement` объявлен `execution: persistedChild`, поэтому `implement-change` исполняется как корень отдельного запуска, получает собственный launch-апрув и размечает `commit` и `merge-request` как `inherited` (обе мутации с полом `normal` → одна обычная карточка на запуск ребёнка). Если бы этот шаг стал `nested`, ту же разметку пришлось бы вернуть к явному `normal`.
