import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { closeHidesWindow } from "../../lib/window";
import { Link, useNavigate, useParams } from "react-router";
import {
  api, clock, errorMessage, onLevels, onStatus, onTranscript,
  type MeetingDetail, type MeetingStatus, type MeetingSummary, type TranscriptLine,
} from "../../lib/api";
import { formatWhen } from "../../lib/dates";
import { Notepad } from "./Notepad";
import { TranscriptPanel } from "./TranscriptPanel";
import "./meeting.css";

const SAVE_DELAY_MS = 2000;
const LIVE: MeetingStatus[] = ["recording", "paused"];
// The next mount reads the meeting after this save ends, so it shows the newest notes (issue #17).
let leaveSave: Promise<void> = Promise.resolve();

type Pauses = { pausedMs: number; pausedAt: number | null };
const NO_PAUSES: Pauses = { pausedMs: 0, pausedAt: null };

// The backend keeps no paused time, so the window keeps it; it survives a reload (issue #27).
// The key has startedAt because SQLite can give a deleted meeting's id to a new meeting.
function pauseKey(id: number, startedAt: number) {
  return `morsel.pauses.${id}.${startedAt}`;
}

function loadPauses(key: string): Pauses {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? NO_PAUSES;
  } catch {
    return NO_PAUSES;
  }
}

