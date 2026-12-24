resource "google_sql_database_instance" "cumin" {
  name                = "cumin"
  database_version    = "POSTGRES_18"
  region              = local.region
  deletion_protection = true

  settings {
    tier                        = "db-f1-micro"
    edition                     = "ENTERPRISE"
    availability_type           = "ZONAL"
    disk_type                   = "PD_SSD"
    disk_size                   = 10
    disk_autoresize             = true
    deletion_protection_enabled = true

    backup_configuration {
      enabled    = true
      start_time = "09:00"

      backup_retention_settings {
        retained_backups = 7
      }
    }

    ip_configuration {
      ipv4_enabled = true
      ssl_mode     = "ENCRYPTED_ONLY"
    }
  }

  lifecycle {
    ignore_changes = [settings[0].disk_size]
  }
}

resource "google_sql_database" "cumin" {
  name     = "cumin"
  instance = google_sql_database_instance.cumin.name
}

resource "random_password" "db" {
  length  = 32
  special = false
}

resource "google_sql_user" "cumin" {
  name     = "cumin"
  instance = google_sql_database_instance.cumin.name
  password = random_password.db.result
}

resource "google_secret_manager_secret" "database_url" {
  secret_id = "database-url"

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "database_url" {
  secret      = google_secret_manager_secret.database_url.id
  secret_data = "postgres://${google_sql_user.cumin.name}:${random_password.db.result}@/${google_sql_database.cumin.name}?host=/cloudsql/${google_sql_database_instance.cumin.connection_name}"
}

resource "google_secret_manager_secret" "instacart_api_key" {
  secret_id = "instacart-api-key"

  replication {
    auto {}
  }
}
