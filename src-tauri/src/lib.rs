pub mod ask;
pub mod audio;
pub mod calendar;
pub mod chat_model;
pub mod chunker;
pub mod commands;
pub mod db;
pub mod events;
pub mod llm;
pub mod local_llm;
pub mod model_manager;
pub mod notes;
pub mod permissions;
pub mod search;
pub mod secrets;
pub mod session;
pub mod settings;
pub mod shortcut;
pub mod transcribe;
pub mod tray;
pub mod types;

use calendar::service::CalendarService;
use commands::{AppState, RealEngines};
use events::EventSink;
use secrets::SecretStore;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Builder, Emitter, Manager, Runtime};
use tauri_plugin_deep_link::DeepLinkExt;

/// Sends backend events to every window.
pub struct TauriSink<R: Runtime>(pub AppHandle<R>);

impl<R: Runtime> EventSink for TauriSink<R> {
    fn emit(&self, name: &str, payload: serde_json::Value) {
        if let Err(err) = self.0.emit(name, payload) {
            eprintln!("cannot send event {name}: {err}");
        }
    }
}

/// Adds the Morsel commands to a Tauri builder.
pub fn configure<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| shortcut::on_shortcut(app, event.state()))
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::start_meeting,
            commands::pause_meeting,
            commands::resume_meeting,
            commands::stop_meeting,
            commands::save_user_notes,
            commands::get_meeting,
            commands::list_meetings,
            commands::list_templates,
            commands::get_settings,
            commands::save_settings,
            commands::set_api_key,
            commands::has_api_key,
            commands::write_notes,
            commands::cancel_notes,
            commands::export_note,
            commands::test_notes_key,
            commands::model_status,
            commands::download_model,
            commands::notes_model_status,
            commands::download_notes_model,
            commands::search_model_status,
            commands::download_search_model,
            commands::audio_size,
            commands::delete_audio,
            commands::search_notes,
            commands::list_people,
            commands::delete_meeting,
            commands::save_template,
            commands::duplicate_template,
            commands::delete_template,
            commands::reset_template,
            commands::ask,
            commands::list_asks,
            commands::get_ask,
            commands::usage_summary,
            commands::data_info,
            commands::export_all,
            commands::delete_all_data,
            permissions::microphone_access,
            permissions::request_microphone,
            permissions::request_system_audio,
            permissions::open_privacy_settings,
            calendar::service::calendar_status,
            calendar::service::connect_calendar,
            calendar::service::disconnect_calendar,
            calendar::service::refresh_calendar,
            calendar::service::upcoming_events,
            calendar::reminder::reminder_event,
            calendar::reminder::start_from_reminder,
            calendar::reminder::dismiss_reminder,
            shortcut::set_global_shortcut,
        ])
}

