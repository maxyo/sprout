# Сетевая политика agent-рантайма

`llm.runtimePolicy.network` управляет исходящей сетью Docker-агента. По умолчанию режим `open` даёт обычный выход через Docker bridge. В `restricted` трафик идёт через шлюз с allowlist; в `none` сеть отключена полностью.

Политика ограничивает контейнер CLI-агента. Вызовы модели в `runtime.mode: direct` идут из процесса приложения и не получают эту сетевую изоляцию. Контейнеры storage имеют отдельную настройку сети.

## Модель угроз

Контролируемый субъект — код, исполняющийся внутри контейнера агента: сам CLI, `git`, `npm`, и
всё, что агент напишет и запустит. Prompt injection из читаемого репозитория и скомпрометированная
зависимость находятся внутри модели угроз; скомпрометированный хост Docker — нет.

Закрывается: произвольный исходящий трафик, эксфильтрация через DNS, доступ к сервисам во
внутренней сети и к cloud metadata. Не закрывается в текущей версии: domain fronting внутри
разрешённого TLS-туннеля (см. «Остаточные риски»).

## Режимы

```jsonc
"sprout/llm.runtimePolicy": {
  "resources": {"memoryBytes": 4294967296, "mcplsMemoryBytes": 6442450944, "pidsLimit": 512},
  "network": {
    "mode": "restricted",
    "allow": [
      {"host": "gitlab.example.com"},
      {"host": "*.services.example.com", "ports": [443, 8443]},
      {"host": "api.example.com", "ports": [443]}
    ],
    "providerEndpoints": true,
    "infrastructureEndpoints": true,
    "approvalExpandable": false,
    "approvalMaxRules": 4
  }
}
```

| Режим | Что получает контейнер |
|---|---|
| `open` | `--network bridge` — поведение до появления этой политики, полный выход |
| `none` | `--network none` — сети нет вообще |
| `restricted` | `--network none` плюс unix-сокет шлюза; наружу только то, что в allowlist |

`allow` принимает: точный домен (`api.example.com`), wildcard (`*.example.com` — **только**
поддомены, не сам `example.com`), публичный IPv4 и IPv4 CIDR. `ports` по
умолчанию `[443]`.

## Как устроен enforcement

```
контейнер агента:  --network none            ← сетевого интерфейса нет
  ├─ только lo
  ├─ egress-forwarder.mjs  127.0.0.1:3128 ──┐
  ├─ HTTPS_PROXY=http://127.0.0.1:3128      │
  └─ /tmp/sprout-egress/egress.sock  ←──────┘  bind mount, только в этот контейнер

процесс приложения:
  └─ EgressGateway на unix-сокете (один на запуск)
```

Изоляция обеспечивается netns ядра, а не правилами firewall: у контейнера нет интерфейса, через
который можно отправить пакет. Резолвинга внутри тоже нет — имена резолвит шлюз, поэтому DNS не
является каналом утечки. Сокет примонтирован ровно в один контейнер, так что путь сокета и есть
креденшл: соседний запуск чужой сокет не видит.

Шлюз не терминирует TLS — он видит только `CONNECT host:port`. Если задан `proxy.url`,
шлюз выстраивает CONNECT-цепочку через него; пользовательские CA можно передать через
`NODE_EXTRA_CA_CERTS`.

Шлюз живёт в netns приложения, поэтому loopback, link-local (`169.254.0.0/16`), RFC1918 и
CGNAT запрещены безусловно — запись в allowlist их не включает, и хост, который резолвится в такой
диапазон, отбрасывается уже после резолва (защита от DNS rebinding).

## Автоподстановка эндпоинтов

В режиме `restricted` движок добавляет адреса выбранного LLM-провайдера при `providerEndpoints: true`. Они добавляются после сужения агентского allowlist. В `none` шлюза и автоподстановки нет: CLI не сможет обратиться к LLM API.

Встроенные наборы адресов:

