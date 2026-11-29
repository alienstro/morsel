//! The menu bar icon: open Morsel, start, pause, resume or stop a note, and quit.

use crate::commands::AppState;
use crate::events::STATUS;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Listener, Manager, Runtime};

const TRAY_ID: &str = "morsel";
/// A monochrome "template" image: macOS draws it right in light and dark menu bars.
const ICON: &[u8] = include_bytes!("../icons/trayTemplate@2x.png");

/// What the menu bar icon knows about the recording.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecState {
    Idle,
    Recording,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    Open,
    Start,
    Pause,
    Resume,
    Stop,
    Quit,
}

impl TrayAction {
    fn id(self) -> &'static str {
        match self {
            TrayAction::Open => "open",
            TrayAction::Start => "start",
            TrayAction::Pause => "pause",
            TrayAction::Resume => "resume",
            TrayAction::Stop => "stop",
            TrayAction::Quit => "quit",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        [
            TrayAction::Open,
            TrayAction::Start,
            TrayAction::Pause,
            TrayAction::Resume,
            TrayAction::Stop,
            TrayAction::Quit,
        ]
        .into_iter()
        .find(|a| a.id() == id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    Item(TrayAction, &'static str),
    Separator,
}

/// The menu for a recording state. "Start a note" is only there when no meeting records, so
/// that Morsel never starts a second meeting.
pub fn menu_items(state: RecState) -> Vec<Entry> {
    let mut items = vec![Entry::Item(TrayAction::Open, "Open Morsel"), Entry::Separator];
    match state {
        RecState::Idle => items.push(Entry::Item(TrayAction::Start, "Start a note")),
        RecState::Recording => {
            items.push(Entry::Item(TrayAction::Pause, "Pause recording"));
            items.push(Entry::Item(TrayAction::Stop, "Stop recording"));
        }
        RecState::Paused => {
            items.push(Entry::Item(TrayAction::Resume, "Resume recording"));
            items.push(Entry::Item(TrayAction::Stop, "Stop recording"));
        }
    }
    items.push(Entry::Separator);
    items.push(Entry::Item(TrayAction::Quit, "Quit Morsel"));
    items
}

/// The text next to the icon: a dot while a recording runs, a pause sign while it waits.
pub fn title(state: RecState) -> Option<&'static str> {
    match state {
        RecState::Idle => None,
        RecState::Recording => Some("●"),
        RecState::Paused => Some("⏸"),
    }
}

fn build_menu<R: Runtime>(app: &AppHandle<R>, state: RecState) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    for entry in menu_items(state) {
        match entry {
            Entry::Item(action, label) => {
                menu.append(&MenuItem::with_id(app, action.id(), label, true, None::<&str>)?)?
            }
            Entry::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
        }
    }
    Ok(menu)
}

/// Makes the refreshes run one after another, so an older state never lands after a newer one.
static REFRESH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Shows the state of the recording in the icon and in its menu.
async fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let _turn = REFRESH.lock().await;
    let state = app.state::<AppState>().recording_state().await;
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_menu(app, state) {
        Ok(menu) => {
            let _ = tray.set_menu(Some(menu));
        }
        Err(err) => eprintln!("cannot build the menu bar menu: {err}"),
    }
    let _ = tray.set_title(title(state));
}

static QUITTING: AtomicBool = AtomicBool::new(false);
/// How long the open meeting screen gets to save typed notes after the close request.
const FLUSH_GRACE: std::time::Duration = std::time::Duration::from_millis(1000);

/// True for the first caller only, so that a quit runs its steps one time.
fn claim_quit() -> bool {
    !QUITTING.swap(true, Ordering::SeqCst)
}

pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// Starts the quit, from the menu or from Cmd+Q. A second request while one runs does nothing.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    if !claim_quit() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move { quit(&app).await });
}

/// Stops a running recording so that its audio files get their final header, lets the
/// main window save the typed notes, then exits. Closing the window no longer exits the app, so
/// this exits itself.
async fn quit<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<AppState>().recording_state().await != RecState::Idle
        && let Err(err) = app.state::<AppState>().stop_meeting().await
    {
        eprintln!("cannot stop the recording before quit: {err}");
    }
    if let Some(main) = app.get_webview_window("main")
        && main.close().is_ok()
    {
        // The meeting screen saves its notes when it gets the close request. A minimized window
        // can report that it is not visible, so do not skip the request for that.
        tokio::time::sleep(FLUSH_GRACE).await;
    }
    // Free the models off the async thread; `RunEvent::Exit` frees again, which does not wait again.
    let freeing = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        freeing.state::<AppState>().free_models();
    })
    .await;
    app.exit(0);
}

