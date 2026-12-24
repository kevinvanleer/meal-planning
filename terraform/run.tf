resource "google_artifact_registry_repository" "cumin" {
  repository_id = "cumin"
  location      = local.region
  format        = "DOCKER"
}

resource "google_service_account" "run" {
  account_id = "cumin-run"
}

resource "google_project_iam_member" "run" {
  for_each = toset(["roles/cloudsql.client", "roles/aiplatform.user"])

  project = local.project
  role    = each.value
  member  = google_service_account.run.member
}

resource "google_secret_manager_secret_iam_member" "run" {
  for_each = {
    database_url      = google_secret_manager_secret.database_url.id
    instacart_api_key = google_secret_manager_secret.instacart_api_key.id
  }

  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.run.member
}

resource "google_cloud_run_v2_service" "cumin" {
  name                = "cumin"
  location            = local.region
  deletion_protection = false

  template {
    service_account = google_service_account.run.email

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    volumes {
      name = "cloudsql"

      cloud_sql_instance {
        instances = [google_sql_database_instance.cumin.connection_name]
      }
    }

    containers {
      image = var.image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }

      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 24

        http_get {
          path = "/api/health"
        }
      }

      dynamic "env" {
        for_each = {
          NODE_ENV             = "production"
          FIREBASE_PROJECT_ID  = local.project
          GOOGLE_CLOUD_PROJECT = local.project
          VERTEX_LOCATION      = "global"
          ADMIN_EMAILS         = var.admin_emails
        }

        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = {
          DATABASE_URL      = google_secret_manager_secret.database_url.secret_id
          INSTACART_API_KEY = google_secret_manager_secret.instacart_api_key.secret_id
        }

        content {
          name = env.key

          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.run,
    google_secret_manager_secret_iam_member.run,
    google_secret_manager_secret_version.database_url,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "public" {
  name     = google_cloud_run_v2_service.cumin.name
  location = google_cloud_run_v2_service.cumin.location
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_job" "seed" {
  name                = "cumin-seed"
  location            = local.region
  deletion_protection = false

  template {
    template {
      service_account = google_service_account.run.email
      max_retries     = 0
      timeout         = "1800s"

      volumes {
        name = "cloudsql"

        cloud_sql_instance {
          instances = [google_sql_database_instance.cumin.connection_name]
        }
      }

      containers {
        image   = var.image
        command = ["node"]
        args    = ["src/tools/seed-prototype.ts"]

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

        dynamic "env" {
          for_each = {
            NODE_ENV             = "production"
            GOOGLE_CLOUD_PROJECT = local.project
            VERTEX_LOCATION      = "global"
          }

          content {
            name  = env.key
            value = env.value
          }
        }

        env {
          name = "DATABASE_URL"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.database_url.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.run,
    google_secret_manager_secret_iam_member.run,
  ]
}

resource "google_cloud_run_v2_job" "nutrition" {
  name                = "cumin-nutrition"
  location            = local.region
  deletion_protection = false

  template {
    template {
      service_account = google_service_account.run.email
      max_retries     = 0
      timeout         = "3600s"

      volumes {
        name = "cloudsql"

        cloud_sql_instance {
          instances = [google_sql_database_instance.cumin.connection_name]
        }
      }

      containers {
        image   = var.image
        command = ["sh"]
        args = [
          "-c",
          "node src/migrate.ts && node src/tools/load-usda.ts /app/usda && node src/tools/backfill-nutrition.ts",
        ]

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

        dynamic "env" {
          for_each = {
            NODE_ENV             = "production"
            GOOGLE_CLOUD_PROJECT = local.project
            VERTEX_LOCATION      = "global"
          }

          content {
            name  = env.key
            value = env.value
          }
        }

        env {
          name = "DATABASE_URL"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.database_url.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.run,
    google_secret_manager_secret_iam_member.run,
  ]
}

resource "google_cloud_run_v2_job" "classify" {
  name                = "cumin-classify"
  location            = local.region
  deletion_protection = false

  template {
    template {
      service_account = google_service_account.run.email
      max_retries     = 0
      timeout         = "600s"

      volumes {
        name = "cloudsql"

        cloud_sql_instance {
          instances = [google_sql_database_instance.cumin.connection_name]
        }
      }

      containers {
        image   = var.image
        command = ["sh"]
        args = [
          "-c",
          "node src/migrate.ts && node src/tools/classify-recipes.ts",
        ]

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

        dynamic "env" {
          for_each = {
            NODE_ENV             = "production"
            GOOGLE_CLOUD_PROJECT = local.project
            VERTEX_LOCATION      = "global"
          }

          content {
            name  = env.key
            value = env.value
          }
        }

        env {
          name = "DATABASE_URL"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.database_url.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    google_project_iam_member.run,
    google_secret_manager_secret_iam_member.run,
  ]
}

resource "google_cloud_run_domain_mapping" "cumin" {
  name     = local.domain
  location = local.region

  metadata {
    namespace = local.project
  }

  spec {
    route_name = google_cloud_run_v2_service.cumin.name
  }
}
