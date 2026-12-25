"""One-command launcher for Ammu — Self-Aware Windows 11 Autonomous OS Intelligence."""

from __future__ import annotations

import argparse
import json
import os
import secrets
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
    """Check whether required packages for the local voice sidecar are installed."""
    missing = []
    for mod in ("edge_tts", "fastapi", "uvicorn", "pydantic"):
        try:
            __import__(mod)
        except Exception:
            missing.append(mod)
    if missing:
        print(
            "[ammu] Warning: Missing Python packages for voice sidecar: "
            + ", ".join(missing)
            + "\n[ammu] Install once with: pip install edge-tts fastapi uvicorn pydantic"
        )
        return False
    return True


def fetch_health_pid(url: str, timeout: float = 0.8) -> int | None:
    """Return PID reported by a healthy Ammu JSON /health endpoint, or None."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
            pid = data.get("pid")
            return int(pid) if pid is not None else -1
    except Exception:
        return None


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


def start_voice_sidecar(launch_token: str) -> subprocess.Popen | None:
    """Start Ammu's own local voice_sidecar.py (never blindly reusing an unknown process)."""
    sidecar_script = ROOT / "voice_sidecar.py"
    if not sidecar_script.exists():
        print("[ammu] Warning: voice_sidecar.py not found; TTS will be unavailable.")
        return None
    if not check_python_deps():
        return None

    port = os.environ.get("AMMU_TTS_PORT", "8765")
    health_url = f"http://127.0.0.1:{port}/health"
    existing_pid = fetch_health_pid(health_url)
    if existing_pid is not None:
        print(f"[ammu] Error: Port {port} is already bound by pid={existing_pid}. Refusing blind reuse for security.", file=sys.stderr)
        return None

    print(f"[ammu] Starting local voice sidecar ({sidecar_script.name} on 127.0.0.1:{port})...")
    creationflags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    env = os.environ.copy()
    env["AMMU_LAUNCH_TOKEN"] = launch_token
    sidecar = subprocess.Popen(
        [sys.executable, str(sidecar_script)],
        cwd=ROOT,
        env=env,
        creationflags=creationflags,
    )
    deadline = time.time() + 60.0
    while time.time() < deadline:
        if sidecar.poll() is not None:
            print("[ammu] Warning: Voice sidecar exited early.")
            return None
        pid = fetch_health_pid(health_url)
        if pid == sidecar.pid:
            print(f"[ammu] Voice sidecar PID-verified ready on 127.0.0.1:{port} (pid={sidecar.pid})")
            return sidecar
        time.sleep(0.4)
    print("[ammu] Warning: Voice sidecar did not pass PID handshake in 60s.")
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
    parser.add_argument("--dev", action="store_true", help="Run in Vite web preview mode.")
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

    launch_token = secrets.token_urlsafe(32)
    tts_proc = start_voice_sidecar(launch_token)
    server_proc: subprocess.Popen | None = None
    proc: subprocess.Popen | None = None

    try:
        if args.dev:
            print("[ammu] Starting Ammu in web preview dev mode (http://127.0.0.1:3000)...")
            env = os.environ.copy()
            proc = subprocess.Popen([npm, "run", "dev"], cwd=ROOT, env=env)
            return proc.wait()
        else:
            if needs_build(args.build):
                print("[ammu] Building Ammu...")
                subprocess.run([npm, "run", "build"], cwd=ROOT, check=True)

            health_url = "http://127.0.0.1:3000/api/health"
            existing = fetch_health_pid(health_url)
            if existing is not None:
                print(f"[ammu] Error: Port 3000 already responds (pid={existing}); stop stale server first.", file=sys.stderr)
                return 1

            print("[ammu] Starting single-brain asset server on http://127.0.0.1:3000...")
            srv_env = os.environ.copy()
            srv_env["AMMU_ASSET_SERVER_ONLY"] = "1"
            srv_env["AMMU_LAUNCH_TOKEN"] = launch_token
            server_proc = subprocess.Popen([npm, "run", "start"], cwd=ROOT, env=srv_env)

            server_ready = False
            deadline = time.time() + 90.0
            while time.time() < deadline:
                if server_proc.poll() is not None:
                    print("[ammu] Error: server exited early; check port 3000 and logs above.", file=sys.stderr)
                    break
                pid = fetch_health_pid(health_url)
                if pid == server_proc.pid:
                    server_ready = True
                    break
                time.sleep(0.4)

            if not server_ready:
                print("[ammu] Warning: asset server did not verify PID in time; Electron will use local dist/renderer/index.html.")

            print("[ammu] Launching Ammu Desktop Assistant in Electron...")
            print("[ammu] Controls: Hold Ctrl+Space (or say 'Ammu') | Ctrl+Alt+M: click-through | Esc: stop | Ctrl+Alt+Q: quit")
            env = os.environ.copy()
            env["AMMU_LAUNCH_TOKEN"] = launch_token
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