/// Opens the database, marks interrupted meetings, and creates the app state.
fn setup<R: Runtime>(app: &mut tauri::App<R>) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    let db = Arc::new(Mutex::new(db::open(&data_dir.join("morsel.db"))?));
    let interrupted = session::recover(&db)?;
    if interrupted > 0 {
        eprintln!("marked {interrupted} meeting(s) as interrupted");
    }
    let http = reqwest::Client::new();
    // Each build gets a new ad-hoc signature, so the Keychain would ask for the password after
    // each update. The keys live in an owner-only file, and older Keychain keys move there once.
    let secrets: Arc<dyn SecretStore> = Arc::new(secrets::open_file_store(
        &data_dir.join("secrets.json"),
        &secrets::KeychainStore,
    ));
    // Whisper Turbo has its own folder in here. Older versions also put Parakeet here.
    let models_root = transcribe::model_download::models_root(&data_dir);
    transcribe::model_download::remove_old_models(&models_root);
    let notes_model = Arc::new(model_manager::ModelManager::new(
        Box::new(|path| local_llm::LocalLlm::load(path).map(Arc::new)),
        model_manager::IDLE,
    ));
    let engines = Arc::new(RealEngines::new(
        models_root.clone(),
        http.clone(),
        secrets.clone(),
        notes_model.clone(),
    ));
    let sink = Arc::new(TauriSink(app.handle().clone()));
    let calendar = Arc::new(CalendarService::new(
        db.clone(),
        secrets.clone(),
        http.clone(),
        calendar::composio::BASE_URL,
        sink.clone(),
    ));
    app.manage(calendar.clone());
    app.manage(AppState::new(
        db,
        secrets,
        http,
        sink,
        engines,
        data_dir,
        commands::LocalModels {
            root: models_root,
            notes_model,
            search_model: Arc::new(model_manager::ModelManager::new(
                Box::new(|path| search::embed::LocalEmbedder::load(path).map(Arc::new)),
                model_manager::EMBED_IDLE,
            )),
        },
    ));
    app.state::<AppState>().start_indexing();
    start_after_jobs(app.handle().clone())?;
    start_calendar_poll(calendar.clone());
    app.manage(calendar::reminder::ReminderState::default());
    let saved_shortcut = app.state::<AppState>().settings()?.global_shortcut;
    if let Err(err) = shortcut::register(app.handle(), &saved_shortcut) {
        eprintln!("cannot register the global shortcut {saved_shortcut}: {err}");
    }
    calendar::reminder::start_reminder_loop(app.handle().clone());
    if let Err(err) = tray::setup(app.handle()) {
        eprintln!("cannot create the menu bar icon: {err}");
    }
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        let from_calendar = event
            .urls()
            .iter()
            .any(|u| u.scheme() == "morsel" && u.host_str() == Some("calendar"));
        if from_calendar {
            show_main(&handle);
            let cal = calendar.clone();
            tauri::async_runtime::spawn(async move {
                cal.poll_once(chrono::Utc::now().timestamp_millis()).await;
            });
        }
    });
    Ok(())
}

/// Queues the after-mode meetings that a quit or a crash left, and starts the after-mode worker.
fn start_after_jobs<R: Runtime>(
    handle: tauri::AppHandle<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    handle.state::<AppState>().queue_unfinished_after_jobs()?;
    tauri::async_runtime::spawn(async move {
        handle.state::<AppState>().run_after_jobs().await;
    });
    Ok(())
}

/// Reads the calendars now and then every 5 minutes.
fn start_calendar_poll(calendar: Arc<CalendarService>) {
    tauri::async_runtime::spawn(async move {
        loop {
            calendar
                .poll_once(chrono::Utc::now().timestamp_millis())
                .await;
            tokio::time::sleep(std::time::Duration::from_secs(5 * 60)).await;
        }
    });
}

/// Shows and focuses the main window.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// What closing a window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Keep the window and hide it, so that the menu bar icon can bring it back.
    Hide,
    /// Close it as usual.
    Allow,
}

/// On macOS, closing the main window hides it: Morsel keeps running in the menu bar.
/// Other windows (the reminder) and other systems close as before.
/// Keep in step with `closeHidesWindow` in `src/lib/window.ts`.
pub fn close_action(label: &str, macos: bool) -> CloseAction {
    if macos && label == "main" {
        CloseAction::Hide
    } else {
        CloseAction::Allow
    }
}

/// What to do when the app is about to exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitAction {
    Allow,
    /// Stop a running recording, then exit.
    BeginQuit,
    /// A quit is already running.
    Wait,
}

/// An exit with a code was asked for by code: the tray quit (after the recording stopped) or the
/// update restart. An exit without a code is Cmd+Q or the last window closing: the recording must
/// stop before the app exits.
pub fn exit_action(code: Option<i32>, quitting: bool) -> ExitAction {
    match (code, quitting) {
        (Some(_), _) => ExitAction::Allow,
        (None, false) => ExitAction::BeginQuit,
        (None, true) => ExitAction::Wait,
    }
}

fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if close_action(&label, cfg!(target_os = "macos")) == CloseAction::Hide => {
            api.prevent_close();
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.hide();
            }
        }
        // A click on the Dock icon, with the main window hidden, brings it back.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => show_main(app),
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            match exit_action(code, tray::is_quitting()) {
                ExitAction::Allow => {}
                ExitAction::BeginQuit => {
                    api.prevent_exit();
                    tray::request_quit(app);
                }
                ExitAction::Wait => api.prevent_exit(),
            }
        }
        // Every exit ends here: Cmd+Q, the tray quit, the update restart. llama.cpp's Metal device
        // asserts at process exit if a model is alive, so free them first.
        tauri::RunEvent::Exit => {
            if let Some(state) = app.try_state::<AppState>() {
                state.free_models();
            }
        }
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The updater reads its public key from tauri.conf.json, so only the real app adds it.
    // The test builder in `configure` has no updater config.
    configure(tauri::Builder::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(on_run_event);
}

#[cfg(test)]
mod tests {
    #[test]
    fn app_builds() {
        let app = super::configure(tauri::test::mock_builder())
            .build(tauri::test::mock_context(tauri::test::noop_assets()));
        assert!(app.is_ok());
    }

    use super::{CloseAction, ExitAction, close_action, exit_action};

    #[test]
    fn closing_the_main_window_on_macos_hides_it() {
        assert_eq!(close_action("main", true), CloseAction::Hide);
    }

    #[test]
    fn closing_the_main_window_elsewhere_stays_as_it_was() {
        assert_eq!(close_action("main", false), CloseAction::Allow);
    }

    #[test]
    fn closing_the_reminder_window_is_never_hidden() {
        assert_eq!(close_action("reminder", true), CloseAction::Allow);
        assert_eq!(close_action("reminder", false), CloseAction::Allow);
    }

    #[test]
    fn an_exit_with_a_code_is_allowed() {
        // `app.exit(0)` from the tray, and the update restart (`RESTART_EXIT_CODE`).
        assert_eq!(exit_action(Some(0), false), ExitAction::Allow);
        assert_eq!(exit_action(Some(0), true), ExitAction::Allow);
        assert_eq!(
            exit_action(Some(tauri::RESTART_EXIT_CODE), false),
            ExitAction::Allow
        );
    }

    #[test]
    fn an_exit_without_a_code_runs_the_quit_steps_once() {
        // Cmd+Q, or the last window closing: stop a recording first, then exit.
        assert_eq!(exit_action(None, false), ExitAction::BeginQuit);
        assert_eq!(exit_action(None, true), ExitAction::Wait);
    }

    /// The command names inside the first `[ ... ]` after `marker`, without module paths.
    fn names_after(source: &str, marker: &str) -> std::collections::BTreeSet<String> {
        let start = source.find(marker).expect("marker") + marker.len();
        let body = &source[start..];
        let body = &body[body.find('[').expect("[") + 1..body.find(']').expect("]")];
        body.split(',')
            .map(|s| s.trim().trim_matches('"').rsplit("::").next().unwrap_or("").to_owned())
            .filter(|s| !s.is_empty())
            .collect()
    }

    /// Tauri refuses a command with "not allowed by ACL" unless `build.rs` lists it
    /// and a capability allows it. This test finds a missing entry before the app runs.
    #[test]
    fn each_command_is_listed_and_allowed() {
        let handler = names_after(include_str!("lib.rs"), "generate_handler!");
        let listed = names_after(include_str!("../build.rs"), "COMMANDS: &[&str] = &");
        let mut allowed = std::collections::BTreeSet::new();
        for file in [
            include_str!("../capabilities/default.json"),
            include_str!("../capabilities/reminder.json"),
        ] {
            let caps: serde_json::Value = serde_json::from_str(file).expect("capability JSON");
            for p in caps["permissions"].as_array().expect("permissions") {
                if let Some(name) = p.as_str().and_then(|s| s.strip_prefix("allow-")) {
                    allowed.insert(name.replace('-', "_"));
                }
            }
        }
        let not_listed: Vec<_> = handler.difference(&listed).collect();
        let not_allowed: Vec<_> = handler.difference(&allowed).collect();
        assert!(not_listed.is_empty(), "add to COMMANDS in build.rs: {not_listed:?}");
        assert!(not_allowed.is_empty(), "add allow-<name> to a capability: {not_allowed:?}");
    }
}
