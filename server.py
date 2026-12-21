#!/usr/bin/env python3
"""
Spotify iPad Display — Local Mac Server + Cloud Relay (ntfy.sh)
Zero external dependencies (Python 3 stdlib only).
- Reads Spotify macOS playback via AppleScript (zero lag).
- Publishes live state to a private ntfy.sh relay topic so the iPad can open
  the GitHub Pages display from ANY Wi-Fi network (bypasses campus/AP isolation).
- Listens for remote playback commands (play/pause, next, prev, seek) from iPad.
- Also serves the local web UI on http://localhost:3456.
"""

import http.server
import json
import os
import queue
import re
import secrets
import select
import socket
import ssl
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

PORT = int(os.environ.get("PORT", "3456"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "relay_config.json")
GITHUB_PAGES_URL = "https://virgile2860.github.io/spotify-display/"

POLL_INTERVAL = 1.0
CLIENT_IDLE_SLEEP_SEC = 65.0
MQTT_HOST = "broker.emqx.io"
MQTT_PORT = 8883

APPLESCRIPT_STATUS = '''
if application "Spotify" is running then
    tell application "Spotify"
        set pState to player state as string
        if pState is not "stopped" then
            set tId to id of current track
            set tName to name of current track
            set tArtist to artist of current track
            set tAlbum to album of current track
            set tDur to duration of current track
            set tPos to player position
            set tArt to artwork url of current track
            set pVol to sound volume
            return pState & "|||" & tId & "|||" & tName & "|||" & tArtist & "|||" & tAlbum & "|||" & tDur & "|||" & tPos & "|||" & tArt & "|||" & pVol
        else
            return "stopped"
        end if
    end tell
else
    return "not_running"
end if
'''


def _build_ssl_context():
    if os.path.exists("/etc/ssl/cert.pem"):
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


SSL_CONTEXT = _build_ssl_context()


def load_or_create_relay_channel():
    if os.path.isfile(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                cfg = json.load(f)
                if cfg.get("channel"):
                    return cfg["channel"]
        except Exception:
            pass
    alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
    code = "".join(secrets.choice(alphabet) for _ in range(8))
    channel = "spv-" + code
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump({"channel": channel}, f, indent=2)
    return channel


RELAY_CHANNEL = load_or_create_relay_channel()


def parse_lrc(lrc_text):
    lines = []
    if not lrc_text:
        return lines
    tag_re = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
    for raw_line in lrc_text.splitlines():
        matches = list(tag_re.finditer(raw_line))
        if not matches:
            continue
        text = tag_re.sub("", raw_line).strip()
        for m in matches:
            mins = int(m.group(1))
            secs = int(m.group(2))
            frac_str = m.group(3) or "0"
            if len(frac_str) == 1:
                frac = int(frac_str) / 10.0
            elif len(frac_str) == 2:
                frac = int(frac_str) / 100.0
            else:
                frac = int(frac_str[:3]) / 1000.0
            t = round(mins * 60.0 + secs + frac, 3)
            lines.append({"time": t, "text": text})
    lines.sort(key=lambda x: x["time"])
    return lines


def clean_track_title(title):
    cleaned = re.sub(r"\s*[\(\[].*?[\)\]]", "", title)
    cleaned = re.sub(
        r"\s+-\s+(remaster|radio edit|single|album|live|mono|stereo|deluxe|bonus|version|edit|acoustic|feat\.?).*$",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    return cleaned.strip() or title


def lrclib_request(url):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "SpotifyiPadDisplay/1.0 (local macOS display)",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=6, context=SSL_CONTEXT) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_all_artists_from_spotify(track_id):
    """Fetch full comma-separated artist list from Spotify's public embed page."""
    if not track_id:
        return None
    m_id = re.search(r"spotify:track:([A-Za-z0-9]+)", track_id)
    if not m_id:
        return None
    sp_id = m_id.group(1)
    try:
        url = "https://open.spotify.com/embed/track/" + sp_id
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
                "Accept": "text/html",
            },
        )
        with urllib.request.urlopen(req, timeout=5, context=SSL_CONTEXT) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
        m_json = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
        if not m_json:
            return None
        data = json.loads(m_json.group(1))
        entity = (
            data.get("props", {})
            .get("pageProps", {})
            .get("state", {})
            .get("data", {})
            .get("entity", {})
        )
        artists = [a.get("name", "").strip() for a in entity.get("artists", []) if a.get("name")]
        if artists:
            return ", ".join(artists)
    except Exception:
        pass
    return None


