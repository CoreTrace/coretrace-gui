// Tauri links its Windows resources into the desktop binary. The library's
// test executable also needs the manifest to load the native dialog imports.
#[cfg(all(test, windows, target_env = "msvc"))]
#[link(
    name = "resource.lib",
    kind = "static",
    modifiers = "+verbatim,-bundle"
)]
extern "C" {}

mod analyser;
mod analysis;
mod cloud;
mod cloud_run;
mod diagnostics;
mod github;
mod local_tool_config;
mod local_tool_options;
mod pack;
mod settings;
mod support;
mod tools;
mod updates;
mod upload_ignore;
mod workspace;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::DesktopUpdate::default())
        .manage(github::CloneState::default())
        .manage(workspace::WorkspaceState::default())
        .manage(analysis::AnalysisState::default())
        .manage(analyser::Installer::default())
        .manage(tools::Toolchain::default())
        .manage(cloud::Cloud::new().expect("invalid CoreTrace platform configuration"))
        .manage(cloud_run::RunState::default())
        .invoke_handler(tauri::generate_handler![
            updates::check_desktop_update,
            updates::download_desktop_update,
            updates::install_desktop_update,
            workspace::choose_workspace,
            workspace::workspaces,
            workspace::open_report_workspace,
            workspace::remember_report_workspace,
            settings::restore_session,
            settings::open_notices,
            settings::cloud_upload_ignore_rules,
            settings::save_cloud_upload_ignore_rules,
            workspace::close_workspace,
            workspace::list_files,
            workspace::read_file,
            workspace::workspace_repository_origin,
            workspace::verify_finding_source,
            diagnostics::workspace_diagnostic_uploads,
            diagnostics::verify_diagnostic_file,
            workspace::save_file,
            workspace::save_file_copy,
            github::clone_repository,
            github::cancel_clone,
            github::clone_location,
            analyser::analyser_status,
            analyser::prepare_analyser,
            analyser::install_analyser,
            analyser::cancel_analyser_install,
            analysis::choose_analyser,
            analysis::analysis_options,
            analysis::choose_analysis_file,
            analysis::analyse_local,
            analysis::local_tool_capabilities,
            analysis::analyse_local_folder,
            analysis::local_analysis_progress,
            analysis::open_local_artifacts,
            tools::probe_tools,
            support::support_candidates,
            support::support_choose_file,
            support::support_os,
            support::support_read_file,
            support::support_send,
            support::support_mark_reported,
            settings::local_history,
            settings::local_history_report,
            workspace::list_all_files,
            github::cloned_repositories,
            analysis::cancel_local,
            cloud::cloud_status,
            cloud::login_start,
            cloud::login_poll,
            cloud::login_cancel,
            cloud::logout,
            cloud::cloud_read,
            cloud::cloud_analyse,
            cloud::cloud_cancel,
            cloud::cloud_report,
            cloud::connect_github,
            cloud_run::cloud_run_start,
            cloud_run::cloud_run_status,
            cloud_run::cloud_run_confirm,
            cloud_run::cloud_run_cancel,
            cloud::open_account,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start CoreTrace desktop");
}
