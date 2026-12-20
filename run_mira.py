"""One-command launcher for Ammu — Personal AI Desktop Assistant for Sourav Sir."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def find_cmd(name: str) -> str:
    """Resolve a CLI executable on Windows/POSIX PATH."""
    found = shutil.which(name)
    if found:
        return found
    if os.name == "nt":
        found = shutil.which(f"{name}.cmd") or shutil.which(f"{name}.exe")
        if found:
            return found
    raise FileNotFoundError(f"Required tool '{name}' was not found on PATH.")


def check_python_deps() -> bool:
    """Check whether required packages for the local edge-tts sidecar are installed."""
    missing = []
    for mod in ("edge_tts", "fastapi", "uvicorn", "pydantic"):
        try:
            __import__(mod)
        except Exception:
            missing.append(mod)
    if missing:
        print(
            "[ammu] Warning: Missing Python packages for TTS sidecar: "
            + ", ".join(missing)
            + "\n[ammu] Install once with: pip install edge-tts fastapi uvicorn pydantic"
        )
        return False
    return True


def is_http_ready(url: str, timeout: float = 0.8) -> bool:
    """Return True if an HTTP endpoint responds with status 200."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def sync_custom_vrm() -> None:
    """If the user placed Ammu.vrm (or Mira.vrm) in the root folder, copy it to assets/avatar.vrm."""
    for name in ("Ammu.vrm", "Mira.vrm"):
        custom_vrm = ROOT / name
        target_vrm = ROOT / "assets" / "avatar.vrm"
        if custom_vrm.exists():
            if not target_vrm.exists() or custom_vrm.stat().st_mtime > target_vrm.stat().st_mtime:
                target_vrm.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(custom_vrm, target_vrm)
                print(f"[ammu] Synced {name} -> assets/avatar.vrm")
            break


def needs_build(force: bool) -> bool:
    """Return True if dist/ outputs are missing or older than src/ or assets/."""
    if force:
        return True
    main_js = ROOT / "dist" / "main" / "index.js"
    server_cjs = ROOT / "dist" / "server.cjs"
    renderer_html = ROOT / "dist" / "renderer" / "index.html"
    if not main_js.exists() or not server_cjs.exists() or not renderer_html.exists():
        return True

    dist_mtime = min(main_js.stat().st_mtime, server_cjs.stat().st_mtime, renderer_html.stat().st_mtime)
    for folder in (ROOT / "src", ROOT / "assets"):
        if folder.exists():
            for path in folder.rglob("*"):
                if path.is_file() and path.stat().st_mtime > dist_mtime:
                    return True
    return False


def ensure_env() -> None:
    """Ensure .env exists before launching Ammu."""
    env_file = ROOT / ".env"
    example_file = ROOT / ".env.example"
    if not env_file.exists() and example_file.exists():
        shutil.copyfile(example_file, env_file)
        print("[ammu] Created .env from .env.example — add your API keys in .env if needed.")


def start_tts_sidecar() -> subprocess.Popen | None:
    """Start the local FastAPI edge-tts sidecar on 127.0.0.1:8765 if not already running."""
    health_url = "http://127.0.0.1:8765/health"
    try:
        with urllib.request.urlopen(health_url, timeout=0.8) as resp:
            if resp.status == 200:
                print("[ammu] TTS sidecar already running on 127.0.0.1:8765")
                return None
    except Exception:
        pass

    tts_script = ROOT / "tts_server.py"
    if not tts_script.exists():
        print("[ammu] Warning: tts_server.py not found; TTS will be unavailable.")
        return None
    if not check_python_deps():
        return None

    print("[ammu] Starting local edge-tts sidecar (127.0.0.1:8765)...")
    creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    sidecar = subprocess.Popen(
        [sys.executable, str(tts_script)],
        cwd=ROOT,
        creationflags=creationflags,
    )
    # Wait (up to ~60s) for real readiness before returning; pip may compile deps on first run.
    deadline = time.time() + 60.0
    while time.time() < deadline:
        if sidecar.poll() is not None:
            print("[ammu] Warning: TTS sidecar exited early; voice replies will be unavailable.")
            return None
        try:
            with urllib.request.urlopen(health_url, timeout=0.8) as resp:
                if resp.status == 200:
                    print("[ammu] TTS sidecar ready on 127.0.0.1:8765")
                    return sidecar
        except Exception:
            time.sleep(0.4)
    print("[ammu] Warning: TTS sidecar did not become ready in 60s; continuing anyway.")
    return sidecar


