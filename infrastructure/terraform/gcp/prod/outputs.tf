output "artifact_registry_url" {
  description = "Artifact Registry repository URL"
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.main.repository_id}"
}

output "backend_url" {
  description = "Backend Cloud Run service URL"
  value       = google_cloud_run_v2_service.backend.uri
}

output "frontend_url" {
  description = "Frontend Cloud Run service URL"
  value       = google_cloud_run_v2_service.frontend.uri
}

output "cloud_sql_connection_name" {
  description = "Cloud SQL instance connection name for Auth Proxy"
  value       = google_sql_database_instance.main.connection_name
}

output "backend_service_account" {
  description = "Backend service account email"
  value       = google_service_account.backend.email
}

output "scheduler_service_account" {
  description = "Scheduler service account email"
  value       = google_service_account.scheduler.email
}

output "server_url" {
  description = "Go server Cloud Run service URL (run.app)"
  value       = google_cloud_run_v2_service.server.uri
}

output "server_service_account" {
  description = "Go server service account email"
  value       = google_service_account.server.email
}

output "server_domain_dns" {
  description = "DNS records to create at IONOS for the Go server's staging hostname"
  value       = google_cloud_run_domain_mapping.server_staging.status[0].resource_records
}
