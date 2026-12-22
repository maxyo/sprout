# Разбор runtime-алертов Sprout

Начните с времени срабатывания, меток алерта и `/health/ready`. Затем найдите конкретный run, действие или доставку: агрегированная метрика показывает симптом, но не устанавливает исход внешней операции.

Заголовки ниже — стабильные адреса из `runbook_url` в [правилах алертов](../../deploy/alerts). При редактуре сохраняйте их.

## Sprout Workflow Failures

Найдите недавние неуспешные прогоны и сгруппируйте их по workflow и падающему шагу. Сопоставьте сохранённую ошибку, состояние шага и точное определение из снимка прогона. Проверьте доступность зависимого провайдера и credentials. Отдельно разберите `cancelled` и `recovery_required`: отмена пользователем и неизвестный исход изменения требуют разных действий.

## Sprout Workflow Recovery Required

Сначала установите, что успел сделать прерванный шаг. Найдите запись action journal, точный input, фазу dispatch и свидетельства результата; проверьте соответствующее состояние внешнего сервиса или рабочей копии. Если доступен `authoritativeLookup`, используйте его результат для выяснения исхода.

Один `idempotent: true` не доказывает, что повтор безопасен. Пока неизвестно, применилось ли изменение, сохраняйте run и его артефакты. Новый запуск допустим после reconciliation и оценки повторного эффекта. Устройство этого протокола — в [durability](../guide-development/09-workflow-durability.md).

## Sprout Trigger Dispatch Failures

Найдите audit-записи для provider/type и исходного события. Проверьте фильтр, mapping входов, доступность workflow и статус idempotency. Если изменился формат payload, сначала исправьте его обработку. Перед повторной доставкой проверьте, не был ли run уже создан: ошибка ответа отправителю не означает отсутствие запуска.

## Sprout Schedule Run Failures

По schedule ID откройте историю запусков. Проверьте доступность целевого workflow, актуальность входов и разрешения владельца, включая закреплённый `connectionRef`. Сравните время срабатывания с timezone расписания. Повторяйте выполнение после проверки исхода предыдущего run, особенно если workflow меняет внешний сервис.

## Sprout Channel Delivery Failures

Проверьте `/health/ready`, регистрацию нужного адаптера, credentials Slack/Telegram и последние попытки доставки. Отличайте сбой workflow от сбоя публикации уже готового результата. Если работа завершена, разбирайте доставку её результата: новый запуск workflow может повторить внешние изменения.

## Sprout DB Or Worker Errors

Для SQLite проверьте доступ к фактическому файлу БД, свободное место, права и ошибку миграции. `database_reset_required` означает несовместимость с fresh baseline, а не команду удалить данные. Остановите runtime, разберите незавершённые и неопределённые mutation, сохраните холодную копию БД вместе с существующими `-wal` и `-shm`. Решение о переходе на чистую базу принимайте после проверки копии и требуемой истории. Память хранится отдельно; не удаляйте её файлы вместе с основной базой. См. [персистентность](../guide-development/05-persistence.md).

Для worker проверьте Docker, существование и совместимость `llm.runtimeDockerImage`, storage volumes и права на session directory. Ошибка запуска контейнера и ошибка команды внутри него видны на разных этапах лога.

## Sprout Workflow Metric Name Overflow

При активации каталога отсортированные имена занимают точные серии до лимита `metrics.workflowNameLabelLimit`. Остальные установленные workflow попадают в `__overflow__`, динамические и inline — в `__dynamic__`, отсутствующее имя — в `__none__`.

Сверьте размер активного каталога с бюджетом серий до увеличения лимита. Распределение строится из текущего каталога; durable-таблицы слотов между снимками или репликами нет. Переполнение метки само по себе не означает отказ workflow.

## Sprout Workflow Recovery Queue Old

