import asyncio
import io
import json
import re
from http.server import BaseHTTPRequestHandler
import edge_tts

ALLOWED_VOICES = {
    "hi-IN-SwaraNeural",
    "hi-IN-MadhurNeural",
    "en-IN-NeerjaNeural",
    "en-IN-PrabhatNeural",
    "en-US-JennyNeural",
    "en-US-GuyNeural",
    "en-US-AriaNeural",
    "en-US-AndrewNeural",
}

ALLOWED_RATES = {"-20%", "-10%", "+0%", "+15%", "+30%"}


async def synthesize_mp3(text: str, voice: str, rate: str) -> bytes:
    buf = io.BytesIO()
    communicate = edge_tts.Communicate(text, voice, rate=rate)
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio":
            buf.write(chunk["data"])
    return buf.getvalue()


class handler(BaseHTTPRequestHandler):
    def _send_cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def do_GET(self):
        self._send_json(200, {"ok": True, "service": "Voice Studio 24x7 Fast TTS"})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            return self._send_json(400, {"ok": False, "error": "Invalid JSON body"})

        text = str(data.get("text", "")).strip()
        voice = str(data.get("voice", "hi-IN-SwaraNeural")).strip()
        rate = str(data.get("rate", "+0%")).strip()

        if not text or len(text) > 10000:
            return self._send_json(400, {"ok": False, "error": "Text must be 1 to 10,000 characters"})
        if not re.search(r"[^\W_]", text, re.UNICODE):
            return self._send_json(400, {"ok": False, "error": "Text must contain readable letters or numbers"})
        if voice not in ALLOWED_VOICES:
            return self._send_json(400, {"ok": False, "error": "Unsupported voice"})
        if rate not in ALLOWED_RATES:
            return self._send_json(400, {"ok": False, "error": "Unsupported speed rate"})

        try:
            audio_bytes = asyncio.run(synthesize_mp3(text, voice, rate))
            if not audio_bytes:
                return self._send_json(500, {"ok": False, "error": "No audio returned from Edge TTS"})
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(audio_bytes)))
            self.end_headers()
            self.wfile.write(audio_bytes)
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})