def fetch_lyrics_from_lrclib(name, artist, album, duration_sec):
    primary_artist = artist.split(",")[0].strip()

    try:
        params = urllib.parse.urlencode({
            "track_name": name,
            "artist_name": primary_artist,
            "album_name": album,
            "duration": int(round(duration_sec)),
        })
        data = lrclib_request("https://lrclib.net/api/get?" + params)
        if data:
            if data.get("instrumental"):
                return {"type": "instrumental", "lines": [], "plain": ""}
            if data.get("syncedLyrics"):
                return {"type": "synced", "lines": parse_lrc(data["syncedLyrics"]), "plain": ""}
            if data.get("plainLyrics"):
                return {"type": "plain", "lines": [], "plain": data["plainLyrics"]}
    except Exception:
        pass

    queries = [{"track_name": name, "artist_name": primary_artist}]
    cleaned = clean_track_title(name)
    if cleaned.lower() != name.lower():
        queries.append({"track_name": cleaned, "artist_name": primary_artist})
    queries.append({"q": cleaned + " " + primary_artist})

    best_plain = None
    for q in queries:
        try:
            url = "https://lrclib.net/api/search?" + urllib.parse.urlencode(q)
            results = lrclib_request(url)
            if not isinstance(results, list) or not results:
                continue

            synced_candidates = [r for r in results if r.get("syncedLyrics")]
            if synced_candidates:
                synced_candidates.sort(
                    key=lambda r: abs((r.get("duration") or duration_sec) - duration_sec)
                )
                best = synced_candidates[0]
                if abs((best.get("duration") or duration_sec) - duration_sec) <= 15:
                    return {
                        "type": "synced",
                        "lines": parse_lrc(best["syncedLyrics"]),
                        "plain": "",
                    }

            if best_plain is None:
                for r in results:
                    if r.get("instrumental"):
                        return {"type": "instrumental", "lines": [], "plain": ""}
                    if r.get("plainLyrics"):
                        best_plain = r["plainLyrics"]
                        break
        except Exception:
            continue

    if best_plain:
        return {"type": "plain", "lines": [], "plain": best_plain}

    return {"type": "none", "lines": [], "plain": ""}


