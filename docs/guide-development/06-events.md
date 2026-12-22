# 06. Событийная модель

События связывают подсистемы внутри процесса: будят обработчики, обновляют карточки и сообщают о завершении работы. Само событие не является сохранённым состоянием. Внутренняя шина — `EventEmitterModule` из `@nestjs/event-emitter`, подключается в [`app.module.ts`](../../src/app/app.module.ts).

## Два правила

**1. Событие эмитится только после коммита.** Никогда изнутри транзакции. Слушатель, разбуженный до коммита, увидит состояние, которого ещё нет в базе, — и для терминальных событий запуска это означало бы доставку результата, который потом откатится.

Для терминальных событий это доведено до конца: движок пишет исход **и запись в outbox** одной транзакцией, а событие эмитит уже публикатор outbox, отдельным шагом. См. [09](09-workflow-durability.md#durable-outbox).

**2. `emit` для сигналов, `emitAsync` — там, где ошибка слушателя должна провалить публикацию.** `emit` — fire-and-forget: прогресс, «проснись и посмотри». `emitAsync` дожидается слушателей и пробрасывает исключение.

## Кто эмитит

| Событие | Где |
|---|---|
| `workflow.run.completed` / `.failed` / `.cancelled` / `.recovery_required` | `engine/state/workflow-result-outbox.publisher.ts` (`emitAsync`) |
| `workflow.run.waiting` | `engine/runtime/workflow-engine-executor.service.ts` |
| `workflow.run.progress` | `engine/runtime/workflow-engine-executor.service.ts` |
| `workflow.approval.changed` | `approvals/approval.service.ts` |
| `agent.run.completed` | `agents/runtime/base-agent.ts` (`emitAsync`) |
| `agent.run.start`, `subagent.start`, `subagent.end` | `agents/runtime/base-agent.ts` |
| `agent.conversation.binding.revoked` | `agents/llm/sessions/agent-conversation-session.service.ts` |
| `conversation.turn.enqueued` / `.settled` | `channels/core/queue/` |
| `telegram.task.requested` | `channels/telegram/entrypoint/telegram-bot.service.ts` |
| `integration.auth.completed` | `identity/auth/auth-callback.controller.ts` |

Контракты событий лежат рядом с эмитентами: `workflows/runtime/workflow-run-events.ts`, `channels/core/queue/conversation-turn.events.ts`, `channels/telegram/entrypoint/telegram-task.events.ts`, `agents/runtime/agent-run-completion.ts`.

## Кто слушает

Основные слушатели:

| Слушатель | На что реагирует |
|---|---|
| `channels/core/queue/conversation-turn-processor.service.ts` | `conversation.turn.enqueued` — будит именно свой разговор |
| `channels/core/workflow-run-report.listener.ts` | прогресс и терминальные события запуска — перерисовывает карточку |
| `channels/core/integration-auth-completion-notifier.service.ts` | `integration.auth.completed` |
| `channels/telegram/entrypoint/telegram-task.listener.ts` | `telegram.task.requested` — выносит долгую работу из обработчика апдейта |
| `memory/formation/memory-formation-coordinator.service.ts` | `agent.run.completed` |
| `memory/projection/` | события запусков, подтверждений, триггеров и расписаний при включённых проекциях |
| `memory/formation/memory-formation-consolidation.service.ts` | запуск фоновой консолидации памяти |
| `schedules/scheduled-workflow.service.ts` | терминальные события и `workflow.run.waiting` |
| `storages/storage-workflow-cleanup.listener.ts` | три терминальных события — удаляет рабочие копии запуска |

Для событий `agent.run.start`, `subagent.start`, `subagent.end` и `agent.conversation.binding.revoked` проверяйте потребителей по ссылкам в коде: наличие события само по себе не означает, что за ним закреплён обработчик.

## Событие не заменяет опрос

Везде, где событие критично, рядом стоит страховочный опрос. Причина одна: окно между коммитом и эмитом, в котором процесс может умереть.

- Очередь обращений: `conversation.turn.enqueued` будит обработчик сразу, а `reconcileOnce()` раз в 15 с подбирает потерянные и брошенные аренды.
- Живая карточка запуска: слушатель прогресса перерисовывает её, а периодический проход подбирает пропущенное.
- Outbox: публикатор тикает, а не ждёт только событий.

Если вы добавляете подсистему, зависящую от события, — спросите себя, что произойдёт, если это событие потеряется. Ответ «ничего страшного, следующий тик подберёт» должен быть достижим.
