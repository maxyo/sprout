# 19. Каналы

Канал принимает обращение, связывает его с пользователем и доставляет ответ. Долгая работа вынесена в сохранённую очередь, а отображение запусков — в общий слой отчётов. Транспортные особенности Slack и Telegram остаются в адаптерах.

В Slack признак личного разговора передаётся из входящего сообщения в контекст агента и событие завершения без вывода из наличия треда: личный чат ассистента тоже может иметь тред. Эти контексты должны совпадать для сохранения события завершения и формирования памяти.

## Слои канала

| Слой | Где | Что |
|---|---|---|
| Канало-нейтральный | `features/channels/core` | очередь обращений, реестр каналов, отчёты о запусках, экспорт трейса |
| Транспорт Slack | `features/slack` | Bolt, Web API, Block Kit |
| Адаптеры Slack | `features/channels/slack` | реализация нейтральных интерфейсов поверх транспорта |
| Telegram целиком | `features/channels/telegram` | grammY, команды, диалоги, адаптеры |

Разделение Slack на два модуля намеренное: Block Kit и обработчики Bolt не должны просачиваться в общий слой.

## Реестр каналов

`channels/core/channel-registry.service.ts` — `register()`, `get()`, `list()`. Канал предоставляет четвёрку (`core/contracts/chat.types.ts`):

```ts
{kind, client, interaction, approval, report?}
```

Всё остальное — движок workflow, подсистема аппрувов, расписания — работает через реестр и не знает, какой канал внизу.

## Durable-очередь обращений

Самая тонкая часть модуля: [`channels/core/queue/`](../../src/features/channels/core/queue/).

**Задача.** Новое сообщение нельзя вложить в уже идущий ход модели. Значит, ingress обязан только сохранить его и сразу отпустить обработчик апдейта, а решение «когда начинать ход» принимает очередь.

**Стадии:** `queued → executing → executed → delivering`. Стадия коммитится **перед** каждым необратимым шагом.

Само по себе это дало бы at-most-once. Поэтому обе прерванные стадии восстанавливаются **доказательно**:

- Прерванный `executing` проверяется не по факту существования строки запуска — она пишется до вызова модели и сама по себе ничего не доказывает, — а по фактическим побочным эффектам: есть ли для запусков этого scope записи в журналах вызовов инструментов и действий агента. Нет ни одной — из процесса ничего не вышло, ход просто запускается заново. Есть — повтора нет, пользователь получает типизированный `turn_outcome_uncertain`. Проверку делает `conversation-turn-execution-probe.ts`.
- Прерванный `delivering` спрашивает **сам канал** через `hasDelivered`. Совпадения по тексту недостаточно: Slack сверяет собственный bot user id и `ts` не раньше момента исполнения, Telegram — bot-сообщение с `messageId` больше последнего в батче, а обработчик завершения запуска честно отвечает `null`, потому что у него нет ни временной, ни идентификационной границы. Нет ответа в треде — досылаем; есть — не дублируем; граница неизвестна — **не публикуем повторно**, потому что дубль ответа пользователь отменить не может.

**Порядок — по `sequence`, а не по `createdAt`:** всплеск событий укладывается в одну миллисекунду.

**Батчинг:** соседние сообщения одного канонического пользователя сворачиваются в один ход и получают один ответ. Чужой автор и внутреннее событие (завершение запуска) батч разрывают.

**Один ход на conversation key**, разные треды параллельно.

Полезная нагрузка, результат и запись об исполнении сохраняются как валидированный plaintext JSON
(`payloadJson`, `resultJson`, `executionJson`). Шифрование каналовому runtime-состоянию не
требуется; секреты шифруются только на credential boundary.

Интерфейс исполнителя хода — `queue/conversation-turn-runner.ts`:

```ts
{executeTurn, deliverTurn, hasDelivered, describeFailure, publishFailure}
```

Реализаций три: `SlackConversationService`, `ConversationOrchestratorService` (Telegram), `WorkflowCompletionTurnRunner`.

