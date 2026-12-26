# Deployment

The Go server's production home: one Cloud Run service, `habitcraft-server`,
serving the API and the web app on the existing Cloud SQL database
(habitcraft-vxln.9). On 2026-12-03 the plan changed from a VPS with Kamal to
staying on GCP, which costs less at current scale and keeps Cloud SQL's daily
backups and point-in-time recovery. Until the cutover (habitcraft-vxln.10) the
service runs on a staging hostname, beside the Node services described in
[GCP_ARCHITECTURE.md](GCP_ARCHITECTURE.md).

## What runs where

All of it is in
[`infrastructure/terraform/gcp/prod/server.tf`](../infrastructure/terraform/gcp/prod/server.tf).

| Resource | What it is |
|---|---|
| `habitcraft-server` (Cloud Run service) | `server/Dockerfile`'s default target, the API and the web app on one origin. It scales from 0 to **at most 1** instance, because rate limits live in process memory ([server/README.md](../server/README.md)). |
| `habitcraft-server-migrate` (Cloud Run job) | The same Dockerfile's `migrate` target, running `habitcraft migrate`. Until the cutover, prod also keeps the dbmate job `habitcraft-migrations`. Both record what they apply in `schema_migrations`, so either can run. |
| Staging domain mapping | `var.server_domain` → the service, with a Google-managed certificate. |
| `server-service` (service account) | Cloud SQL client and the `db-password` and `jwt-secret` secrets, nothing else. The job reuses `migrations-service`. |

Images live in the existing Artifact Registry repository,
`us-central1-docker.pkg.dev/habitcraft-prod/habitcraft-containers/`, as
`server` and `server-migrate`, each tagged with the git SHA and `latest`.
Terraform creates the service and the job from `:latest` and then ignores the
image, so deploys never touch Terraform.

**Configuration.** The binary reads `DATABASE_URL`, but Cloud Run cannot splice
a secret into a longer value. `DATABASE_URL` therefore names the Cloud SQL
socket, database and user without a password, and pgx reads the password from
`PGPASSWORD`, which comes from `db-password`. A unit test in
`server/cmd/habitcraft/main_test.go` pins that behaviour. `JWT_SECRET` is the
Node backend's secret, so a session started on one server is valid on the
other. `TRUSTED_PROXY_HOPS=1`: one Google front end sits in front of the
server, whether a request comes through the domain mapping or the `run.app` URL
([AUTHENTICATION.md](../AUTHENTICATION.md)).