В текущем checkout alert/dashboard используют `workflow_recovery_oldest_age_seconds` и `workflow_recovery_queue_depth`, но runtime эти gauges не регистрирует и не публикует. Отсутствие алерта не подтверждает пустую очередь.

Начните с run history и health-проверки количества `recovery_required` (`maxRecoveryRequiredRuns`). Read-only запрос к фактической SQLite показывает прогоны без запроса отмены и с истёкшей арендой:

```sql
SELECT workflowName, COUNT(*) AS recovery_run_count,
       MIN(finishedAt) AS oldest_finished_at,
       (julianday('now') - julianday(MIN(finishedAt))) * 86400.0
         AS oldest_age_seconds
FROM workflow_runs
WHERE status = 'recovery_required'
  AND cancellationRequestedAt IS NULL
  AND lockExpiresAt <= CURRENT_TIMESTAMP
GROUP BY workflowName
ORDER BY oldest_finished_at ASC, workflowName ASC;
```

Это диагностический список кандидатов, не точная очередь worker. Worker дополнительно проверяет `workflow_action_sets.status = 'ambiguous'`, approval use, reconciliation и continuation marker. Отдельной queue table нет. Перед продолжением конкретного run разберите его action journal; возраст не разрешает обходить fencing.

## Sprout Workflow Recovery Budget Exhausted

Счётчик exhaustion зарегистрирован, но текущий runtime не производит recovery-specific события для этого alert. Сам budget account и ledger provider attempts действуют: при наблюдаемом отказе найдите run, исчерпанный dimension и сохранённые reservations/settlements.

Если alert сработал, сначала выясните версию и источник серии: это может быть другой runtime. Увеличение бюджета не выясняет исход неоднозначной mutation; её сначала нужно согласовать с внешним состоянием.

## Sprout Workflow Unsafe Side Effect

Сохраните артефакты затронутого root run и исключите повторный запуск того же изменения до разбора. Найдите запись `dispatching` или `ambiguous` в action journal, проверьте внешний сервис либо состояние CLI-репозитория. Зафиксируйте доказательства того, применилось ли действие, прежде чем выбирать дальнейший запуск.

## Sprout Workflow Recovery Attempt Failures

В текущем runtime recovery-attempt метрики зарегистрированы, но их producer не подключён. По одной серии нельзя заключить, что работает автоматическая стратегия supervisor/replay. При срабатывании проверьте версию источника метрик.

Для фактического сбоя используйте состояние run и логи bounded reconciliation worker. Проверьте типизированную причину, binding действия, lease и доступность внешнего состояния. Повторение mutation до reconciliation может продублировать эффект.

## Sprout Approval Grant Consumption Failures

Сверьте исходный approval ID или idempotency key, нормализованные аргументы, capability digest, policy digest, root run и полный путь шага. Изменение любого из этих значений может сделать grant неприменимым. Одноразовое подтверждение нельзя вручную переносить на другое действие или расширять его полномочия.

## Sprout Workflow Recovery Unpriced Usage

Проверьте источник и версию серии: recovery-specific telemetry текущего runtime неполна. Для конкретного run сверяйте цену provider/model, durable budget account и provider-attempt ledger. Убедитесь, что отказ бюджетного admission не сопровождался dispatch; расхождение требует разбора.

Стоимость со статусом `unpriced` означает отсутствие оценки, а не нулевую цену. Не обходите бюджетную проверку ради продолжения запуска.

## Sprout Workflow Improvement Failures

В текущем checkout self-analysis/improvement присутствуют в схемах и registry, но не имеют runtime producer. Рабочего автоматического improvement workflow или гарантированной цепочки создания Jira-задач здесь нет.

Если этот alert сработал, определите источник серии и версию сервиса. Исходный сбой разбирайте по run history, action journal и логам; не ищите отсутствующий «прогон улучшения». Ограничения телеметрии собраны в [наблюдаемости](../guide-development/26-observability.md#ограничения-recovery-телеметрии).
