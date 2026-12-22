# 04. Соглашения кодовой базы

В проекте TypeScript работает в строгом режиме, внешние данные проходят проверку схемами, а подсистемы общаются через явные контракты. Здесь собраны соглашения, которые нужно сохранить при изменении кода.

## Zod-контракты

Схема и выведенный тип объявляются рядом, объекты почти всегда строгие:

```ts
export const XSchema = z.object({ /* ... */ }).strict();
export type X = z.infer<typeof XSchema>;
```

Варианты с разным набором обязательных полей описывайте дискриминированным объединением. Выберите одно поле-дискриминатор, например `kind`, и используйте `z.discriminatedUnion('kind', [...])`.

**Идентичность контракта — это id плюс дайджест схемы.** `catalog/workflow-contract-schema-identity.ts` собирает `effectiveSchemaId = "<contractId>#sha256=<hex>"`; живой реестр — `engine/zod-contract-registry.ts` (`register` / `require` / `parse`). Версии в id запрещены: `/v1/` и `.v1` отвергаются на разборе, потому что версионирование несёт дайджест.

**Сохранённый JSON проверяйте схемой перед использованием.** Для состояния workflow есть `parseStoredJson(value, schema, label)` из `engine/state/state-common.ts`. Успешный `JSON.parse` подтверждает только синтаксис JSON, но не форму данных.

**Дайджесты считаются канонизацией.** `stableJson()` / `stableSha256()` из `engine/common.ts` — RFC8785-подобная сортировка ключей. Используйте их для структурных JSON-дайджестов, предусмотренных контрактом. Хеши файлов и строк могут считаться отдельно по исходным байтам; менять один способ на другой без изменения контракта нельзя.

В пакетах ESLint запрещает передавать `inputContractId` / `outputContractId` строкой (правило `no-restricted-syntax` в [`eslint.config.cjs`](../../eslint.config.cjs)): нужно передавать саму схему из `defineContract()`.

## Конфигурация

Декоратор `@ConfigValue` ([`src/platform/config/config-value.ts`](../../src/platform/config/config-value.ts)) пишет метаданные поля в символ на конструкторе. Опции: `{default, secret, transformer, transformNative, type}`.

```ts
@IsInt()
@ConfigValue('mcp.approvalTimeoutMs', {default: 1_800_000, type: 'integer'})
public readonly mcpApprovalTimeoutMs!: number;
```

Правила, которые надо знать:

- **Ключ в файле — `sprout/<точечный.ключ>`**, имя переменной окружения выводится автоматически: `log.file.maxSize` → `LOG_FILE_MAX_SIZE`. Окружение всегда побеждает файл.
- **Секреты оборачиваются в `Secret<T>`**: `reveal()` даёт значение, а `toString()` и `toJSON()` возвращают `[REDACTED]`. Защита действует, пока значение остаётся в обёртке; результат `reveal()` уже требует аккуратного обращения.
- **Диапазоны и обязательность — через class-validator** в [`app.config.ts`](../../src/platform/config/app.config.ts) плюс `RequiredWhen(predicate, message)` для условной обязательности.
- Неизвестные ключи в файле **не отвергаются** — они просто не читаются. Удалённый ключ конфигурации не ломает существующие установки.

## Ошибки

Типизированная ошибка должна сохранять машинный код и понятную границу отказа. Соглашения:

1. Конструктор ставит `this.name`.
2. Машиночитаемый код — поле `readonly code = '...' as const`: `workflow_recovery_required`, `conversation_turn_fence_lost`, `tool_result_too_large`, `database_reset_required`.
3. Иерархии отражают границу, а не место: `WorkflowNodeError → WorkflowAdmissionError | WorkflowToolResultTooLargeError`.
4. **Текст для пользователя отделён от текста ошибки** — `agents/llm/user-facing-errors.ts`, `CONVERSATION_TURN_FAILURE_TEXT`, `CHANNEL_ACCESS_DENIED_TEXT`.

Перед логом и перед отправкой в канал данные проходят редакцию: `workflows/runtime/workflow-redaction.ts`, `platform/observability/log-redaction.ts`, `mcp/tools/tool-redaction.ts`, `channels/core/approval-params-summary.util.ts`.

## Fail-closed по умолчанию

Сквозной принцип, который объясняет форму многих функций: **если проверить нельзя — отказываем**. Неизвестный побочный эффект, неопределённый исход мутации, невозможность показать запрос на подтверждение, два подходящих подключения вместо одного — всё это отказ, а не «попробуем угадать».

Отсюда же берётся `recovery_required`: движок принципиально не повторяет действие, чей исход неизвестен.

## Внедрение зависимостей

- Только constructor injection, поля `private readonly`.
- Токены — `Symbol('NAME')` + `@Inject(TOKEN)`; альясы — `{provide: TOKEN, useExisting: Service}`.
- Для сервиса с зависимостями используйте Nest-провайдер; `useFactory` подходит, когда экземпляр требует отдельной логики создания.
- Фоновую работу запускайте на bootstrap и останавливайте при shutdown. Таймер не должен удерживать процесс после завершения работы; существующие воркеры используют `.unref()`.
- Расширение — через реестры-делегаты, а не через импорт. См. [03 — Слои и границы](03-architecture.md#слои-и-границы).

## ESLint: три разных набора

[`eslint.config.cjs`](../../eslint.config.cjs) применяет разные правила к разным зонам:

| Зона | Правила |
|---|---|
| `src/**` | `strict-type-checked`, `no-unsafe-*` как ошибки, запрет `any`, `no-floating-promises`, обязательный `import type` |
| `packages/*/src/**` | мягче, но плюс запрет литеральных `inputContractId`/`outputContractId` |
| `test/**`, `packages/*/test/**` | `no-unsafe-*` выключены |

`test/eval/overlay/**` исключён из линта и из `tsconfig.test.json` целиком — он компилируется только внутри eval-образа, где лежит поверх `src/`.

Отступы: **4 пробела в `src/`**, 2 — в `test/` и `shared/contracts`.

## Гейты «документация ↔ код»

Две проверки падают, если документация разойдётся с кодом:

- `test/platform/readme-docs.test.ts` — каждый упомянутый в `README.md` `npm run X` обязан существовать; обязательны упоминания `deploy/config.example.json`, `deploy/ansible/deploy.sh` и полей контракта ответа агента.
- `test/platform/deploy-tooling.test.ts` — версии Claude CLI и SDK пиннуются одновременно в `deploy/docker/worker.Dockerfile` и `test/eval/Dockerfile.eval`.