- `claude` → `api.anthropic.com`. В `restricted` дополнительно
  выставляется `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, чтобы не тянуть в allowlist
  телеметрию CLI.
- `codex` → `api.openai.com` и хост из `codex.apiBaseUrl`, если он другой.

`infrastructureEndpoints` добавляет npm-реестры, выведенные из `.npmrc`
(`llm.runtimeNoProxyHosts`), и хосты внешних MCP-серверов.

**Хост SCM сюда не подставляется.** Его адрес принадлежит подключению конкретного пользователя,
а не конфигурации хоста, поэтому единого правильного значения у процесса нет. В `restricted`
деплой перечисляет свои SCM-хосты в `allow` явно:

```jsonc
"allow": [{"host": "gitlab.example.com"}]
```

Контейнеры storage (`checkout`, `install`, `commit_and_push`) это не затрагивает: они ходят
в сеть напрямую, минуя шлюз, и их режим сети задаётся отдельным ключом
`storages.processorNetworkMode` (`host` по умолчанию, также доступны `bridge` и `none` для полной изоляции), а не
`llm.runtimePolicy.network`.

Если вендор переедет, `llm.runtimeEgressProviderEndpoints` **заменяет** дефолты для провайдера,
без релиза:

```jsonc
"sprout/llm.runtimeEgressProviderEndpoints": {
  "claude": [{"host": "anthropic-gateway.example.com"}]
}
```

Настройка полностью заменяет набор провайдера. Запрет приватных адресов продолжает действовать и для этих хостов.

## Сужение на уровне агента

`agents/*.yaml` и агенты пакетов задают блок `runtime.network` в том же формате. Агент может
только **сузить** политику хоста, никогда не расширить:

```yaml
runtime:
  mode: agent
  cwd: /workspace
  network:
    mode: restricted
    allow:
      - host: "*.gitlab.example.com"
```

Порядок строгости `open > restricted > none`. Если хост уже `restricted`, каждое правило агента
обязано покрываться host-списком. Любое расширение — включая порт вне разрешённых и попытку
включить `approvalExpandable` — отклоняется с
`Managed runtime policy denies the requested network egress.` Агент, не объявивший `network`,
наследует политику хоста, и его конфиг парсится байт-в-байт как раньше — `agentsDigest` не меняется.

## Расширение по ходу запуска

При `approvalExpandable: true` агент, упёршийся в отказ, может вызвать MCP-тул
`request_network_access` с хостом и обоснованием. Тул объявлен как `critical`, то есть проходит
обычный approval-контур; после подтверждения грант расширяется в памяти на остаток запуска и
исчезает вместе с ним.

Два независимых ограничителя: `approvalExpandable` задаётся **только** в host-политике (ни агент,
ни workflow его включить не могут), и `approvalMaxRules` ограничивает число расширений на запуск.
Запрещённые диапазоны адресов остаются запрещёнными в любом случае.

`approvalExpandable: true` требует `llm.runtimeMcpBridgeEnabled` — иначе тул до агента не
доедет; это проверяется при старте приложения.

## Что перестаёт работать в restricted

Работают только proxy-aware клиенты. `git` по HTTPS, `npm`, Claude CLI и Codex CLI — работают.
Блокируются `git+ssh` и произвольный raw-TCP: это цель, а не побочный эффект. Node-код с
глобальным `fetch` без `ProxyAgent` тоже не пройдёт — в worker-образе Node 22, а
`NODE_USE_ENV_PROXY` появился только в Node 24.

`NO_PROXY` в restricted сведён к `localhost,127.0.0.1`: любой другой хост в нём означал бы
прямое соединение, которого не существует. Хосты, которые раньше были в `llm.runtimeNoProxyHosts`,
попадают в allowlist, а не в `NO_PROXY`.

## Проверка на живом контейнере

Юнит-тесты покрывают шлюз, форвардер и политику, но само утверждение «наружу не выйти» проверяется
только контейнером. Docker-интеграционный тест opt-in:

```bash
SPROUT_DOCKER_EGRESS_TEST=1 npm run test -- egress-container
```

Он поднимает настоящий шлюз, запускает `docker run --network none` с примонтированным сокетом и
проверяет: разрешённый хост отдаёт 200, автоподставленный `api.anthropic.com` достижим,
неразрешённый хост не соединяется, внутри только `lo`, DNS не резолвит, прямого маршрута нет даже
к разрешённому хосту.

Второй тест воспроизводит продовую топологию целиком — шлюз работает **внутри контейнера
приложения** (cap-dropped root с `--cap-add=CHOWN` и примонтированным `docker.sock`), а контейнер
агента поднимается как sibling:

```bash
SPROUT_DOCKER_EGRESS_TEST=1 \
SPROUT_EGRESS_APP_IMAGE=<образ приложения> \
SPROUT_EGRESS_WORKER_IMAGE=<worker-образ с форвардером> \
npm run test -- egress-app-container
```

Это покрывает то, чего хостовый запуск в принципе не видит: bind-маунт sibling-контейнера
резолвится демоном на **хосте**, а не в mount namespace приложения, и сокет приходится
chown'ить в uid воркера изнутри приложения — ровно ради этого в unit-файле оставлен `CAP_CHOWN`.
`SESSIONS_DIR` обязан принадлежать root (так его и создаёт `install-runtime-units.sh`): без
`DAC_OVERRIDE` контейнер приложения пишет только в свой собственный каталог.

Проверка с настоящим агентом дополнительно требует совместимого worker-образа и credentials выбранного провайдера. Сравните `open`, `restricted` с включённым `providerEndpoints` и `restricted` без него. Последний вариант должен блокировать provider API, если его адрес не разрешён другим правилом.

CLI может обращаться к дополнительным сервисам. Отказ по отдельному адресу сам по себе не доказывает срыв основного запроса: сопоставляйте его с итогом run. Добавляйте адрес после выяснения его назначения, особенно если это прокси к другим сервисам.

## Разбор отказа

Отказ шлюза выглядит так:

```
403 network access denied: example.com:443. This runtime allows egress only to an explicit
host allow list. If this host is genuinely required, call the request_network_access tool.
```

Эта строка попадает под классификатор `network_denied` в телеметрии запусков. Все отказы пишутся
в лог приложения с `runId`, хостом, портом и причиной (`not_in_allow_list`, `private_address`,
`unresolvable`, `capacity`).

Если контейнер падает с `network access denied: egress socket ... is missing`, worker-образ старее
самой политики: в нём нет `egress-forwarder.mjs`. Это намеренный fail-closed — пересоберите образ.

## Остаточные риски

- **Domain fronting.** `CONNECT`-allowlist авторизует TCP-эндпоинт, а не домен: внутри туннеля к
  разрешённому хосту на общем CDN можно отправить SNI другого домена. Закрывается разбором
  ClientHello; не сделано в этой версии.
- **`storage.*` контейнеры** (`checkout`, `install_npm_dependencies`, `commit_and_push`,
  `inspect_remote_head`) шлюзом не покрыты: их сеть — `storages.processorNetworkMode`
  (`host` | `bridge` | `none`), независимо от `llm.runtimePolicy.network`. Это грубый переключатель
  «есть сеть / нет сети», а не allow-list, и за enforcement он не выдаётся. Операции, исполняющие
  код проекта или читающие рабочую копию (`run_project_check`, все `inspect_*`/`read_*` кроме
  `inspect_remote_head`), всегда получают `--network none`.
- **Пропускная способность.** Трафик агента проходит через event loop приложения. Число
  одновременных туннелей на запуск ограничено `llm.runtimeEgressMaxConnections` (по умолчанию 64).