def stop_process(proc: subprocess.Popen | None, timeout: float = 5.0) -> None:
    """Terminate a child process tree cleanly (Windows and POSIX)."""
    if proc is None or proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
                check=False,
            )
            return
        except Exception:
            pass
    proc.terminate()
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Build (if needed) and launch Ammu.")
    parser.add_argument("--build", action="store_true", help="Force rebuild before launching.")
    parser.add_argument("--dev", action="store_true", help="Run in Vite + Electron dev mode.")
    args = parser.parse_args()

    try:
        npm = find_cmd("npm")
        find_cmd("node")
    except FileNotFoundError as exc:
        print(f"[ammu] Error: {exc}", file=sys.stderr)
        return 1

    ensure_env()
    sync_custom_vrm()

    if not (ROOT / "node_modules").exists():
        print("[ammu] Installing npm dependencies...")
        subprocess.run([npm, "install"], cwd=ROOT, check=True)

    if not (ROOT / "assets" / "avatar.vrm").exists():
        print("[ammu] Info: assets/avatar.vrm not found — using the animated 2D scenic stage.")

    tts_proc = start_tts_sidecar()
    server_proc: subprocess.Popen | None = None
    proc: subprocess.Popen | None = None
    try:
        if args.dev:
            print("[ammu] Starting Ammu in dev mode (web UI on http://localhost:3000)...")
            proc = subprocess.Popen([npm, "run", "dev"], cwd=ROOT)
            return proc.wait()
        else:
            if needs_build(args.build):
                print("[ammu] Building Ammu...")
                subprocess.run([npm, "run", "build"], cwd=ROOT, check=True)

            health_url = "http://127.0.0.1:3000/api/health"
            if is_http_ready(health_url):
                print("[ammu] Reusing existing Ammu server on http://127.0.0.1:3000")
                server_ready = True
            else:
                print("[ammu] Starting Ammu server on http://localhost:3000...")
                server_proc = subprocess.Popen([npm, "run", "start"], cwd=ROOT)

                server_ready = False
                deadline = time.time() + 90.0
                while time.time() < deadline:
                    if server_proc.poll() is not None:
                        print("[ammu] Error: server exited early; check port 3000 and logs above.", file=sys.stderr)
                        break
                    if is_http_ready(health_url):
                        server_ready = True
                        break
                    time.sleep(0.4)
            if not server_ready:
                print("[ammu] Warning: server did not become ready in time.")

            print("[ammu] Launching Ammu Desktop Assistant in Electron...")
            print("[ammu] Controls: Hold Ctrl+Space (or say 'Ammu') | Ctrl+Alt+M: toggle click-through | Esc: stop | Ctrl+Alt+Q: quit")
            env = os.environ.copy()
            env["VITE_DEV_SERVER_URL"] = "http://127.0.0.1:3000" if server_ready else ""

            electron_exe = ROOT / "node_modules" / "electron" / "dist" / "electron.exe"
            electron_bin = ROOT / "node_modules" / ".bin" / ("electron.cmd" if os.name == "nt" else "electron")
            if os.name == "nt" and electron_exe.exists():
                electron_cmd = [str(electron_exe), str(ROOT / "dist" / "main" / "index.js")]
            elif electron_bin.exists():
                electron_cmd = [str(electron_bin), str(ROOT / "dist" / "main" / "index.js")]
            else:
                print("[ammu] Error: Electron binary not found. Run npm install.", file=sys.stderr)
                return 1

            proc = subprocess.Popen(electron_cmd, cwd=ROOT, env=env)
            return proc.wait()
    except KeyboardInterrupt:
        return 0
    finally:
        stop_process(proc)
        stop_process(server_proc)
        stop_process(tts_proc, timeout=3)


if __name__ == "__main__":
    raise SystemExit(main())
