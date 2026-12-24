resource "google_firebase_project" "cumin" {
  provider = google-beta
  project  = local.project
}

resource "google_firebase_web_app" "cumin" {
  provider     = google-beta
  project      = google_firebase_project.cumin.project
  display_name = "Cumin"
}

data "google_firebase_web_app_config" "cumin" {
  provider   = google-beta
  project    = google_firebase_project.cumin.project
  web_app_id = google_firebase_web_app.cumin.app_id
}

resource "google_identity_platform_config" "cumin" {
  project = google_firebase_project.cumin.project

  authorized_domains = concat(
    [
      "localhost",
      local.domain,
      "${local.project}.firebaseapp.com",
      "${local.project}.web.app",
    ],
    [for url in google_cloud_run_v2_service.cumin.urls : trimprefix(url, "https://")],
  )
}
