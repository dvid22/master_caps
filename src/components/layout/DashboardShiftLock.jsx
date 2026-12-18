import { useEffect, useRef, useState } from "react";
import { Lock } from "lucide-react";

/*
 * Bloqueo del módulo Dashboard:
 * - Presionar Shift en CUALQUIER módulo del panel (aunque se esté escribiendo)
 *   bloquea el Dashboard. El listener global vive en AdminLayout.
 * - Solo se tapa el Dashboard; los demás módulos siguen funcionando.
 * - Para desbloquear hay que escribir la clave.
 * El bloqueo se guarda en localStorage, así que recargar la página no lo quita.
 */
const STORAGE_KEY = "mc-dashboard-locked";
const UNLOCK_CODE = "202612";

function readLocked() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const LOCK_EVENT = "mc-dashboard-lock-change";
let memoryLocked = false;

function saveLocked(value) {
  memoryLocked = value;
  try {
    if (value) localStorage.setItem(STORAGE_KEY, "1");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // sin almacenamiento disponible: el bloqueo solo dura en esta pestaña
  }
  window.dispatchEvent(new CustomEvent(LOCK_EVENT, { detail: value }));
}

function isLockedNow() {
  return readLocked() || memoryLocked;
}

/*
 * Va en AdminLayout: escucha Shift en todo el panel y bloquea el Dashboard.
 */
export function DashboardLockShortcut() {
  const [showToast, setShowToast] = useState(false);

  useEffect(() => {
    let timer = null;

    function handleKeyDown(event) {
      if (event.key !== "Shift" || event.repeat) return;
      if (isLockedNow()) return;

      saveLocked(true);
      setShowToast(true);
      clearTimeout(timer);
      timer = setTimeout(() => setShowToast(false), 1800);
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, []);

  if (!showToast) return null;

  // Aviso visible en cualquier módulo para confirmar que se bloqueó.
  return (
    <div className="pointer-events-none fixed bottom-5 left-1/2 z-[2147483000] flex -translate-x-1/2 items-center gap-2 rounded-full bg-black px-4 py-2.5 text-[12px] font-medium text-white shadow-xl">
      <Lock size={14} />
      Dashboard bloqueado
    </div>
  );
}

export default function DashboardShiftLock() {
  const [locked, setLocked] = useState(isLockedNow);
  const [code, setCode] = useState("");
  const [error, setError] = useState(false);
  const lockedRef = useRef(locked);
  const inputRef = useRef(null);

  useEffect(() => {
    lockedRef.current = locked;

    if (locked) {
      document.activeElement?.blur?.();
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [locked]);

  useEffect(() => {
    function isLockInput(event) {
      return event.target === inputRef.current;
    }

    // Bloqueado: solo se puede escribir en el campo de la clave.
    function handleKeyDown(event) {
      if (!lockedRef.current || isLockInput(event)) return;
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
    }

    function handleLockChange(event) {
      setLocked(Boolean(event.detail));
    }

    function handleStorage(event) {
      if (event.key === STORAGE_KEY) setLocked(event.newValue === "1");
    }

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener(LOCK_EVENT, handleLockChange);
    window.addEventListener("storage", handleStorage);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener(LOCK_EVENT, handleLockChange);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  function handleSubmit(event) {
    event.preventDefault();

    if (code === UNLOCK_CODE) {
      setCode("");
      setError(false);
      saveLocked(false);
      return;
    }

    setError(true);
    setCode("");
    inputRef.current?.focus();
  }

  if (!locked) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Dashboard bloqueado"
      className="absolute inset-0 z-[60] select-none bg-black/80 backdrop-blur-2xl"
      onContextMenu={(event) => event.preventDefault()}
    >
      <form
        onSubmit={handleSubmit}
        className="sticky top-0 flex h-screen flex-col items-center justify-center gap-4 px-6 text-center text-white"
      >
        <span className="flex h-16 w-16 items-center justify-center rounded-full bg-white/10 ring-1 ring-white/15">
          <Lock size={28} strokeWidth={1.8} />
        </span>
        <div>
          <p className="text-[20px] font-medium tracking-[-0.02em]">Dashboard bloqueado</p>
          <p className="mt-1.5 text-[13px] text-white/60">
            Escribe la clave para desbloquear
          </p>
        </div>
        <input
          ref={inputRef}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            setError(false);
          }}
          className={`h-11 w-52 rounded-xl bg-white/10 px-4 text-center text-[18px] tracking-[0.3em] text-white outline-none ring-1 placeholder:tracking-normal placeholder:text-white/35 focus:bg-white/15 ${
            error ? "ring-red-500" : "ring-white/20 focus:ring-white/40"
          }`}
          placeholder="Clave"
        />
        {error && <p className="text-[12px] text-red-400">Clave incorrecta</p>}
        <button
          type="submit"
          className="h-10 rounded-xl bg-white px-6 text-[13px] font-medium text-black transition hover:bg-white/90"
        >
          Desbloquear
        </button>
      </form>
    </div>
  );
}