fn run_action<R: Runtime>(app: &AppHandle<R>, action: TrayAction) {
    let app = app.clone();
    match action {
        TrayAction::Open => crate::show_main(&app),
        TrayAction::Quit => request_quit(&app),
        TrayAction::Start => {
            tauri::async_runtime::spawn(async move { crate::shortcut::start_or_open(&app).await });
        }
        TrayAction::Pause | TrayAction::Resume | TrayAction::Stop => {
            tauri::async_runtime::spawn(async move {
                let meetings = app.state::<AppState>();
                let done = match action {
                    TrayAction::Pause => meetings.pause_meeting().await,
                    TrayAction::Resume => meetings.resume_meeting().await,
                    _ => meetings.stop_meeting().await.map(|_| ()),
                };
                if let Err(err) = done {
                    eprintln!("the menu bar action failed: {err}");
                }
                refresh(&app).await;
            });
        }
    }
}

/// Creates the icon, and keeps its menu in step with the recording.
pub fn setup<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::from_bytes(ICON)?)
        .icon_as_template(true)
        .tooltip("Morsel")
        .menu(&build_menu(app, RecState::Idle)?)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| {
            if let Some(action) = TrayAction::from_id(event.id().as_ref()) {
                run_action(app, action);
            }
        })
        .build(app)?;
    // Every start, pause, resume and stop sends a status, from the window, the shortcut or here.
    let handle = app.clone();
    app.listen(STATUS, move |_| {
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move { refresh(&handle).await });
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actions(state: RecState) -> Vec<TrayAction> {
        menu_items(state)
            .into_iter()
            .filter_map(|e| match e {
                Entry::Item(a, _) => Some(a),
                Entry::Separator => None,
            })
            .collect()
    }

    fn label(state: RecState, action: TrayAction) -> Option<&'static str> {
        menu_items(state).into_iter().find_map(|e| match e {
            Entry::Item(a, l) if a == action => Some(l),
            _ => None,
        })
    }

    #[test]
    fn idle_menu_offers_start() {
        use TrayAction::*;
        assert_eq!(actions(RecState::Idle), vec![Open, Start, Quit]);
        assert_eq!(label(RecState::Idle, Start), Some("Start a note"));
    }

    #[test]
    fn recording_menu_offers_pause_and_stop_but_never_start() {
        use TrayAction::*;
        assert_eq!(actions(RecState::Recording), vec![Open, Pause, Stop, Quit]);
        assert_eq!(label(RecState::Recording, Pause), Some("Pause recording"));
        assert_eq!(label(RecState::Recording, Stop), Some("Stop recording"));
    }

    #[test]
    fn paused_menu_offers_resume_and_stop_but_never_start() {
        use TrayAction::*;
        assert_eq!(actions(RecState::Paused), vec![Open, Resume, Stop, Quit]);
        assert_eq!(label(RecState::Paused, Resume), Some("Resume recording"));
    }

    #[test]
    fn every_menu_opens_and_quits() {
        for state in [RecState::Idle, RecState::Recording, RecState::Paused] {
            assert_eq!(label(state, TrayAction::Open), Some("Open Morsel"));
            assert_eq!(label(state, TrayAction::Quit), Some("Quit Morsel"));
        }
    }

    #[test]
    fn the_title_shows_a_running_recording() {
        assert_eq!(title(RecState::Idle), None);
        assert!(title(RecState::Recording).is_some());
        assert_ne!(title(RecState::Paused), title(RecState::Recording));
    }

    #[test]
    fn quit_runs_its_steps_only_once() {
        QUITTING.store(false, Ordering::SeqCst);
        assert!(claim_quit());
        assert!(!claim_quit());
        assert!(is_quitting());
        QUITTING.store(false, Ordering::SeqCst);
    }

    #[test]
    fn action_ids_round_trip() {
        for state in [RecState::Idle, RecState::Recording, RecState::Paused] {
            for a in actions(state) {
                assert_eq!(TrayAction::from_id(a.id()), Some(a));
            }
        }
        assert_eq!(TrayAction::from_id("nope"), None);
    }
}
