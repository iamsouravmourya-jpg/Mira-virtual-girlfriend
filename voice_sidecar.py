"""Resilient local Voice Sidecar for Ammu:
- Bounded edge-tts synthesis with strict 12s timeout + concurrency semaphore
- Instant local offline fallback via Piper ONNX or Windows SAPI OneCore
- Local Silero VAD + OpenWakeWord ('Ammu') gate endpoint (/api/wake-check) to avoid cloud STT noise tax
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import io
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Optional

import edge_tts
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent
VOICE = "hi-IN-SwaraNeural"
ALLOWED_VOICES = {
    "hi-IN-SwaraNeural",
    "en-IN-NeerjaExpressiveNeural",
    "en-IN-NeerjaNeural",
    "hi-IN-MadhurNeural",
}
DEFAULT_RATE = "-2%"
DEFAULT_PITCH = "+1Hz"
SYNTH_TIMEOUT_SEC = 12.0
_SYNTH_SEM = asyncio.Semaphore(4)
_START_TS = time.time()

# Optional local ONNX engines (loaded gracefully if installed)
_oww_model = None
_silero_vad = None
try:
    from openwakeword.model import Model as _OwwModel  # type: ignore

    _custom_oww = ROOT / "assets" / "wake" / "ammu.onnx"
    if _custom_oww.exists():
        _oww_model = _OwwModel(wakeword_models=[str(_custom_oww)])
except Exception:
    _oww_model = None

try:
    if os.environ.get("AMMU_ENABLE_SILERO") == "1":
        import torch  # type: ignore

        _silero_vad = torch.hub.load(repo_or_dir="snakers4/silero-vad", model="silero_vad", verbose=False)  # type: ignore
except Exception:
    _silero_vad = None


def _find_piper() -> tuple[Optional[str], Optional[Path]]:
    exe = shutil.which("piper") or shutil.which("piper.exe")
    models_dir = ROOT / "assets" / "voices"
    if not models_dir.exists():
        return exe, None
    onnx_files = sorted(models_dir.glob("*.onnx"))
    return exe, (onnx_files[0] if onnx_files else None)


_PIPER_EXE, _PIPER_MODEL = _find_piper()

app = FastAPI(title="Ammu Voice Sidecar")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Accept", "Authorization"],
)

_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```")
_INLINE_CODE_RE = re.compile(r"`([^`]*)`")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((?:https?://|www\.)[^)]+\)", re.IGNORECASE)
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_MOOD_TAG_RE = re.compile(r"\[(happy|shy|thinking|calm|neutral|teasing)\]", re.IGNORECASE)
_MD_RE = re.compile(r"[*_~>#|]+")
_EMOJI_RE = re.compile(
    "[\U0001F300-\U0001FAFF\U00002600-\u000027BF\U0000FE00-\U0000FE0F\U0000200D]+",
    flags=re.UNICODE,
)
_RATE_RE = re.compile(r"^[+-]?\d{1,3}%$")
_PITCH_RE = re.compile(r"^[+-]?\d{1,3}Hz$", re.IGNORECASE)


def clean_speech_text(text: str) -> str:
    cleaned = _CODE_BLOCK_RE.sub(" ", text)
    cleaned = _INLINE_CODE_RE.sub(r"\1", cleaned)
    cleaned = _MD_LINK_RE.sub(r"\1", cleaned)
    cleaned = _URL_RE.sub(" ", cleaned)
    cleaned = _MOOD_TAG_RE.sub(" ", cleaned)
    cleaned = _EMOJI_RE.sub(" ", cleaned)
    cleaned = _MD_RE.sub("", cleaned)
    cleaned = re.sub(r"\.{2,}|…", ", ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:700]


def _sanitize_option(value: Optional[str], default: str, pattern: re.Pattern[str]) -> str:
    if not value:
        return default
    v = value.strip()
    if not pattern.match(v):
        return default
    return ("+" + v) if v[0] not in "+-" else v


def _sanitize_voice(value: Optional[str]) -> str:
    return value.strip() if value and value.strip() in ALLOWED_VOICES else VOICE


class SpeakRequest(BaseModel):
    text: str
    rate: Optional[str] = None
    pitch: Optional[str] = None
    voice: Optional[str] = None
    precleaned: bool = False


class WakeCheckRequest(BaseModel):
    pcm16Base64: str
    sampleRate: int = 16000


async def _synth_edge(text: str, voice: str, rate: str, pitch: str) -> bytes:
    buf = io.BytesIO()
    comm = edge_tts.Communicate(text=text, voice=voice, rate=rate, pitch=pitch)

    async def _collect() -> bytes:
        async for chunk in comm.stream():
            if chunk.get("type") == "audio":
                data = chunk.get("data")
                if isinstance(data, (bytes, bytearray)):
                    buf.write(data)
        return buf.getvalue()

    async with _SYNTH_SEM:
        return await asyncio.wait_for(_collect(), timeout=SYNTH_TIMEOUT_SEC)


def _synth_piper_sync(text: str) -> Optional[bytes]:
    if not _PIPER_EXE or not _PIPER_MODEL:
        return None
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        wav_path = tf.name
    try:
        subprocess.run(
            [_PIPER_EXE, "--model", str(_PIPER_MODEL), "--output_file", wav_path],
            input=text.encode("utf-8"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=True,
        )
        return Path(wav_path).read_bytes()
    except Exception:
        return None
    finally:
        try:
            os.unlink(wav_path)
        except OSError:
            pass


def _synth_windows_sapi_sync(text: str) -> Optional[bytes]:
    if os.name != "nt":
        return None
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        wav_path = tf.name
    try:
        ps = (
            "Add-Type -AssemblyName System.Speech;"
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;"
            "$s.SetOutputToWaveFile($env:AMMU_SAPI_OUT);"
            "$s.Speak($env:AMMU_SAPI_TEXT);"
            "$s.Dispose();"
        )
        env = os.environ.copy()
        env["AMMU_SAPI_OUT"] = wav_path
        env["AMMU_SAPI_TEXT"] = text
        subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
            check=True,
        )
        data = Path(wav_path).read_bytes()
        return data if len(data) > 44 else None
    except Exception:
        return None
    finally:
        try:
            os.unlink(wav_path)
        except OSError:
            pass


@app.get("/health")
async def health() -> dict[str, object]:
    return {
        "status": "ok",
        "pid": os.getpid(),
        "uptimeSec": round(time.time() - _START_TS, 1),
        "voice": VOICE,
        "piperAvailable": bool(_PIPER_EXE and _PIPER_MODEL),
        "owwAvailable": _oww_model is not None,
        "sileroVadAvailable": _silero_vad is not None,
    }


_LAUNCH_TOKEN = os.environ.get("AMMU_LAUNCH_TOKEN", "").strip()


def _verify_auth(request: Request) -> None:
    if not _LAUNCH_TOKEN:
        return
    auth = request.headers.get("authorization", "")
    token = auth[7:].strip() if auth.startswith("Bearer ") else ""
    if not token or not hmac.compare_digest(token, _LAUNCH_TOKEN):
        raise HTTPException(status_code=401, detail="Unauthorized: invalid launch token.")


@app.post("/api/speak")
async def speak(req: SpeakRequest, request: Request) -> Response:
    _verify_auth(request)
    cleaned = req.text.strip()[:700] if req.precleaned else clean_speech_text(req.text)
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty after speech cleanup.")

    rate = _sanitize_option(req.rate, DEFAULT_RATE, _RATE_RE)
    pitch = _sanitize_option(req.pitch, DEFAULT_PITCH, _PITCH_RE)
    voice = _sanitize_voice(req.voice)

    try:
        audio = await _synth_edge(cleaned, voice, rate, pitch)
        if audio:
            return Response(content=audio, media_type="audio/mpeg")
    except Exception:
        pass

    # Offline / Rate-limit instant fallback chain: Piper ONNX -> Windows SAPI OneCore
    loop = asyncio.get_running_loop()
    piper_wav = await loop.run_in_executor(None, _synth_piper_sync, cleaned)
    if piper_wav:
        return Response(content=piper_wav, media_type="audio/wav", headers={"X-Ammu-TTS-Backend": "piper"})

    sapi_wav = await loop.run_in_executor(None, _synth_windows_sapi_sync, cleaned)
    if sapi_wav:
        return Response(content=sapi_wav, media_type="audio/wav", headers={"X-Ammu-TTS-Backend": "win_sapi"})

    raise HTTPException(status_code=502, detail="All TTS backends (edge-tts, piper, win_sapi) failed.")


@app.post("/api/wake-check")
async def wake_check(req: WakeCheckRequest, request: Request) -> dict[str, object]:
    """Local VAD + OpenWakeWord gate before hitting cloud STT."""
    _verify_auth(request)
    try:
        raw = base64.b64decode(req.pcm16Base64)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid base64 PCM: {exc}") from exc

    if len(raw) < 320:
        return {"speech": False, "wake": False, "confidence": 0.0, "engine": "empty"}

    import array

    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])
    if not samples:
        return {"speech": False, "wake": False, "confidence": 0.0, "engine": "empty"}

    rms = (sum(s * s for s in samples) / len(samples)) ** 0.5 / 32768.0

    if _oww_model is not None:
        try:
            import numpy as _np  # type: ignore

            arr = _np.frombuffer(raw[: len(raw) - (len(raw) % 2)], dtype=_np.int16)
            scores = _oww_model.predict(arr)
            best = max((float(v) for v in scores.values()), default=0.0)
            return {"speech": rms > 0.015, "wake": best >= 0.45, "confidence": round(best, 3), "engine": "openwakeword"}
        except Exception:
            pass

    # Lightweight acoustic speech gate fallback when ONNX wake model isn't installed yet
    zcr = sum(1 for i in range(1, len(samples)) if (samples[i - 1] >= 0) != (samples[i] >= 0)) / len(samples)
    speech = rms > 0.02 and 0.02 <= zcr <= 0.38
    return {"speech": speech, "wake": speech, "confidence": round(min(1.0, rms * 10), 3), "engine": "vad_energy"}


if __name__ == "__main__":
    _port = int(os.environ.get("AMMU_TTS_PORT", "8765"))
    uvicorn.run(app, host="127.0.0.1", port=_port, log_level="warning")
