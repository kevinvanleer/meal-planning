output "service_url" {
  value = google_cloud_run_v2_service.cumin.uri
}

output "image_base" {
  value = "${google_artifact_registry_repository.cumin.location}-docker.pkg.dev/${local.project}/${google_artifact_registry_repository.cumin.repository_id}"
}

output "firebase_api_key" {
  value = data.google_firebase_web_app_config.cumin.api_key
}

output "firebase_auth_domain" {
  value = data.google_firebase_web_app_config.cumin.auth_domain
}

output "firebase_project_id" {
  value = google_firebase_web_app.cumin.project
}

output "firebase_app_id" {
  value = google_firebase_web_app.cumin.app_id
}

output "cloudsql_connection_name" {
  value = google_sql_database_instance.cumin.connection_name
}

output "domain_dns_records" {
  value = google_cloud_run_domain_mapping.cumin.status[0].resource_records
}

output "admin_emails" {
  value     = var.admin_emails
  sensitive = true
}
