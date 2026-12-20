"""Lightweight local FastAPI TTS sidecar for Ammu using edge-tts (hi-IN-SwaraNeural)."""

from __future__ import annotations

import io
import re
from typing import Optional

import edge_tts
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

VOICE = "hi-IN-SwaraNeural"
ALLOWED_VOICES = {
    "hi-IN-SwaraNeural",
    "en-IN-NeerjaExpressiveNeural",
    "en-IN-NeerjaNeural",
    "hi-IN-MadhurNeural",
}
DEFAULT_RATE = "-2%"
DEFAULT_PITCH = "+1Hz"

app = FastAPI(title="Ammu Edge-TTS Sidecar")

# Enable CORS for local frontend and Electron dev origins.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Accept"],
)

_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```")
_INLINE_CODE_RE = re.compile(r"`([^`]*)`")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((?:https?://|www\.)[^)]+\)", re.IGNORECASE)
_URL_RE = re.compile(r"https?://\S+|www\.\S+", re.IGNORECASE)
_MOOD_TAG_RE = re.compile(r"\[(happy|shy|thinking|calm|neutral|teasing)\]", re.IGNORECASE)
_MD_RE = re.compile(r"[*_~>#|]+")
_EMOJI_RE = re.compile(
    "["
    "\U0001F300-\U0001FAFF"
    "\U00002600-\U000027BF"
    "\U0000FE00-\U0000FE0F"
    "\U0000200D"
    "]+",
    flags=re.UNICODE,
)

_ABBREVS = [
    (re.compile(r"\bmsgs\b", re.IGNORECASE), "messages"),
    (re.compile(r"\bmsg\b", re.IGNORECASE), "message"),
    (re.compile(r"\b(?:pls|plz)\b", re.IGNORECASE), "please"),
    (re.compile(r"\bbtw\b", re.IGNORECASE), "by the way"),
    (re.compile(r"\bDr\."), "Doctor"),
    (re.compile(r"\bMr\."), "Mister"),
    (re.compile(r"\bMrs\."), "Misses"),
    (re.compile(r"\bvs\.?", re.IGNORECASE), "versus"),
    (re.compile(r"\be\.g\.", re.IGNORECASE), "for example"),
    (re.compile(r"\bi\.e\.", re.IGNORECASE), "that is"),
    (re.compile(r"\betc\.", re.IGNORECASE), "et cetera"),
    (re.compile(r"\bWi-Fi\b", re.IGNORECASE), "WiFi"),
    (re.compile(r"\bPDF\b"), "P D F"),
    (re.compile(r"\bURL\b"), "U R L"),
    (re.compile(r"\bOTP\b"), "O T P"),
    (re.compile(r"\bASAP\b"), "A S A P"),
]


def clean_speech_text(text: str) -> str:
    """Strip mood tags, markdown, code blocks, URLs, emojis, and normalize Hinglish pauses."""
    cleaned = _CODE_BLOCK_RE.sub(" ", text)
    cleaned = _INLINE_CODE_RE.sub(r"\1", cleaned)
    cleaned = _MD_LINK_RE.sub(r"\1", cleaned)
    cleaned = _URL_RE.sub(" ", cleaned)
    cleaned = _MOOD_TAG_RE.sub(" ", cleaned)
    cleaned = _EMOJI_RE.sub(" ", cleaned)
    cleaned = _MD_RE.sub("", cleaned)
    cleaned = re.sub(r"\.{2,}|…", ", ", cleaned)
    cleaned = re.sub(r"!{2,}", "!", cleaned)
    cleaned = re.sub(r"\?{2,}", "?", cleaned)
    for pattern, repl in _ABBREVS:
        cleaned = pattern.sub(repl, cleaned)
    cleaned = re.sub(r"\s*,\s*,+", ", ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


_RATE_RE = re.compile(r"^[+-]?\d{1,3}%$")
_PITCH_RE = re.compile(r"^[+-]?\d{1,3}Hz$", re.IGNORECASE)
_MAX_TEXT = 1000


def _sanitize_option(value: Optional[str], default: str, pattern: re.Pattern[str]) -> str:
    """Validate edge-tts rate/pitch options; anything malformed falls back to the default."""
    if value is None:
        return default
    v = value.strip()
    if not v:
        return default
    if not pattern.match(v):
        return default
    if v[0] not in "+-":
        v = "+" + v
    return v


def _sanitize_voice(value: Optional[str]) -> str:
    if value and value.strip() in ALLOWED_VOICES:
        return value.strip()
    return VOICE


class SpeakRequest(BaseModel):
    text: str
    rate: Optional[str] = None
    pitch: Optional[str] = None
    voice: Optional[str] = None


@app.get("/health")
async def health() -> dict[str, object]:
    return {"status": "ok", "voice": VOICE, "allowed_voices": sorted(ALLOWED_VOICES)}


@app.post("/api/speak")
async def speak(req: SpeakRequest) -> Response:
    cleaned = clean_speech_text(req.text)[:_MAX_TEXT].strip()
    if not cleaned:
        raise HTTPException(status_code=400, detail="Text is empty after speech cleanup.")

    rate = _sanitize_option(req.rate, DEFAULT_RATE, _RATE_RE)
    pitch = _sanitize_option(req.pitch, DEFAULT_PITCH, _PITCH_RE)
    voice = _sanitize_voice(req.voice)

    buf = io.BytesIO()
    try:
        comm = edge_tts.Communicate(text=cleaned, voice=voice, rate=rate, pitch=pitch)
        async for chunk in comm.stream():
            if chunk.get("type") == "audio":
                data = chunk.get("data")
                if isinstance(data, (bytes, bytearray)):
                    buf.write(data)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"edge-tts synthesis failed: {exc}") from exc

    audio = buf.getvalue()
    if not audio:
        raise HTTPException(status_code=502, detail="edge-tts returned empty audio.")

    return Response(content=audio, media_type="audio/mpeg")


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8765, log_level="warning")
