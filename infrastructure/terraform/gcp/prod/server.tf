# =============================================================================
# Go server (habitcraft-vxln.9.2)
# =============================================================================
# One Cloud Run service serving the API and the web app, built from
# server/Dockerfile, on the existing Cloud SQL instance. It runs beside the
# Node backend and frontend on a staging hostname until the cutover
# (habitcraft-vxln.10). docs/DEPLOYMENT.md is the runbook.
#
# Images, pushed by CI (habitcraft-vxln.9.5) as :<git sha> and :latest:
#   server          - server/Dockerfile, default target (API + web app)
#   server-migrate  - server/Dockerfile --target migrate ("habitcraft migrate")
#
# Terraform creates the service and the job from :latest and then leaves the
# image alone: CI deploys each revision by SHA, as it does for the Node services.
#
# The database connection: the binary reads only DATABASE_URL, and Cloud Run
# cannot splice a secret into a longer value. DATABASE_URL therefore names the
# socket, database and user without a password, and pgx takes the password
# from PGPASSWORD, libpq's variable, which comes from the db-password secret.
# TLS is skipped on the Unix socket. The Cloud SQL connector behind /cloudsql
# encrypts the connection to the instance, which is how the Node backend connects too.

locals {
  server_image_repo   = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.main.repository_id}"
  server_database_url = "host=/cloudsql/${google_sql_database_instance.main.connection_name} dbname=habitcraft user=habitcraft"
}

# -----------------------------------------------------------------------------
# Service account: Cloud SQL client and the two secrets, nothing else
# -----------------------------------------------------------------------------

resource "google_service_account" "server" {
  account_id   = "server-service"
  display_name = "Go server Cloud Run service"
}

resource "google_project_iam_member" "server_cloudsql" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.server.email}"
}

resource "google_secret_manager_secret_iam_member" "server_db" {
  secret_id = google_secret_manager_secret.db_password.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.server.email}"
}

# The Node backend's secret: sessions started on either server stay valid on the other
resource "google_secret_manager_secret_iam_member" "server_jwt" {
  secret_id = google_secret_manager_secret.jwt_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.server.email}"
}

# -----------------------------------------------------------------------------
# Cloud Run service
# -----------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "server" {
  name     = "${var.project}-server"
  location = var.region

  template {
    service_account = google_service_account.server.email

    scaling {
      min_instance_count = 0
      # Rate limits live in process memory (server/README.md, "Rate limits"):
      # a second instance would give every client a second allowance.
      max_instance_count = 1
    }

    containers {
      image = "${local.server_image_repo}/server:latest"

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }

      env {
        name  = "DATABASE_URL"
        value = local.server_database_url
      }
      env {
        name = "PGPASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db_password.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "JWT_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.jwt_secret.secret_id
            version = "latest"
          }
        }
      }
      # One Google front end sits in front of the server, with or without the
      # domain mapping (AUTHENTICATION.md). This is also the binary's default;
      # it is set here so the topology is visible where it is decided.
      env {
        name  = "TRUSTED_PROXY_HOPS"
        value = "1"
      }

      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }

      # /health answers 503 while the database is unreachable, so a revision
      # that cannot reach Cloud SQL never takes traffic. There is no liveness
      # probe on it: a database blip would restart a healthy process.
      startup_probe {
        http_get {
          path = "/health"
          port = 8080
        }
        initial_delay_seconds = 0
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 6
      }
    }

    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.main.connection_name]
      }
    }

    # The binary's own write timeout is 30s
    timeout = "60s"
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  # Cloud Run checks secret access when it creates the revision
  depends_on = [
    google_secret_manager_secret_iam_member.server_db,
    google_secret_manager_secret_iam_member.server_jwt,
    google_project_iam_member.server_cloudsql,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "server_public" {
  location = google_cloud_run_v2_service.server.location
  name     = google_cloud_run_v2_service.server.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# -----------------------------------------------------------------------------
# Staging hostname (habitcraft-vxln.9.4)
# -----------------------------------------------------------------------------
# Needs a CNAME from the hostname to ghs.googlehosted.com at IONOS, as for
# www and api. Google issues the certificate once the record resolves.

resource "google_cloud_run_domain_mapping" "server_staging" {
  name     = var.server_domain
  location = var.region

  metadata {
    namespace = var.project_id
  }

  spec {
    route_name = google_cloud_run_v2_service.server.name
  }
}

# -----------------------------------------------------------------------------
# Cloud Run job: habitcraft migrate
# -----------------------------------------------------------------------------
# The Go counterpart of the dbmate job in migrations.tf. Both record what they
# apply in schema_migrations, so either can run; prod keeps the dbmate job until
# the cutover. It reuses the migrations service account, which already has
# Cloud SQL client and db-password and nothing more.

resource "google_cloud_run_v2_job" "server_migrate" {
  name     = "${var.project}-server-migrate"
  location = var.region

  template {
    template {
      service_account = google_service_account.migrations.email
      timeout         = "300s"
      # A failed migration is looked at, not retried
      max_retries = 0

      containers {
        image = "${local.server_image_repo}/server-migrate:latest"

        env {
          name  = "DATABASE_URL"
          value = local.server_database_url
        }
        env {
          name = "PGPASSWORD"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.db_password.secret_id
              version = "latest"
            }
          }
        }

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        volume_mounts {
          name       = "cloudsql"
          mount_path = "/cloudsql"
        }
      }

      volumes {
        name = "cloudsql"
        cloud_sql_instance {
          instances = [google_sql_database_instance.main.connection_name]
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  depends_on = [
    google_secret_manager_secret_iam_member.migrations_db,
    google_project_iam_member.migrations_cloudsql,
  ]
}