function trackPause(key: string, status: MeetingStatus, at: number) {
  const p = loadPauses(key);
  let next: Pauses;
  if (status === "paused" && p.pausedAt === null) next = { ...p, pausedAt: at };
  else if (status === "recording" && p.pausedAt !== null) next = { pausedMs: p.pausedMs + at - p.pausedAt, pausedAt: null };
  else return;
  try {
    sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Without storage, the clock counts the paused time, as before (issue #27).
  }
}

function Bars({ level }: { level: number }) {
  const heights = [0.5, 1, 0.7].map((f) => Math.max(2, Math.min(10, Math.round(level * 40 * f))));
  return (
    <span aria-hidden="true" className="bars">
      {heights.map((h, i) => <span key={i} style={{ height: h }} />)}
    </span>
  );
}

export function MeetingScreen() {
  const id = Number(useParams().id);
  const navigate = useNavigate();
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [meetings, setMeetings] = useState<MeetingSummary[]>([]);
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [status, setStatus] = useState<MeetingStatus>("recording");
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [levels, setLevels] = useState({ you: 0, others: 0 });
  const [showTranscript, setShowTranscript] = useState(true);
  const [now, setNow] = useState(Date.now());
  const notesRef = useRef("");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startedAt = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    startedAt.current = null;
    leaveSave.then(() => api.getMeeting(id)).then((d) => {
      if (!alive) return;
      startedAt.current = d.summary.startedAt;
      setDetail(d);
      setLines(d.lines);
      setStatus(d.summary.status);
      notesRef.current = d.userNotes;
    }).catch((e) => setError(errorMessage(e)));
    api.listMeetings(8).then((m) => alive && setMeetings(m)).catch(() => {});
    const unlisten = [
      onTranscript((line) => line.meetingId === id && setLines((prev) => [...prev, line])),
      onStatus((e) => {
        if (e.meetingId !== id) return;
        const at = Date.now();
        if (startedAt.current !== null) trackPause(pauseKey(id, startedAt.current), e.status, at);
        setNow(at);
        setStatus(e.status);
        if (e.warning) setWarning(e.warning);
      }),
      onLevels((l) => setLevels(l)),
    ];
    return () => {
      alive = false;
      unlisten.forEach((p) => p.then((off) => off()));
    };
  }, [id]);

  useEffect(() => {
    if (status !== "recording") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [status]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        setShowTranscript((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Save typed notes that wait for the timer when the user leaves, reloads or closes (issue #17).
  useEffect(() => {
    const flush = () => {
      if (!saveTimer.current) return leaveSave;
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
      // No screen is left to show the error, and a rejection stops the window close.
      leaveSave = api.saveUserNotes(id, notesRef.current).catch((e) => console.error(e));
      return leaveSave;
    };
    const onUnload = () => void flush();
    window.addEventListener("beforeunload", onUnload);
    let offClose = Promise.resolve(() => {});
    try {
      offClose = getCurrentWindow().onCloseRequested(async (event) => {
        await flush();
        // Tauri destroys the window after this handler unless told not to. On macOS the backend
        // hides it instead, so that it can come back from the menu bar icon.
        if (closeHidesWindow()) event.preventDefault();
      }).catch(() => () => {});
    } catch {
      // Not in the Tauri webview, for example the browser stand-in.
    }
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      offClose.then((off) => off());
      void flush();
    };
  }, [id]);

  const saveNow = useCallback(async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    await api.saveUserNotes(id, notesRef.current);
  }, [id]);

  const onNotesChange = (text: string) => {
    notesRef.current = text;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveNow().catch((e) => setError(errorMessage(e)));
    }, SAVE_DELAY_MS);
  };

  const run = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const stopAndWrite = () => run(async () => {
    await saveNow();
    const timing = LIVE.includes(status) ? await api.stopMeeting() : "live";
    if (timing !== "after") await api.writeNotes(id, detail!.summary.templateId);
    navigate(`/meeting/${id}/writing`);
  });

  if (!detail) {
    return <p className="muted" style={{ padding: 32 }}>{error ?? "Loading the meeting…"}</p>;
  }

  const live = LIVE.includes(status);
  const pauses = loadPauses(pauseKey(id, detail.summary.startedAt));
  const elapsed = clock(Math.max(0, (pauses.pausedAt ?? now) - detail.summary.startedAt - pauses.pausedMs));

  return (
    <div className="meeting">
      <div className="titlebar" data-tauri-drag-region />
      <div className="meeting-body">
        <nav aria-label="Meetings" className="meeting-nav">
          <Link to="/" className="brand meeting-brand">Morsel</Link>
          <div className="nav-group">
            <div className="nav-label">Meetings</div>
            {meetings.map((m) => (
              <Link key={m.id} to={m.id === id ? `/meeting/${m.id}` : `/note/${m.id}`} aria-current={m.id === id ? "page" : undefined} className="nav-link">
                {m.id === id && live && <span aria-hidden="true" className="dot" />}
                <span className="truncate">{m.title}</span>
              </Link>
            ))}
          </div>
        </nav>

        <main className="meeting-main">
          <div className="meeting-card">
            <div className="toolbar">
              <div role="status" className="rec-status">
                {live ? (
                  <>
                    <span aria-hidden="true" className="dot" />
                    <span className="rec-label">{status === "paused" ? "Paused" : "Recording"}</span>
                    <span className="muted tabular">{elapsed}</span>
                    <span className="muted level">You <Bars level={levels.you} /></span>
                    <span className="muted level">Others <Bars level={levels.others} /></span>
                  </>
                ) : (
                  <span className="muted">This meeting is not recording.</span>
                )}
                {warning && <span className="warning">{warning}</span>}
              </div>
              <span style={{ flexGrow: 1 }} />
              {!showTranscript && (
                <button type="button" className="btn" aria-expanded="false" aria-controls="tx-panel" onClick={() => setShowTranscript(true)}>
                  Show transcript <kbd>⌘T</kbd>
                </button>
              )}
              {live && (
                <button type="button" className="btn" onClick={() => run(status === "paused" ? api.resumeMeeting : api.pauseMeeting)}>
                  {status === "paused" ? "Resume" : "Pause"}
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={stopAndWrite}>
                {live ? "Stop and write notes" : "Write notes"}
              </button>
            </div>
            {error && <p role="alert" className="error-text">{error}</p>}
            <article className="meeting-article">
              <h1 className="serif meeting-title">{detail.summary.title}</h1>
              <div className="meeting-meta muted">
                <span>{formatWhen(detail.summary.startedAt)}</span>
                <span className="chip">{detail.summary.templateName}</span>
              </div>
              <Notepad initial={detail.userNotes} onChange={onNotesChange} />
              <p className="muted small">Write rough points. When you stop, Morsel adds the details from the transcript.</p>
            </article>
          </div>
        </main>

        {showTranscript && <TranscriptPanel meetingId={id} lines={lines} onHide={() => setShowTranscript(false)} />}
      </div>
    </div>
  );
}