**Health.** The startup probe calls `/health`, which answers 503 while the
database is unreachable, so a revision that cannot reach Cloud SQL never takes
traffic. There is no liveness probe, because a database blip would restart a
healthy process. `/health` does not exercise the product, so every deploy ends
with the [smoke check](TESTING.md#post-deploy-smoke-check).

## First deploy

Once, from a machine with `gcloud` signed in to `habitcraft-prod`.
habitcraft-vxln.9.6 is the checklist for confirming it worked.

1. **Choose the staging hostname** and set `server_domain` in
   `infrastructure/terraform/gcp/prod/terraform.tfvars` (gitignored; see
   `terraform.tfvars.example`).
2. **Push both images**, because Cloud Run refuses to create a service or job
   whose image does not exist. Run this from the repo root:

   ```bash
   REPO=us-central1-docker.pkg.dev/habitcraft-prod/habitcraft-containers
   SHA=$(git rev-parse HEAD)
   gcloud auth configure-docker us-central1-docker.pkg.dev --quiet
   docker build --platform linux/amd64 -f server/Dockerfile -t $REPO/server:$SHA -t $REPO/server:latest .
   docker build --platform linux/amd64 -f server/Dockerfile --target migrate -t $REPO/server-migrate:$SHA -t $REPO/server-migrate:latest .
   docker push --all-tags $REPO/server
   docker push --all-tags $REPO/server-migrate
   ```

3. **Apply.** The plan should only add resources:

   ```bash
   cd infrastructure/terraform/gcp/prod
   gcloud auth application-default login   # if plan reports invalid_grant
   terraform plan
   terraform apply
   ```

4. **Add the DNS record** at IONOS. Create a CNAME from the hostname to
   `ghs.googlehosted.com`, as for `www` and `api`. `terraform output
   server_domain_dns` lists the records Google expects. The certificate is
   issued once the record resolves, usually within 15 minutes and sometimes
   longer. Check its progress with:

   ```bash
   gcloud beta run domain-mappings describe --domain <hostname> --region us-central1
   ```

5. **Smoke check** the hostname: `scripts/smoke-check.sh https://<hostname>`.

## Routine deploy

CI's `deploy-server-gcp` job does these steps on a green push to `master`
that changes what the image is built from: the `server-deploy` filter, which
is `server/` and `web/` without their tests and dev tooling
(habitcraft-vxln.9.5). It runs after `run-migrations-gcp`, so when a migration
lands, dbmate applies it first and `habitcraft migrate` finds nothing to do.
Deploys queue behind one another and are never cancelled midway.

If the smoke check fails, the job sends all traffic back to the revision that
was serving before it started, then fails. The broken revision stays deployed
with no traffic, for its logs. The next deploy undoes the pin, because the job
runs `update-traffic --to-latest` after every `gcloud run deploy`. To retry the
same commit, re-run the failed job.

By hand they are:

```bash
# 1. Build and push both images as in "First deploy", step 2
# 2. Migrate. A failed migration stops the deploy here
gcloud run jobs deploy habitcraft-server-migrate --region us-central1 --image $REPO/server-migrate:$SHA
gcloud run jobs execute habitcraft-server-migrate --region us-central1 --wait
# 3. Deploy a new revision; it takes traffic once its startup probe passes
gcloud run deploy habitcraft-server --region us-central1 --image $REPO/server:$SHA
#    After a rollback, traffic is pinned and the new revision gets none until:
gcloud run services update-traffic habitcraft-server --region us-central1 --to-latest
# 4. Use the product once
scripts/smoke-check.sh https://<hostname>
```

Migrations are forward-only ([db/README.md](../db/README.md)). Run them before
the new revision so that the old revision, which keeps serving until then,
only ever sees a schema at least as new as the one it was built against.

## Rollback

Send all traffic back to the previous revision. The rollback does not wait for
a new image or build:

```bash
gcloud run revisions list --service habitcraft-server --region us-central1
gcloud run services update-traffic habitcraft-server --region us-central1 \
  --to-revisions <previous-revision>=100
```

A pinned revision keeps all the traffic, so the next `gcloud run deploy` goes
nowhere until traffic follows the latest revision again:

```bash
gcloud run services update-traffic habitcraft-server --region us-central1 --to-latest
```

A rollback never undoes a migration. If a migration is the problem, fix it
forward with a new one. To recover lost data, use Cloud SQL's point-in-time
recovery: clone the instance to a time before the damage
(`gcloud sql instances clone habitcraft-db <new-name> --point-in-time <RFC 3339 time>`),
then copy the data back or repoint the services.

## Logs

```bash
# The service
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="habitcraft-server"' \
  --project habitcraft-prod --limit 50 --freshness 1h
# The migrate job's last runs
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="habitcraft-server-migrate"' \
  --project habitcraft-prod --limit 50 --freshness 1d
# Warnings and errors only, or one kind of security event
gcloud logging read 'resource.labels.service_name="habitcraft-server" AND severity>=WARNING' \
  --project habitcraft-prod --limit 50 --freshness 1d
gcloud logging read 'resource.labels.service_name="habitcraft-server" AND jsonPayload.event="LOGIN_FAILURE"' \
  --project habitcraft-prod --limit 50 --freshness 1d
```

The binary logs one JSON object per line to stderr, with `severity` and
`message` keys (`server/cmd/habitcraft/logging.go`, habitcraft-vxln.22). Cloud
Run attaches each line to the revision that wrote it and stores it as
`jsonPayload`, so every attribute is a field to filter on and a warning has
`WARNING` severity. In the console, open Cloud Run → `habitcraft-server` →
Logs. Locally, `docker compose logs server` shows the same JSON.

## Database backups (optional, off GCP)

Cloud SQL backs prod up itself (daily, with point-in-time recovery; see
[Rollback](#rollback)). These scripts are a self-hosting tool and an optional
copy outside GCP. Nothing runs them today. They were written for a single host running Postgres
in Docker, so the schedule and restore steps below assume one; adapt them for
any other setup. Encrypting the dumps is still an open question
(habitcraft-vxln.9.7). Two scripts do the work:

| Script | What it does |
|---|---|
| `scripts/db-backup.sh` | `pg_dump`s the database in custom format and checks that the dump reads back. It uploads it as `<prefix>habitcraft-<UTC timestamp>.dump`, for example `habitcraft/habitcraft-20261115T030000Z.dump`, then deletes all but the newest `BACKUP_KEEP` dumps. |
| `scripts/db-restore.sh` | Lists the dumps, or fetches one and restores it into an **empty** database. |

Both scripts source `scripts/db-backup-lib.sh`, so copy all three together.
They need only bash, curl 7.75 or later (for its built-in S3 signing), and the
Postgres client tools. Those tools run in the database container, so the host
needs none. `scripts/db-backup.test.sh` proves the round trip against a local
S3-compatible store; see
[TESTING.md](TESTING.md#database-backup-round-trip).

Safety properties, each covered by that test:

- **A failed run exits non-zero and never loses a backup.** A dump that
  `pg_dump` failed to write, or that does not read back, is never uploaded.
  Pruning runs only after a successful upload.
- **Pruning deletes only its own dumps.** It deletes only keys under the prefix
  named `habitcraft-<timestamp>.dump`, oldest first. Other objects in the
  bucket are left alone.
- **A restore never merges into live data.** It runs as one transaction that
  stops at the first error. Restoring over existing tables therefore fails and
  changes nothing.

### Settings

Each setting is an environment variable, so any S3-compatible provider works
(Backblaze B2, Cloudflare R2, Hetzner, Wasabi, AWS). No bucket has been
chosen; one is needed only to start the off-GCP copy.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | The database, as `pg_dump` and `pg_restore` see it. Inside the database container this is `localhost`. |
| `BACKUP_S3_ENDPOINT` | The provider's S3 endpoint, e.g. `https://s3.eu-central-003.backblazeb2.com`. Requests use path-style URLs. |
| `BACKUP_S3_BUCKET` | The bucket. It must already exist. |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | A key scoped to that bucket. It is handed to curl in a private config file, never on the command line. |
| `BACKUP_S3_REGION` | Default `us-east-1`. Some providers require their own region, e.g. `eu-central-003`; R2 uses `auto`. |
| `BACKUP_S3_PREFIX` | Key prefix, default `habitcraft/`. |
| `BACKUP_KEEP` | How many dumps to keep, 1 to 999. Default 14. |
| `PG_DUMP`, `PG_RESTORE` | The commands to run. Default `pg_dump` and `pg_restore`. |

Run the Postgres tools inside the database container with
`PG_DUMP="docker exec -i <db container> pg_dump"`, and the same for
`PG_RESTORE`. The data goes through stdin and stdout, so that is all it takes.
This also keeps the client version the same as the server's, which `pg_dump`
requires.

### Schedule: host cron

**Use cron on the host, not a container.** A scheduler container needs an
image that has cron, the Postgres client and an S3 client, which we would have
to build and keep patched. The host already has cron, curl and docker, and the
scripts need nothing else.

1. Copy `scripts/db-backup.sh`, `scripts/db-restore.sh` and
   `scripts/db-backup-lib.sh` to `/opt/habitcraft/bin/` on the host.
2. Write the settings to `/etc/habitcraft/backup.env`, readable only by root
   (`chmod 600`). Add one `export NAME=value` line for each setting above:

   ```bash
   export DATABASE_URL=postgresql://habituser:<password>@localhost:5432/habitcraft
   export PG_DUMP="docker exec -i habitcraft-db pg_dump"
   export PG_RESTORE="docker exec -i habitcraft-db pg_restore"
   export BACKUP_S3_ENDPOINT=https://...
   export BACKUP_S3_BUCKET=...
   export BACKUP_S3_ACCESS_KEY_ID=...
   export BACKUP_S3_SECRET_ACCESS_KEY=...
   export BACKUP_S3_REGION=...
   ```

   `habitcraft-db` is the database's container name. Check it with
   `docker ps`.
3. Install the schedule with `crontab -e` as root. This runs daily at 03:17
   UTC:

   ```cron
   17 3 * * * . /etc/habitcraft/backup.env && /opt/habitcraft/bin/db-backup.sh >> /var/log/habitcraft-backup.log 2>&1
   ```

4. Run it once by hand, then check that the dump arrived:

   ```bash
   sudo bash -c '. /etc/habitcraft/backup.env && /opt/habitcraft/bin/db-backup.sh'
   sudo bash -c '. /etc/habitcraft/backup.env && /opt/habitcraft/bin/db-restore.sh --list'
   ```

A failed run is recorded only as an error in the log, so check it. Wiring
failures to an alert is a separate step.

### Restoring

`db-restore.sh` restores into an empty database and refuses anything else. To
recover production, restore into a new database and then switch the server to
it. Never restore over the database that is in use.

1. **Pick the dump.**

   ```bash
   . /etc/habitcraft/backup.env
   /opt/habitcraft/bin/db-restore.sh --list      # oldest first
   ```

2. **Create an empty database** next to the current one:

   ```bash
   docker exec habitcraft-db createdb -U habituser habitcraft_restored
   ```

3. **Restore into it.** Give either a name from the list or `latest`:

   ```bash
   DATABASE_URL=postgresql://habituser:<password>@localhost:5432/habitcraft_restored \
     /opt/habitcraft/bin/db-restore.sh latest
   ```

   A non-zero exit means nothing was restored, because the transaction rolled
   back. The message says why. If it says the target is not empty, you pointed
   it at the wrong database.

4. **Check the data:**

   ```bash
   docker exec habitcraft-db psql -U habituser -d habitcraft_restored \
     -c 'SELECT count(*) FROM users' -c 'SELECT max(version) FROM schema_migrations'
   ```

5. **Switch over.** Stop the server. Rename the databases,
   keeping the old one until you are satisfied:

   ```bash
   docker exec habitcraft-db psql -U habituser -d postgres \
     -c 'ALTER DATABASE habitcraft RENAME TO habitcraft_old' \
     -c 'ALTER DATABASE habitcraft_restored RENAME TO habitcraft'
   ```

   Then start the server. Drop `habitcraft_old` once the
   app is confirmed healthy.

The restore does not bring back ownership or grants (`--no-owner --no-acl`).
Every object belongs to the role in `DATABASE_URL`, so restore as the role the
server connects as.

### Restore drill

Before relying on an off-GCP copy, do steps 1–4 against the real bucket.
Repeat the drill after any change to the scripts, the Postgres version, or the
provider. A backup that has never been restored is not a backup.