def _mqtt_encode_len(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        if n > 0:
            b |= 0x80
        out.append(b)
        if n == 0:
            break
    return bytes(out)


def _mqtt_encode_str(s):
    b = s.encode("utf-8")
    return struct.pack("!H", len(b)) + b


class MiniMqttClient:
    """Tiny zero-dependency thread-safe MQTT 3.1.1 over TLS client."""

    def __init__(self, host, port, client_id, sub_topic, on_message):
        self.host = host
        self.port = port
        self.client_id = client_id
        self.sub_topic = sub_topic
        self.on_message = on_message
        self.outbox = queue.Queue()
        self.last_pub = None

    def publish(self, topic, payload_bytes, retain=False):
        flags = 0x31 if retain else 0x30
        body = _mqtt_encode_str(topic) + payload_bytes
        pkt = bytes([flags]) + _mqtt_encode_len(len(body)) + body
        self.last_pub = pkt
        self.outbox.put(pkt)

    def _read_exact(self, sock, n):
        buf = bytearray()
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("EOF")
            buf.extend(chunk)
        return bytes(buf)

    def _read_var_len(self, sock):
        mult = 1
        val = 0
        while True:
            b = self._read_exact(sock, 1)[0]
            val += (b & 0x7F) * mult
            if (b & 0x80) == 0:
                return val
            mult *= 128

    def _connect_and_loop(self):
        raw = socket.create_connection((self.host, self.port), timeout=10)
        sock = SSL_CONTEXT.wrap_socket(raw, server_hostname=self.host)
        try:
            sock.settimeout(10.0)
            var_hdr = b"\x00\x04MQTT\x04\x02\x00\x2d"
            body = var_hdr + _mqtt_encode_str(self.client_id)
            sock.sendall(b"\x10" + _mqtt_encode_len(len(body)) + body)

            hdr = self._read_exact(sock, 1)
            rlen = self._read_var_len(sock)
            connack = self._read_exact(sock, rlen)
            if (hdr[0] >> 4) != 2 or len(connack) < 2 or connack[1] != 0:
                raise ConnectionError("MQTT CONNACK failed")

            sub_body = struct.pack("!H", 1) + _mqtt_encode_str(self.sub_topic) + b"\x00"
            sock.sendall(b"\x82" + _mqtt_encode_len(len(sub_body)) + sub_body)

            if self.last_pub:
                sock.sendall(self.last_pub)

            last_ping = time.time()
            while True:
                # Drain outbox first (same thread as SSL socket)
                while True:
                    try:
                        pkt = self.outbox.get_nowait()
                        sock.sendall(pkt)
                    except queue.Empty:
                        break

                if time.time() - last_ping >= 25.0:
                    sock.sendall(b"\xc0\x00")
                    last_ping = time.time()

                r, _, _ = select.select([sock], [], [], 0.2)
                if r:
                    first = sock.recv(1)
                    if not first:
                        break
                    pkt_type = first[0] >> 4
                    rem_len = self._read_var_len(sock)
                    data = self._read_exact(sock, rem_len) if rem_len > 0 else b""
                    if pkt_type == 3:
                        tlen = struct.unpack("!H", data[:2])[0]
                        topic = data[2 : 2 + tlen].decode("utf-8", errors="ignore")
                        idx = 2 + tlen
                        qos = (first[0] >> 1) & 0x03
                        if qos > 0:
                            idx += 2
                        msg = data[idx:]
                        threading.Thread(
                            target=self.on_message, args=(topic, msg), daemon=True
                        ).start()
        finally:
            try:
                sock.close()
            except Exception:
                pass

    def run_forever(self):
        while True:
            try:
                self._connect_and_loop()
            except Exception:
                pass
            time.sleep(3.0)


class SpotifyStateManager:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = {
            "status": "not_running",
            "serverTime": time.time(),
            "track": None,
            "volume": 50,
            "lyrics": {"type": "none", "lines": [], "plain": ""},
            "lyricsTrackId": None,
            "error": None,
        }
        self.lyrics_cache = {}
        self.lyrics_fetching = set()
        self.artists_cache = {}
        self.artists_fetching = set()
        self.artwork_cache = {}
        self.version = 0
        self.condition = threading.Condition()
        self.last_client_seen = time.time()
        self.mqtt = MiniMqttClient(
            host=MQTT_HOST,
            port=MQTT_PORT,
            client_id="spdisp-mac-" + RELAY_CHANNEL,
            sub_topic="spdisp/%s/cmd" % RELAY_CHANNEL,
            on_message=self._on_mqtt_cmd,
        )

    def _on_mqtt_cmd(self, topic, payload_bytes):
        try:
            cmd = json.loads(payload_bytes.decode("utf-8"))
            action = cmd.get("action")
            if action:
                self.control(action, cmd.get("value"))
        except Exception:
            pass

    def _notify(self):
        with self.condition:
            self.version += 1
            self.condition.notify_all()

    def _push_to_relay_async(self):
        snap = self.get_snapshot(include_lyrics=False)
        payload = json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        topic = "spdisp/%s/state" % RELAY_CHANNEL
        threading.Thread(target=self.mqtt.publish, args=(topic, payload, True), daemon=True).start()

    def _fetch_artists_async(self, track_id):
        full_artists = fetch_all_artists_from_spotify(track_id)
        updated = False
        with self.lock:
            self.artists_fetching.discard(track_id)
            if full_artists:
                self.artists_cache[track_id] = full_artists
                if self.state["track"] and self.state["track"]["id"] == track_id:
                    if self.state["track"]["artist"] != full_artists:
                        self.state["track"]["artist"] = full_artists
                        updated = True
        if updated:
            self._notify()
            self._push_to_relay_async()

    def _fetch_lyrics_async(self, track_id, name, artist, album, duration_sec):
        result = fetch_lyrics_from_lrclib(name, artist, album, duration_sec)
        with self.lock:
            self.lyrics_cache[track_id] = result
            self.lyrics_fetching.discard(track_id)
            if self.state["track"] and self.state["track"]["id"] == track_id:
                self.state["lyrics"] = result
                self.state["lyricsTrackId"] = track_id
        self._notify()

    def poll_once(self):
        try:
            proc = subprocess.run(
                ["osascript", "-e", APPLESCRIPT_STATUS],
                capture_output=True,
                text=True,
                timeout=2.5,
            )
            if proc.returncode != 0:
                err_msg = (proc.stderr or "").strip()
                with self.lock:
                    if "-1743" in err_msg or "Not authorized" in err_msg:
                        self.state["status"] = "permission_needed"
                        self.state["error"] = (
                            "Autorise le contrôle de Spotify dans Réglages Système > "
                            "Confidentialité et sécurité > Automatisation."
                        )
                    else:
                        self.state["status"] = "error"
                        self.state["error"] = err_msg or "Erreur AppleScript"
                    self.state["serverTime"] = time.time()
                self._notify()
                return

            output = proc.stdout.strip()
            now = time.time()

            if output in ("not_running", "stopped", ""):
                changed = False
                with self.lock:
                    if self.state["status"] != (output or "not_running"):
                        changed = True
                    self.state["status"] = output or "not_running"
                    self.state["track"] = None
                    self.state["error"] = None
                    self.state["serverTime"] = now
                if changed:
                    self._notify()
                    self._push_to_relay_async()
                return

            parts = output.split("|||")
            if len(parts) < 9:
                return

            p_state, t_id, t_name, t_artist, t_album, t_dur, t_pos, t_art, p_vol = parts[:9]
            dur_ms = float(t_dur.replace(",", "."))
            dur_sec = dur_ms / 1000.0 if dur_ms > 1000 else dur_ms
            pos_sec = float(t_pos.replace(",", "."))
            vol = int(float(p_vol.replace(",", ".")))

            new_track = {
                "id": t_id,
                "name": t_name,
                "artist": self.artists_cache.get(t_id, t_artist),
                "album": t_album,
                "duration": round(dur_sec, 3),
                "position": round(pos_sec, 3),
                "artworkUrl": t_art,
            }

            should_notify = False
            should_push_relay = False
            need_lyrics = False
            need_artists = False

            with self.lock:
                old_track = self.state["track"]
                old_status = self.state["status"]

                if old_status != p_state:
                    should_notify = True
                    should_push_relay = True
                elif not old_track or old_track["id"] != t_id:
                    should_notify = True
                    should_push_relay = True
                elif abs(self.state["volume"] - vol) >= 1:
                    should_notify = True
                else:
                    elapsed = now - self.state["serverTime"]
                    expected_pos = old_track["position"] + (elapsed if old_status == "playing" else 0.0)
                    if abs(pos_sec - expected_pos) > 0.75:
                        should_notify = True
                        should_push_relay = True

                self.state["status"] = p_state
                self.state["track"] = new_track
                self.state["volume"] = vol
                self.state["error"] = None
                self.state["serverTime"] = now

                if t_id not in self.artists_cache and t_id not in self.artists_fetching:
                    self.artists_fetching.add(t_id)
                    need_artists = True

                if t_id in self.lyrics_cache:
                    if self.state["lyricsTrackId"] != t_id:
                        self.state["lyrics"] = self.lyrics_cache[t_id]
                        self.state["lyricsTrackId"] = t_id
                        should_notify = True
                else:
                    if self.state["lyricsTrackId"] != t_id:
                        self.state["lyrics"] = {"type": "loading", "lines": [], "plain": ""}
                        self.state["lyricsTrackId"] = t_id
                        should_notify = True
                    if t_id not in self.lyrics_fetching:
                        self.lyrics_fetching.add(t_id)
                        need_lyrics = True

            if need_artists:
                threading.Thread(
                    target=self._fetch_artists_async,
                    args=(t_id,),
                    daemon=True,
                ).start()

            if need_lyrics:
                threading.Thread(
                    target=self._fetch_lyrics_async,
                    args=(t_id, t_name, t_artist, t_album, dur_sec),
                    daemon=True,
                ).start()

            if should_notify:
                self._notify()

            if should_push_relay:
                self._push_to_relay_async()

        except subprocess.TimeoutExpired:
            with self.lock:
                self.state["status"] = "permission_needed"
                self.state["error"] = (
                    "En attente d'autorisation macOS pour lire Spotify. "
                    "Vérifie la fenêtre de confirmation sur ton Mac."
                )
                self.state["serverTime"] = time.time()
            self._notify()
        except Exception as e:
            with self.lock:
                self.state["error"] = str(e)
                self.state["serverTime"] = time.time()

    def get_snapshot(self, include_lyrics=True):
        with self.lock:
            snap = {
                "status": self.state["status"],
                "serverTime": self.state["serverTime"],
                "now": time.time(),
                "track": dict(self.state["track"]) if self.state["track"] else None,
                "volume": self.state["volume"],
                "lyricsTrackId": self.state["lyricsTrackId"],
                "error": self.state["error"],
            }
            if include_lyrics:
                snap["lyrics"] = self.state["lyrics"]
            return snap

    def touch_client(self):
        self.last_client_seen = time.time()

    def control(self, action, value=None):
        self.touch_client()
        script = None
        if action == "playpause":
            script = 'tell application "Spotify" to playpause'
        elif action == "next":
            script = 'tell application "Spotify" to next track'
        elif action == "previous":
            script = 'tell application "Spotify" to previous track'
        elif action == "seek" and value is not None:
            pos = max(0.0, float(value))
            script = 'tell application "Spotify" to set player position to %s' % pos
        elif action == "volume" and value is not None:
            vol = max(0, min(100, int(value)))
            script = 'tell application "Spotify" to set sound volume to %d' % vol
        elif action == "ping":
            def _wake_and_push():
                self.poll_once()
                self._push_to_relay_async()
            threading.Thread(target=_wake_and_push, daemon=True).start()
            return True
        elif action == "heartbeat":
            return True

        if script:
            subprocess.run(["osascript", "-e", script], capture_output=True, timeout=2.5)
            threading.Thread(target=self.poll_once, daemon=True).start()
            return True
        return False

    def get_artwork_bytes(self, url):
        if not url or not (url.startswith("https://") or url.startswith("http://")):
            return None, None
        with self.lock:
            cached = self.artwork_cache.get(url)
        if cached:
            return cached

        try:
            req = urllib.request.Request(url, headers={"User-Agent": "SpotifyiPadDisplay/1.0"})
            with urllib.request.urlopen(req, timeout=8, context=SSL_CONTEXT) as resp:
                data = resp.read()
                ctype = resp.headers.get("Content-Type", "image/jpeg")
            with self.lock:
                if len(self.artwork_cache) > 30:
                    self.artwork_cache.clear()
                self.artwork_cache[url] = (data, ctype)
            return data, ctype
        except Exception:
            return None, None

    def run_relay_command_listener(self):
        """Run the persistent MQTT over TLS client (publish state + receive iPad commands)."""
        self.mqtt.run_forever()

    def run_loop(self):
        while True:
            if (time.time() - self.last_client_seen) < CLIENT_IDLE_SLEEP_SEC:
                self.poll_once()
            time.sleep(POLL_INTERVAL)


manager = SpotifyStateManager()


class DisplayHTTPHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(fmt, *args)

    def _send_bytes(self, status, content_type, data, extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, status, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", payload)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/" or path == "/index.html":
            self._serve_static("index.html")
            return

        if path in ("/style.css", "/app.js", "/icon.png"):
            self._serve_static(path.lstrip("/"))
            return

        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            self._serve_static(rel)
            return

        if path == "/api/state":
            manager.touch_client()
            qs = urllib.parse.parse_qs(parsed.query)
            client_lyrics_id = qs.get("lyricsTrackId", [None])[0]
            snap = manager.get_snapshot(include_lyrics=True)
            if (
                client_lyrics_id
                and client_lyrics_id == snap.get("lyricsTrackId")
                and snap.get("lyrics", {}).get("type") != "loading"
            ):
                snap.pop("lyrics", None)
            self._send_json(200, snap)
            return

        if path == "/api/artwork":
            qs = urllib.parse.parse_qs(parsed.query)
            url = qs.get("url", [""])[0]
            data, ctype = manager.get_artwork_bytes(url)
            if not data:
                self._send_bytes(404, "text/plain", b"Artwork not found")
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/events":
            manager.touch_client()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            last_version = -1
            try:
                while True:
                    snap = manager.get_snapshot(include_lyrics=True)
                    payload = "data: " + json.dumps(snap, ensure_ascii=False) + "\n\n"
                    self.wfile.write(payload.encode("utf-8"))
                    self.wfile.flush()

                    with manager.condition:
                        if manager.version == last_version:
                            manager.condition.wait(timeout=2.0)
                        last_version = manager.version
            except (BrokenPipeError, ConnectionResetError, OSError):
                return

        self._send_bytes(404, "text/plain; charset=utf-8", b"Not Found")

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/control":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                ok = manager.control(body.get("action"), body.get("value"))
                self._send_json(200, {"ok": ok})
            except Exception as e:
                self._send_json(400, {"ok": False, "error": str(e)})
            return

        self._send_bytes(404, "text/plain", b"Not Found")

    def _serve_static(self, rel_path):
        safe_path = os.path.normpath(os.path.join(BASE_DIR, rel_path))
        if not safe_path.startswith(BASE_DIR) or not os.path.isfile(safe_path):
            self._send_bytes(404, "text/plain", b"Not Found")
            return

        ext = os.path.splitext(safe_path)[1].lower()
        mime_map = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".png": "image/png",
            ".svg": "image/svg+xml",
            ".json": "application/json; charset=utf-8",
        }
        ctype = mime_map.get(ext, "application/octet-stream")
        with open(safe_path, "rb") as f:
            data = f.read()
        self._send_bytes(200, ctype, data)


def main():
    poller = threading.Thread(target=manager.run_loop, daemon=True)
    poller.start()

    cmd_listener = threading.Thread(target=manager.run_relay_command_listener, daemon=True)
    cmd_listener.start()

    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), DisplayHTTPHandler)
    print("=" * 64)
    print("  Spotify iPad Display est en ligne !")
    print("  Code de session (relais cloud) : %s" % RELAY_CHANNEL)
    print("  Sur ton iPad (depuis N'IMPORTE QUEL Wi-Fi) :")
    print("    -> %s#%s" % (GITHUB_PAGES_URL, RELAY_CHANNEL))
    print("  En local sur ton Mac :")
    print("    -> http://localhost:%d" % PORT)
    print("=" * 64)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nArrêt du serveur.")
        server.server_close()


if __name__ == "__main__":
    main()
