# SSH deployment

This is the only host deployment path. It builds the application and worker
images locally, expands the Docker archive into a checksummed image layout, and
copies that layout into a persistent cache on every host. Because image layers
have content-addressed paths, Ansible skips files already present with the same
checksum and sends only new or changed layers. The role verifies every current
layout file, rebuilds a temporary archive, verifies the loaded image identities,
then activates the release through systemd.

## Controller requirements

- Docker
- Node.js and Git
- Python 3 with `pip install -r deploy/ansible/requirements.txt`
- SSH access with privilege escalation on the target hosts

Copy `deploy/config.example.json` to `deploy/config.json`, replace every
placeholder secret, copy `inventory.example.yml`, and run:

```bash
deploy/ansible/deploy.sh path/to/inventory.yml
```

To review the local Ansible inputs without connecting to the host, run:

```bash
ANSIBLE_CONFIG=deploy/ansible/ansible.cfg \
  ansible-inventory -i path/to/inventory.yml --graph
ANSIBLE_CONFIG=deploy/ansible/ansible.cfg \
  ansible-playbook -i path/to/inventory.yml \
  deploy/ansible/deploy.yml --syntax-check
```

The role supports Debian/Ubuntu and RHEL-family hosts. It installs Docker,
SQLite, and the runtime service only. Host firewall, swap, disks, log shipping,
and machine provisioning remain outside this repository.

Deployments are serial. Before stopping the current service, the role refuses
active workflow leases or worker containers. It repeats the check after stop,
creates and verifies a cold SQLite backup and preserves the old config on the host, imports legacy team settings/connections offline before activating the pending config, starts the new release, then requires
both startup and readiness health checks. Failed activation stops without an
automatic rollback.

After successful activation, Ansible automatically keeps two generations
(`sprout_retention_generations: 2`): the two latest cold backups, with the current
release's backup protected, and the current and previous app/worker image tags.
The previous deployed image is captured before shutdown. Images referenced by
any running or stopped container are retained as well. Cleanup requires healthy
startup/readiness responses and the intended running release, only removes
ordinary backup directories containing SQLite backups, and uses exact
`sprout-app`/`sprout-worker` tags without forced removal or a global Docker prune.
An unsuccessful activation never reaches retention; a retention error is
reported separately and does not roll back the running service.

The same task can be rerun after an already verified deployment without another
activation:

```bash
ANSIBLE_CONFIG=deploy/ansible/ansible.cfg ansible-playbook \
  -i <inventory> deploy/ansible/deploy.yml --tags sprout_retention \
  -e sprout_release_id=<current-release> \
  -e sprout_previous_release_id=<previous-release>
```

Cold backup integrity and memory graph checks pass a URL-encoded SQLite URI
(`file:<path>?mode=ro&immutable=1`) as a separate argument. This opens the completed
backup without creating WAL/SHM sidecars. Immutable mode is only for the closed
backup; never use it to inspect a live database or an incomplete copy with a WAL.

The first deployment to a host transfers the complete layout. Later deployments
reuse unchanged app and worker layers from `/var/cache/sprout/image-layout` and
remove cached files that are no longer part of the loaded release. Override
`sprout_image_cache_dir` in inventory only when the cache must live on another
root-owned filesystem. The cache is not runtime state and may be deleted between
deployments; doing so merely makes the next upload full again.

Set `sprout_require_data_mount: true` in inventory when `sprout_data_dir` must
be a separate mounted filesystem.

## Legacy team and connection import

Before shutdown, the role rejects an existing backup directory for the release ID.
Use a new ID for a new deployment attempt: the original config/application DB/memory
DB rollback set must never be overwritten. Failed activation still has no automatic
rollback; restore the coherent stopped backup set if required.

The role runs `legacy-team-import.cli.js` from the new image with `--network=none`
and no application workers. Preflight reads the preserved host-side legacy config
and copies the verified cold `--database-snapshot` into a temporary database; schema
migrations and a complete import are rehearsed there. It does not open the original
SQLite. Apply repeats preflight, then uses the repository transaction before the
pending config is activated. The old and pending encryption keys must match.
No config values or credentials are printed or transferred to the controller.

Set these operator variables explicitly for the one-time transfer:

- `sprout_legacy_import_actor_user_id`: an existing active admin ID.
- `sprout_legacy_database_config_revision`: observed old database config schema
  digest, which must equal the target schema with only `approvesMode` removed.
- `sprout_database_normal_team_id` and `sprout_database_normal_connection_ref`:
  the exact team/ref allowed to become normal. All other imported DB connections
  use critical. Omit both to retain critical everywhere.

Defaults are empty. On a later deployment with clean source config, retained normal
arguments only verify the existing target and mode; they do not edit it again.
Unknown legacy keys, conflicting settings/ref/alias, mismatched persisted database
bindings, invalid credential-alias owners, or unfinished workflows bound to an
imported ref stop the transfer. Unrelated recovery runs are allowed. Environment-only
legacy settings require an explicit operator source; this CLI does not read the old
container environment. Persisted old database bindings fail by default. For the single compatible
`approvesMode` schema addition, explicitly set `sprout_upgrade_database_approvals: true`
(default `false`); both preflight and apply receive
`--upgrade-database-approvals`. This requires the source revision and admin actor
above. The offline transaction verifies the derived old schema and exact immutable
binding trigger, preserves IDs/refs/credential ciphertext/grants/history, adds the
approval mode, advances config revision and `updatedAt`, and records audit. Only
the exact operator-selected team/ref becomes `normal`; other upgraded database
connections become `critical`. Affected unfinished/recovery workflow references
stop the upgrade; pinned snapshots are never rewritten. The original trigger is
restored before commit, and failure rolls back rows, audit and trigger together.
Use the current saved config as source for already persisted connections, not an
obsolete legacy settings backup. Replay verifies the target without date/audit
churn. Rollback must restore the matching cold database/config/application set;
rolling back only the image is insufficient.
Full procedure: [team access migration](../../docs/guide-development/30-teams-access.md#offline-команда-импорта).
