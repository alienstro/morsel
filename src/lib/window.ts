type Internals = { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } };

/** The label of this Tauri window. Tests and plain browsers get "main". */
export function windowLabel(): string {
  return (window as unknown as Internals).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main";
}

/**
 * Whether closing the main window only hides it. The backend does that on macOS, so that the menu
 * bar icon keeps Morsel running; the close handler must then stop Tauri from destroying the window.
 * Keep in step with `close_action` in `src-tauri/src/lib.rs`.
 */
export function closeHidesWindow(userAgent: string = navigator.userAgent): boolean {
  return /Macintosh|Mac OS X/.test(userAgent);
}
