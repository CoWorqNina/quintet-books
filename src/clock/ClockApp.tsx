import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { formatMinutes, formatShiftTime } from "../../shared/timeclock";
import { supabase } from "../lib/supabase";
import "./clock.css";

// The shared time clock tablet (/clock). No menu, no links: tap your name, enter your code,
// pick today's role, take a photo, time in or out. The tablet uses its own pass (set up once by
// an admin), which the server accepts only for the time clock.

const TOKEN_KEY = "ggc-clock-device";
const IDLE_MS = 45_000;

type Staff = { id: number; name: string; timedIn: boolean; hasCode?: boolean };
type Role = { code: string; name: string; group: string; shiftHours: number };
type Verified = { name: string; action: "in" | "out"; scheduledStart: string | null; openRole: string | null; roles: Role[] };
type Done = { action: "in" | "out"; name: string; at: string; roleName: string; scheduledStart?: string | null; lateMinutes?: number; shiftHours?: number; workedMinutes?: number; overMinutes?: number };

type Screen =
  | { at: "names" }
  | { at: "code"; who: Staff; code: string; error?: string; busy?: boolean }
  | { at: "role"; who: Staff; pin: string; v: Verified }
  | { at: "photo"; who: Staff; pin: string; v: Verified; role: Role | null }
  | { at: "done"; d: Done };

class ClockError extends Error {
  constructor(message: string, readonly setup = false) {
    super(message);
  }
}

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