**События плюс страховочный опрос.** `conversation.turn.enqueued` эмитится после коммита и будит ровно свой разговор; `reconcileOnce()` раз в 15 секунд подбирает потерянные и брошенные аренды. См. [06](06-events.md#событие-не-заменяет-опрос).

## Живая карточка запуска

`channels/core/workflow-run-report*` — сборка вида и публикация. Одно сообщение редактируется на месте весь запуск.

Персистентны только `messageId` и `renderDigest`: этим рестарт продолжает редактировать то же сообщение, а не постит новое. **`renderDigest` не содержит ничего от часов** — иначе digest-гейт, единственная защита от лимитов Slack, стал бы бесполезен.

Шаги соединяются по паре `(stateScope, node.id)`. План и первая модалка показывают только корневой scope; вложенный workflow раскрывается через детали вызывающего шага, после чего модалка фильтруется по выбранному scope. Вложенные дочерние запуски живут в том же runId под своим scope, а `forEach` даёт scope на элемент.

Slack вычисляет состояние plan по состояниям task. При терминальном статусе run проекция переводит оставшиеся `pending`/`in_progress` task в `complete` для успешного run и в `error` для остальных терминальных исходов; сохранённые состояния шагов и подробная модалка при этом не переписываются.

**Исход шага важнее его статуса.** Шаг, пропущенный по `when`/неактивной ветке, и мутация, чей исход неизвестен или точно не применился под `onFailure: return`, персистятся как `completed` — движок отдал исход workflow вместо падения запуска. Поэтому `WorkflowRunReportStep.outcome` (`applied | not_applied | recovery_required | skipped`) выводится из `metadataJson` попытки в [`WorkflowStepStateService`](../../src/features/workflows/runtime/workflow-step-state.service.ts) и **перекрывает** статус во всех рендерах: в plan-блоке `not_applied`/`recovery_required` дают `error`, `skipped` — `pending`, но имя task остаётся без текстового суффикса; в прогресс-баре — 🟧 и ⬛; в строках и модалке шага — свой значок, подпись и явная пометка, что шаг вернул `output: null`, а запуск продолжился. Из метаданных наружу выходит только этот enum — action reference, session pointer и authoritative lookup остаются внутри сервиса. `outcome` входит в `renderDigest`.

`recovery_required` остаётся терминальным для доставки report, но визуально не маскируется под обычный `failed`: карточка показывает warning, а access-checked модалка «Подробнее» — редактированные `reason`, `actionId` и `authoritativeLookup`. Descriptor входит в `renderDigest`; отдельного recovery action нет, потому что authoritative reconciliation выполняет движок.

Кнопки отчёта сразу после `ack` открывают лёгкую loading-модалку, а затем
заменяют её через `views.update`. Это удерживает использование одноразового
Slack `trigger_id` внутри короткого окна; ошибки чтения отчёта показываются в
той же модалке и не зависят от наличия `respond` у action payload.

Step presentation проецируется из inspection-контракта явным набором полей. Integration identity включает `workflowAlias` и `provider`; добавление полей в engine inspection не должно пробивать строгую Zod-схему channel view.

Для отчёта persisted-строки одного шага сводятся в одно логическое выполнение. `waiting` плюс последующее возобновление не увеличивает счётчик попыток; настоящий retry увеличивает. Длительность — wall-clock интервал от самого раннего `startedAt` до текущего момента или финального `finishedAt`, включая ожидание. Токены агента суммируются по всем persisted-попыткам шага. Если провайдер сохранил только `input` и `output`, отчёт восстанавливает `total` как их сумму; `cached input` является частью `input`, а не прибавляется к нему повторно.

**В строках шагов намеренно нет вывода.** Карточка рендерится в канал, где её видят все участники; отсутствие поля и есть граница. Вывод доступен только через явное открытие деталей.

## Прочее в общем слое

- `workflow-interaction.service.ts` — канало-нейтральные операции над запусками: `list`, `launch`, `status`, `cancel`, `answer`, `getRunReport`, `submitQuestionSetAnswers`, `submitRunFeedback`. **Единственное место конвенции `{questionId: текст}`.**
- `trace/conversation-trace-export.service.ts` — сборка архива трейса с расшифровкой зашифрованных колонок.
- `settings/channel-settings-menu.service.ts` — меню настроек.
- `channel-user-access.service.ts` — проверка `access.allowedUsers`.

## Slack

Slack API возвращает ограниченную начальную страницу треда. Для продолжения длинного общего треда история дополняется последними 12 завершёнными обращениями из durable queue (в пределах её retention), строго перед первым обращением текущей пачки и с совпадением channel/thread/tenant. SQL выбирает только ограниченный текст запроса и опубликованного ответа; `executionJson`, provider session и credentials не загружаются. Ответ включается лишь при наличии `postedMessageId`; повторяющиеся ответы одной пачки объединяются.

Личная continuation-сессия остаётся привязана к каноническому пользователю даже в
общем Slack-треде. Когда после его предыдущего сообщения в треде говорил другой
автор, в продолжение добавляется текст последних общих сообщений: максимум 12
сообщений и 16 KiB UTF-8, с авторами и временем. Это только публичный контекст
данного треда до начала текущего батча; будущие сообщения очереди, личные диалоги
и системные подсказки туда не попадают. Текст не меняет principal, credentials,
currentUserMessages или evidence текущего хода для формирования памяти. Отказ в
подключении, высказанный другому участнику, не считается отказом для текущего.

- `slack/entrypoint/slack-bolt.service.ts` — все обработчики. Socket Mode. **Слэш-команд нет**: `registerSlashCommands()` пуст, команды идут текстом с префиксом `$`.
- `slack/conversation/slack-conversation.service.ts` — реализация исполнителя хода, разбор `$`-команд, обработчики модалок и кнопок.
- `slack/ui/block-kit/*` — представления Slack; карточка workflow находится в `workflow-run-report.ts`.
- `channels/slack/slack-channel.bootstrap.ts` — регистрация адаптера и исполнителя хода на bootstrap.
- Доставка карточки запуска идёт отдельным `WebClient` со своими `retryConfig` и `timeout`: общий клиент наследует SDK-дефолт с ретраями на полчаса, и один ответ 429 залипал бы там же.

## Ответы в треде диалога

Reply-режим вопросов и шаг `dialog` ([10](10-workflow-dsl.md#dialog--durable-conversation-in-the-thread), [09](09-workflow-durability.md#reply-режим-и-диалог-в-треде)) принимают обычное сообщение в треде запуска как ответ. Канало-нейтральная точка входа — `core/workflow-thread-reply-router.service.ts`: `tryRoute()` пропускает пустой текст и команды `$`/`/`, проверяет активный binding треда и канонического пользователя и вызывает `WorkflowQuestionSetService.submitThreadReply()`. Ответ `routed: true` (`answered`, `queued`, `duplicate`) означает, что сообщение забрал диалог и в очередь обращений оно не попадает.

- **Slack.** `SlackConversationService.processConversation` вызывает роутер перед `enqueueUserMessage`, поэтому упоминание бота в таком треде тоже становится ответом. Сообщения тредов вне DM приходят через `message.channels`/`message.groups`. Ветка `slack-bolt.service.ts` передаёт их только в `handleChannelThreadMessage`, а не взятые роутером игнорирует. Принятый ответ получает реакцию `eyes`. Пара `app_mention` + `message` для одного сообщения дедуплицируется inbox'ом по `ts`.
- **Slack: вопрос.** `slack-approval.gateway.ts` публикует reply-вопрос обычным mrkdwn-сообщением в треде (`block-kit/workflow-dialog-question.ts`) с кнопками «Ответить формой» (`wf_answer_questions`, та же модалка) и «Хватит, строй план» (`wf_dialog_finish`). Вторая вызывает `WorkflowInteractionService.finishDialog()`: ответ `__finish__` на открытый reply-вопрос, который fold диалога превращает в `endedBy: user_finish`.
- **Telegram.** `telegram-bot.service.ts` зовёт роутер после активных `ask_user`-слушателей и до `enqueueConversation`; ключ треда — `(chatId, message_thread_id)`, в чате без тем — весь чат. Вопрос рендерит `renderTelegramDialogQuestion` с callback `wfdf:<runId>` для завершения.
- **Карточка.** Reply-вопрос даёт `pendingPrompt.kind = questions` с `inThread: true`, а root-запуск, чей дочерний ход ждёт ответа, — `thread_reply`. Оба рендерятся как «Ждёт ответа в треде».

Slack-приложению нужны bot events `message.channels` и `message.groups` в дополнение к `app_mention` и `message.im` — см. [быстрый старт](../guide/01-quickstart.md).

## Telegram

- `entrypoint/telegram-bot.service.ts` — long polling, команды `/workflows`, `/workflow`, `/schedules`, `/schedule_create`, `/new`, `/cancel`, `/connect` (плюс незарегистрированный в меню `/trace`).
- `entrypoint/telegram-task.listener.ts` — слушает `telegram.task.requested` и выносит долгую работу из обработчика апдейта, чтобы не держать его открытым.
- Диалоги подключения интеграций перехватывают все сообщения чата, пока активны, — иначе токен мог бы уехать в разговор с ассистентом.


Durable Slack question delivery публикует кнопку `wf_answer_questions` с ID конкретного ожидающего run, включая дочерние workflow. Обработчик перечитывает актуальный question set и проверяет отвечающего; `wf_questions_submit` передаёт отдельные текстовые поля в `submitQuestionSetAnswers`. Сообщение не требует ручного ввода tuple или JSON. Длинный текст вопроса показан отдельным блоком формы, а не обрезается до длины подписи поля. Jira intake создаёт отдельный вопрос для каждого blocking item и не добавляет повторный общий вопрос о репозитории к уже сформированным уточнениям.
- `trace/conversation-trace-export.service.ts` — сборка архива трейса с расшифровкой зашифрованных колонок.
- `settings/channel-settings-menu.service.ts` — меню настроек.
- `channel-user-access.service.ts` — проверка `access.allowedUsers`.

Проверка адресата approval в панели извлекает `channel` и `context` из сохранённой ссылки доставки. Поля отображения Slack (`prompt`, `presentation`, `workflowReportRunId`) не участвуют в проверке адресата; канал, личный диалог и идентификаторы пользователя по-прежнему должны совпадать с текущей сессией.

В Jira intake нормализация task включает в исходные `acceptanceCriteria` как `acceptance_criterion`, так и явно извлечённые `requirement`: описание переносится дословно из statement, без новых условий. `constraint` не удовлетворяет требованию наличия критериев. Предварительное условие уточнения использует ту же классификацию, чтобы наличие требований не вызывало лишний вопрос об отсутствии отдельного раздела критериев.

`jira-plan-task` после первого ответа использует persisted-child repeat `jira-intake-clarification` с максимумом 10 дополнительных раундов. Accumulator содержит intake и накопленные questions/answers, поэтому проверка sourceQuote видит ответы всех раундов. У каждого раунда свой durable questionSet; повторный неразрешённый вопрос не теряется в terminal output после первого ответа. Read-only `get_file_content` разрешён intake для ограниченной идентификации репозитория по README/манифестам; исследование реализации остаётся этапом планирования.