async function clockApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/clock${path}`, { ...init, headers: { "X-Clock-Device": readToken() ?? "", ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ClockError(body.error ?? "Something went wrong. Try again.", !!body.setup);
  return body as T;
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" });
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

export default function ClockApp() {
  const [hasToken, setHasToken] = useState(() => !!readToken());
  if (!hasToken) return <Setup onDone={() => setHasToken(true)} />;
  return <Kiosk onUnpaired={() => setHasToken(false)} />;
}

function Header() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <header className="kc-head">
      <img src="/logo.png" alt="Go Go Chicken" />
      <div>
        <div className="kc-clock">{now.toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Manila" })}</div>
        <div className="kc-date">{now.toLocaleDateString("en-PH", { weekday: "long", month: "long", day: "numeric", timeZone: "Asia/Manila" })}</div>
      </div>
    </header>
  );
}

function Kiosk({ onUnpaired }: { onUnpaired: () => void }) {
  const [staff, setStaff] = useState<Staff[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [screen, setScreen] = useState<Screen>({ at: "names" });
  const [noCode, setNoCode] = useState<string | null>(null);
  const idle = useRef<ReturnType<typeof setTimeout>>(undefined);

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ClockError && e.setup) {
        try {
          localStorage.removeItem(TOKEN_KEY);
        } catch {
          /* ignore */
        }
        onUnpaired();
      }
      return e instanceof Error ? e.message : "Something went wrong.";
    },
    [onUnpaired],
  );

  const loadStaff = useCallback(() => {
    clockApi<Staff[]>("/staff")
      .then((s) => {
        setStaff(s);
        setLoadError(null);
      })
      .catch((e) => setLoadError(fail(e)));
  }, [fail]);

  useEffect(() => {
    loadStaff();
    const t = setInterval(loadStaff, 60_000);
    return () => clearInterval(t);
  }, [loadStaff]);

  // Back to the names when nobody touches the screen for a while (and soon after "done").
  const home = useCallback(() => {
    setScreen({ at: "names" });
    setNoCode(null);
    loadStaff();
  }, [loadStaff]);
  useEffect(() => {
    const arm = () => {
      clearTimeout(idle.current);
      if (screen.at !== "names") idle.current = setTimeout(home, screen.at === "done" ? 6000 : IDLE_MS);
    };
    arm();
    window.addEventListener("pointerdown", arm);
    window.addEventListener("keydown", arm);
    return () => {
      clearTimeout(idle.current);
      window.removeEventListener("pointerdown", arm);
      window.removeEventListener("keydown", arm);
    };
  }, [screen, home]);

  async function press(s: Extract<Screen, { at: "code" }>, key: string) {
    if (s.busy) return;
    const code = key === "back" ? s.code.slice(0, -1) : (s.code + key).slice(0, 4);
    if (code.length < 4) return setScreen({ ...s, code, error: undefined });
    setScreen({ ...s, code, busy: true, error: undefined });
    try {
      const v = await clockApi<Verified>("/verify", { method: "POST", body: JSON.stringify({ employeeId: s.who.id, pin: code }) });
      setScreen(v.action === "in" ? { at: "role", who: s.who, pin: code, v } : { at: "photo", who: s.who, pin: code, v, role: null });
    } catch (e) {
      setScreen({ ...s, code: "", busy: false, error: fail(e) });
    }
  }

  useEffect(() => {
    if (screen.at !== "code") return;
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(screen, e.key);
      if (e.key === "Backspace") press(screen, "back");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const back = <button className="kc-back" onClick={home}>‹ Not you? Back</button>;
  const who = (s: Staff, line?: string) => (
    <div className="kc-who">
      <span className="kc-av">{initials(s.name)}</span>
      <div>
        <div className="kc-nm">{s.name}</div>
        {line && <div className="kc-st">{line}</div>}
      </div>
    </div>
  );
  const shiftLine = (v: Verified) => `${v.action === "out" ? "Timing out" : "Timing in"} · ${v.scheduledStart ? `your shift starts ${formatShiftTime(v.scheduledStart)}` : "not on today's schedule"}`;

  return (
    <div className="kc">
      <Header />
      <main className="kc-main">
        {screen.at === "names" && (
          <>
            <h1>Tap your name</h1>
            <p className="kc-sub">Then enter your code to time in or out.</p>
            {loadError && <p className="kc-err">{loadError}</p>}
            {!staff && !loadError && <p className="kc-sub">Loading…</p>}
            {staff?.length === 0 && <p className="kc-sub">No one is set up yet. Staff come from the People list in GGC Books; an admin sets their codes in Time clock › Staff.</p>}
            {noCode && (
              <p className="kc-err" role="alert">
                {noCode}, you don't have a code yet. Ask the admin team to set your 4-digit code in GGC Books, then try again.
              </p>
            )}
            <div className="kc-grid">
              {staff?.map((s) => (
                <button
                  key={s.id}
                  className={s.hasCode === false ? "kc-tile nocode" : "kc-tile"}
                  onClick={() => (s.hasCode === false ? setNoCode(s.name) : (setNoCode(null), setScreen({ at: "code", who: s, code: "" })))}
                >
                  <span className="kc-av">{initials(s.name)}</span>
                  <span className="kc-nm">{s.name}</span>
                  <span className={s.timedIn ? "kc-st in" : "kc-st"}>{s.timedIn ? "● Timed in" : s.hasCode === false ? "No code yet" : "\u00a0"}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {screen.at === "code" && (
          <div className="kc-screen">
            {back}
            {who(screen.who)}
            <h1>Enter your code</h1>
            <div className="kc-dots" aria-label={`${screen.code.length} of 4 digits`}>
              {[0, 1, 2, 3].map((i) => (
                <i key={i} className={i < screen.code.length ? "on" : ""} />
              ))}
            </div>
            <p className="kc-err center">{screen.busy ? "Checking…" : screen.error ?? " "}</p>
            <div className="kc-pad">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "back"].map((k) =>
                k === "" ? (
                  <span key="blank" />
                ) : (
                  <button key={k} onClick={() => press(screen, k)} disabled={screen.busy} aria-label={k === "back" ? "Delete" : k}>
                    {k === "back" ? "⌫" : k}
                  </button>
                ),
              )}
            </div>
          </div>
        )}

        {screen.at === "role" && (
          <div className="kc-screen">
            {back}
            {who(screen.who, shiftLine(screen.v))}
            <h1>What's your role today?</h1>
            {screen.v.roles.length === 0 && <p className="kc-err">No roles are set up for you. Ask an admin.</p>}
            {[...new Set(screen.v.roles.map((r) => r.group))].map((g) => (
              <section key={g}>
                <h2 className="kc-grp">{g}</h2>
                <div className="kc-roles">
                  {screen.v.roles
                    .filter((r) => r.group === g)
                    .map((r) => (
                      <button key={r.code} className="kc-role" onClick={() => setScreen({ at: "photo", who: screen.who, pin: screen.pin, v: screen.v, role: r })}>
                        {r.name}
                        <small>{r.shiftHours}-hour shift</small>
                      </button>
                    ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {screen.at === "photo" && (
          <PhotoStep
            screen={screen}
            back={back}
            who={who(screen.who, shiftLine(screen.v))}
            onChangeRole={() => setScreen({ at: "role", who: screen.who, pin: screen.pin, v: screen.v })}
            onDone={(d) => setScreen({ at: "done", d })}
            onError={fail}
          />
        )}

        {screen.at === "done" && <DoneStep d={screen.d} onHome={home} />}
      </main>
    </div>
  );
}

function PhotoStep({ screen, back, who, onChangeRole, onDone, onError }: { screen: Extract<Screen, { at: "photo" }>; back: React.ReactNode; who: React.ReactNode; onChangeRole: () => void; onDone: (d: Done) => void; onError: (e: unknown) => string }) {
  const out = screen.v.action === "out";
  const video = useRef<HTMLVideoElement>(null);
  const [live, setLive] = useState(false);
  const [photo, setPhoto] = useState<{ blob: Blob; url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Live front camera; if the browser won't allow it, fall back to the tablet's camera app.
  useEffect(() => {
    let stream: MediaStream | null = null;
    let cancelled = false;
    if (!photo && navigator.mediaDevices?.getUserMedia) {
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: "user", width: { ideal: 640 } }, audio: false })
        .then((s) => {
          if (cancelled) return s.getTracks().forEach((t) => t.stop());
          stream = s;
          if (video.current) {
            video.current.srcObject = s;
            video.current.play().catch(() => undefined);
          }
          setLive(true);
        })
        .catch(() => setLive(false));
    }
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [photo]);

  useEffect(() => () => {
    if (photo) URL.revokeObjectURL(photo.url);
  }, [photo]);

  function shrink(source: CanvasImageSource, w: number, h: number) {
    const scale = Math.min(1, 480 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext("2d")!.drawImage(source, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((b) => b && setPhoto({ blob: b, url: URL.createObjectURL(b) }), "image/jpeg", 0.75);
  }
  function snap() {
    const v = video.current;
    if (v && v.videoWidth) shrink(v, v.videoWidth, v.videoHeight);
    else fileInput.current?.click();
  }
  function fromFile(f: File | undefined) {
    if (!f) return;
    const img = new Image();
    img.onload = () => {
      shrink(img, img.naturalWidth, img.naturalHeight);
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(f);
  }

  async function punch() {
    if (!photo || busy) return;
    setBusy(true);
    setError(null);
    const form = new FormData();
    form.set("employeeId", String(screen.who.id));
    form.set("pin", screen.pin);
    if (screen.role) form.set("roleCode", screen.role.code);
    form.set("photo", new File([photo.blob], "photo.jpg", { type: "image/jpeg" }));
    try {
      onDone(await clockApi<Done>("/punch", { method: "POST", body: form }));
    } catch (e) {
      setError(onError(e));
      setBusy(false);
    }
  }

  return (
    <div className="kc-screen">
      {back}
      {who}
      <h1>{out ? "Photo to time out" : "Photo to time in"}</h1>
      <p className="kc-sub">
        {out ? (
          <>Working as {screen.v.openRole}. </>
        ) : (
          <>
            Role today: <b>{screen.role?.name}</b>{" "}
            <button className="kc-chip" onClick={onChangeRole}>
              Change
            </button>{" "}
          </>
        )}
        Face the tablet{photo ? "." : " and tap the picture."}
      </p>
      <div className={photo ? "kc-shot has" : "kc-shot"} onClick={photo ? undefined : snap} role="button" tabIndex={0} aria-label="Take photo">
        {photo ? <img src={photo.url} alt="Your photo" /> : <video ref={video} playsInline muted hidden={!live} />}
        {!photo && !live && <span>Tap to take your photo</span>}
      </div>
      <input ref={fileInput} type="file" accept="image/*" capture="user" hidden onChange={(e) => fromFile(e.target.files?.[0])} />
      <p className="center">
        {photo ? (
          <button className="kc-chip" onClick={() => setPhoto(null)} disabled={busy}>
            Retake
          </button>
        ) : (
          live && (
            <button className="kc-chip" onClick={snap}>
              Take photo
            </button>
          )
        )}
      </p>
      {error && <p className="kc-err center">{error}</p>}
      <button className={out ? "kc-big out" : "kc-big"} onClick={punch} disabled={!photo || busy}>
        {busy ? "Saving…" : out ? "Time out now" : "Time in now"}
      </button>
    </div>
  );
}

function DoneStep({ d, onHome }: { d: Done; onHome: () => void }) {
  const out = d.action === "out";
  const first = d.name.split(" ")[0];
  return (
    <div className="kc-screen kc-done">
      <div className={out ? "kc-tick out" : "kc-tick"}>✓</div>
      <h1>{out ? `See you, ${first}` : `Good to see you, ${first}`}</h1>
      <div className="kc-time">{fmtTime(d.at)}</div>
      <p className="kc-sub">
        {out ? (
          <>
            Timed out. You worked {formatMinutes(d.workedMinutes ?? 0)} of your {d.shiftHours}-hour shift as {d.roleName}.
            {(d.overMinutes ?? 0) >= 15 && <span className="kc-late"> {formatMinutes(d.overMinutes!)} past your shift; overtime counts once a supervisor approves it.</span>}
          </>
        ) : (
          <>
            Timed in as {d.roleName}.
            {d.scheduledStart && (d.lateMinutes ?? 0) > 0 && <span className="kc-late"> {formatMinutes(d.lateMinutes!)} late for your {formatShiftTime(d.scheduledStart)} shift.</span>}
            {!d.scheduledStart && <span className="kc-late"> You're not on today's schedule.</span>}
          </>
        )}
      </p>
      <button className="kc-big" onClick={onHome} style={{ maxWidth: 260 }}>
        Done
      </button>
    </div>
  );
}

// One-time setup: an admin signs in on the tablet; the tablet gets its time-clock pass and the
// admin is signed straight back out, so the tablet never holds an admin login.
function Setup({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("Counter tablet");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error || !data.session) throw new Error("Wrong email or password.");
      const res = await fetch("/api/time/devices", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session.access_token}` }, body: JSON.stringify({ name }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(res.status === 403 ? "Only an Admin, Supervisor or Owner can set up the time clock." : body.error ?? "Setup failed.");
      localStorage.setItem(TOKEN_KEY, body.token);
      onDone();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Setup failed.");
    } finally {
      await supabase.auth.signOut().catch(() => undefined);
      setBusy(false);
    }
  }

  return (
    <div className="kc">
      <Header />
      <main className="kc-main">
        <form className="kc-setup" onSubmit={submit}>
          <h1>Set up this tablet as the time clock</h1>
          <p className="kc-sub">An Admin, Supervisor or Owner signs in once. The tablet then only shows the time clock, and you're signed out right away.</p>
          <label>
            Tablet name
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label>
            Your email
            <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <label>
            Password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
          {message && <p className="kc-err">{message}</p>}
          <button className="kc-big" type="submit" disabled={busy}>
            {busy ? "Setting up…" : "Set up time clock"}
          </button>
        </form>
      </main>
    </div>
  );
}
