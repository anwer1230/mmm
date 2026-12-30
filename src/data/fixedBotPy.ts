export const FIXED_BOT_PY = String.raw`"""
متصفح ومحمل الفيديو الشامل — النسخة المصححة والمحدثة بلغة Python (جاهزة للنشر على Render / VPS)
تتضمن:
  - تنقية وإصلاح الأسماء والأخطاء الإملائية (sanitize_and_fix_title / clean_and_fix_query)
  - البحث الشامل في جميع المواقع عبر DuckDuckGo (فيديو وويب) و yt-dlp (ytsearch15)
  - البحث داخل موقع محدد (site:domain الكلمة، الكلمة | domain، أو رابط/دومين + كلمة)
  - فتح الدومينات المباشرة (مثل example.com) وعرض «فتح وتصفح الموقع بالكامل» مع استخراج الفيديوهات
  - أولوية النسخ المترجمة تلقائياً (prefer_translated) مع الأمر /translated وزر تبديل مباشر
  - وضع الخصوصية والوسيط: تمرير بث الفيديو والصور عبر الخادم (/stream و /thumb)، ودعم بروكسي خارجي
    (OUTBOUND_PROXY_URL)، والأمر /privacy.
  - جميع إصلاحات الأمان والثبات: HTML مهرب، asyncio.to_thread، حماية الشبكة الداخلية، hls.js،
    تقسيم الصفحات، زر الرجوع للقائمة، مجلدات مؤقتة مستقلة، وخيارا التحميل (متوسطة / عالية فقط).

انسخ ملف .env.example إلى .env واضبط المتغيرات داخله (يُقرأ تلقائياً عبر python-dotenv):
  BOT_TOKEN (أو TELEGRAM_BOT_TOKEN) : التوكن الجديد من @BotFather
  GEMINI_API_KEY                    : مفتاح Gemini لاستخراج النص الكامل من الصور وملفات PDF
  BASE_URL (أو PUBLIC_BASE_URL)     : رابط الخدمة العام بصيغة HTTPS مثل https://your-service.onrender.com
  OUTBOUND_PROXY_URL                : رابط بروكسي حقيقي اختياري (اتركه فارغاً إن لم تمتلك واحداً)
  PROXY_STRICT                      : false افتراضياً (عند false يعود للاتصال عبر IP الخادم عند تعطل البروكسي)
  PRIVACY_MODE_DEFAULT              : true افتراضياً
  ALLOW_DIRECT_FALLBACK             : false افتراضياً
  PROXY_ALLOW_UNRESOLVED_DNS        : false افتراضياً
  PORT                              : رقم المنفذ (اختياري، الافتراضي 8080)
"""

import asyncio
import base64
import hashlib
import hmac
import html
import io
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import tempfile
import threading
import time
import unicodedata
import urllib.parse
from collections import OrderedDict

import requests
import yt_dlp
from bs4 import BeautifulSoup
from dotenv import load_dotenv
from duckduckgo_search import DDGS
from flask import Flask, Response, render_template_string, request, stream_with_context
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update, WebAppInfo
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)
from waitress import serve

load_dotenv(override=False)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return default


BOT_TOKEN = (os.environ.get("BOT_TOKEN") or os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "").strip()
MAX_OCR_BYTES = 18 * 1024 * 1024
BASE_URL = (
    os.environ.get("BASE_URL")
    or os.environ.get("PUBLIC_BASE_URL")
    or os.environ.get("APP_URL")
    or os.environ.get("RENDER_EXTERNAL_URL")
    or ""
).strip().rstrip("/")
PORT = int(os.environ.get("PORT", "8080"))
_RAW_PROXY_URL = os.environ.get("OUTBOUND_PROXY_URL", "").strip().strip('"').strip("'").strip()
PROXY_STRICT = _env_bool("PROXY_STRICT", False)
PRIVACY_MODE_DEFAULT = _env_bool("PRIVACY_MODE_DEFAULT", True)
ALLOW_DIRECT_FALLBACK = _env_bool("ALLOW_DIRECT_FALLBACK", False)
PROXY_ALLOW_UNRESOLVED_DNS = _env_bool("PROXY_ALLOW_UNRESOLVED_DNS", False)
_PROXY_HMAC_KEY = os.urandom(32)
_SUPPORTED_PROXY_SCHEMES = ("http", "https", "socks4", "socks4a", "socks5", "socks5h")
_PLACEHOLDER_PROXY_HOSTS = {
    "example.com", "example.org", "example.net", "proxy.example.com",
    "proxy-host", "your-proxy", "your-proxy-host", "proxy.local", "host", "none", "null", "اختياري",
}


def _parse_valid_proxy(raw: str) -> tuple[str, str | None]:
    if not raw or raw.lower() in ("none", "null", "false", "off", "اختياري", "-"):
        return "", None
    low = raw.lower()
    if any(tok in low for tok in ("my_proxy", "change_me", "replace_me", "ضع_")) or ("<" in raw and ">" in raw):
        return "", "تم تجاهل قيمة OUTBOUND_PROXY_URL لأنها قيمة تجريبية غير حقيقية."
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme.lower() not in _SUPPORTED_PROXY_SCHEMES or not parsed.hostname:
        return "", "تم تجاهل OUTBOUND_PROXY_URL لأن صيغته أو بروتوكوله غير صالح."
    host = parsed.hostname.lower().strip("[]")
    if host in _PLACEHOLDER_PROXY_HOSTS or host.endswith((".example.com", ".example.org", ".example.net", ".invalid", ".test", ".example")):
        return "", "تم تجاهل OUTBOUND_PROXY_URL لأن اسم المضيف تجريبي (مثل example.com)."
    is_ip = False
    try:
        ipaddress.ip_address(host)
        is_ip = True
    except ValueError:
        is_ip = False
    creds = f"{(parsed.username or '').lower()}:{(parsed.password or '').lower()}"
    if not is_ip and creds in ("username:password", "user:pass", "user:password"):
        return "", "تم تجاهل OUTBOUND_PROXY_URL لأن بيانات الدخول تجريبية."
    return raw, None


OUTBOUND_PROXY_URL, PROXY_CONFIG_WARNING = _parse_valid_proxy(_RAW_PROXY_URL)

CACHE_TTL_SECONDS = 30 * 60
MAX_CACHE_ITEMS = 1500
MAX_PLAYLIST_ITEMS = 120
PAGE_SIZE = 8
TELEGRAM_MAX_MB = 49.0

VIDEO_EXTENSIONS = (".mp4", ".m4v", ".m3u8", ".mpd", ".webm", ".mkv", ".mov", ".avi", ".flv")
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


# ==========================================
# 1. ذاكرة مؤقتة بحد أقصى ومدة انتهاء صلاحية
# ==========================================
class TTLCache:
    def __init__(self, max_size: int, ttl_seconds: int):
        self._data: OrderedDict[str, tuple[float, dict]] = OrderedDict()
        self._max_size = max_size
        self._ttl = ttl_seconds
        self._lock = threading.Lock()

    def set(self, value: dict) -> str:
        key = secrets.token_urlsafe(8)
        now = time.time()
        with self._lock:
            self._prune(now)
            self._data[key] = (now + self._ttl, value)
            if len(self._data) > self._max_size:
                self._data.popitem(last=False)
        return key

    def get(self, key: str) -> dict | None:
        now = time.time()
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return None
            expires_at, value = entry
            if expires_at <= now:
                self._data.pop(key, None)
                return None
            self._data.move_to_end(key)
            self._data[key] = (now + self._ttl, value)
            return value

    def _prune(self, now: float) -> None:
        expired = [k for k, (exp, _) in self._data.items() if exp <= now]
        for k in expired:
            self._data.pop(k, None)


VIDEO_CACHE = TTLCache(MAX_CACHE_ITEMS, CACHE_TTL_SECONDS)
PLAYLIST_CACHE = TTLCache(250, CACHE_TTL_SECONDS)


# ==========================================
# 2. التحقق من أمان الروابط ومنع العناوين الداخلية
# ==========================================
BLOCKED_HOSTS = {
    "localhost",
    "localhost.localdomain",
    "metadata",
    "metadata.google.internal",
    "ip6-localhost",
    "ip6-loopback",
}


def _is_private_ip(addr: str) -> bool:
    ip = ipaddress.ip_address(addr.split("%")[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def assert_safe_url(raw_url: str) -> str:
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError("يُسمح فقط بروابط http:// أو https://.")
    if parsed.username or parsed.password:
        raise ValueError("لا يُسمح بإدخال بيانات دخول داخل الرابط.")
    host = (parsed.hostname or "").lower()
    if (
        not host
        or host in BLOCKED_HOSTS
        or host.endswith((".localhost", ".local", ".internal", ".arpa"))
    ):
        raise ValueError("لا يمكن فحص عناوين الشبكة الداخلية أو المحلية.")

    try:
        if _is_private_ip(host):
            raise ValueError("لا يمكن الوصول إلى عنوان IP خاص أو محلي.")
        return parsed.geturl()
    except ValueError as exc:
        if "لا يمكن الوصول" in str(exc):
            raise

    if "." not in host:
        raise ValueError("اسم النطاق في الرابط غير صالح.")

    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
    except OSError:
        if PROXY_ALLOW_UNRESOLVED_DNS and OUTBOUND_PROXY_URL:
            return parsed.geturl()
        raise ValueError("تعذر العثور على اسم النطاق المطلوب.")
    for info in infos:
        if _is_private_ip(info[4][0]):
            raise ValueError("يشير هذا النطاق إلى عنوان شبكة داخلية غير مسموح به.")
    return parsed.geturl()


def get_proxy_dict() -> dict[str, str] | None:
    if not OUTBOUND_PROXY_URL:
        return None
    return {"http": OUTBOUND_PROXY_URL, "https": OUTBOUND_PROXY_URL}


def apply_ydl_proxy(opts: dict) -> dict:
    if OUTBOUND_PROXY_URL:
        opts["proxy"] = OUTBOUND_PROXY_URL
    return opts


def redact_secrets(text: str) -> str:
    cleaned = re.sub(r"\b((?:https?|socks[45][ah]?)://)([^/\s:@]+(?::[^/\s@]*)?)@", r"\1***:***@", text or "", flags=re.IGNORECASE)
    if OUTBOUND_PROXY_URL:
        cleaned = cleaned.replace(OUTBOUND_PROXY_URL, "[redacted-proxy]")
    if BOT_TOKEN:
        cleaned = cleaned.replace(BOT_TOKEN, "***")
    if GEMINI_API_KEY:
        cleaned = cleaned.replace(GEMINI_API_KEY, "***")
    return cleaned


def sign_proxy_token(url: str, scope: str = "thumb", ttl_sec: int = CACHE_TTL_SECONDS) -> str:
    payload = json.dumps({"u": url, "s": scope, "e": int(time.time()) + ttl_sec}, separators=(",", ":")).encode("utf-8")
    encoded = base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")
    sig = hmac.new(_PROXY_HMAC_KEY, f"{scope}:{encoded}".encode("ascii"), hashlib.sha256).hexdigest()[:32]
    return f"{encoded}.{sig}"


def verify_proxy_token(token: str, expected_scope: str) -> str | None:
    if not token or "." not in token or len(token) > 4096:
        return None
    encoded, sig = token.split(".", 1)
    expected = hmac.new(_PROXY_HMAC_KEY, f"{expected_scope}:{encoded}".encode("ascii"), hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        padded = encoded + "=" * (-len(encoded) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        if data.get("s") != expected_scope or int(data.get("e", 0)) < int(time.time()):
            return None
        return str(data.get("u") or "")
    except Exception:
        return None


_STRIPPED_HEADERS = {
    "cookie", "authorization", "proxy-authorization", "x-forwarded-for",
    "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip", "host",
}


def safe_get(
    url: str,
    timeout: int = 12,
    max_redirects: int = 5,
    extra_headers: dict[str, str] | None = None,
) -> requests.Response:
    current = assert_safe_url(url)
    headers = {"User-Agent": USER_AGENT, "Accept-Language": "ar,en-US;q=0.9,en;q=0.8"}
    if extra_headers:
        for k, v in extra_headers.items():
            if k.lower().strip() not in _STRIPPED_HEADERS:
                headers[k] = v
    proxies = get_proxy_dict()
    for _ in range(max_redirects + 1):
        try:
            resp = requests.get(
                current,
                headers=headers,
                proxies=proxies,
                timeout=timeout,
                allow_redirects=False,
                stream=True,
            )
            if resp.status_code == 407 and proxies and not PROXY_STRICT:
                resp.close()
                proxies = None
                resp = requests.get(
                    current,
                    headers=headers,
                    proxies=None,
                    timeout=timeout,
                    allow_redirects=False,
                    stream=True,
                )
        except requests.RequestException:
            if proxies and not PROXY_STRICT:
                proxies = None
                resp = requests.get(
                    current,
                    headers=headers,
                    proxies=None,
                    timeout=timeout,
                    allow_redirects=False,
                    stream=True,
                )
            else:
                raise
        if 300 <= resp.status_code < 400 and resp.headers.get("Location"):
            next_url = urllib.parse.urljoin(current, resp.headers["Location"])
            resp.close()
            current = assert_safe_url(next_url)
            continue
        return resp
    raise ValueError("تجاوز الرابط الحد الأقصى لإعادة التوجيه.")


# ==========================================
# 3. تنقية وإصلاح الأسماء + كشف الروابط والدومينات + الترجمة
# ==========================================
ARABIC_TRANSLATION_KEYWORDS = ("مترجم", "مترجمة", "ترجمة", "مدبلج", "مدبلجة")
LATIN_TRANSLATION_KEYWORDS = ("sub", "subbed", "subtitle", "subtitles", "translated", "ar", "arabic")
TRANSLATION_KEYWORDS = ARABIC_TRANSLATION_KEYWORDS + LATIN_TRANSLATION_KEYWORDS
_LATIN_TRANS_RE = re.compile(r"\b(?:" + "|".join(LATIN_TRANSLATION_KEYWORDS) + r")\b", flags=re.IGNORECASE)

COMMON_FIXES = {
    "فلم": "فيلم",
    "افلام": "أفلام",
    "مترجمم": "مترجم",
    "مترجمه": "مترجمة",
    "حلقات": "حلقة",
    "موسم": "سيزون",
    "مسلسسل": "مسلسل",
}

_BARE_DOMAIN_RE = re.compile(r"^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(/[^\s]*)?$")


def sanitize_and_fix_title(raw_text: str) -> str:
    """ترشيح النص من الرموز والزوائد وتوحيد الحروف وإصلاح الأخطاء الإملائية الشائعة"""
    if not raw_text:
        return ""
    text = unicodedata.normalize("NFKC", raw_text)
    text = re.sub(r"[\[\]\(\)\{\}_|*~` + '`' + String.raw`^#\"«»“”‘’]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()

    fixed_words = []
    for raw_w in text.split():
        w = raw_w.strip("'")
        if not w:
            continue
        lw = w.lower()
        if lw in COMMON_FIXES:
            fixed_words.append(COMMON_FIXES[lw])
        else:
            w_clean = re.sub(r"(.)\1{2,}", r"\1\1", w)
            fixed_words.append(COMMON_FIXES.get(w_clean.lower(), w_clean))
    return " ".join(fixed_words).strip()


clean_and_fix_query = sanitize_and_fix_title


def normalize_site_or_url(text: str) -> str | None:
    """اكتشاف ما إذا كان المدخل رابطاً أو عنوان موقع مثل example.com"""
    cleaned = text.strip().rstrip(".,);]>")
    if not cleaned or " " in cleaned:
        return None
    if cleaned.startswith(("http://", "https://")):
        return cleaned
    if _BARE_DOMAIN_RE.match(cleaned):
        return "https://" + cleaned
    return None


def clean_domain(raw: str) -> str:
    domain = raw.strip().replace("https://", "").replace("http://", "").split("/")[0].split(":")[0].lower()
    return domain[4:] if domain.startswith("www.") else domain


def is_translated_text(text: str | None) -> bool:
    t = (text or "").lower()
    if any(k in t for k in ARABIC_TRANSLATION_KEYWORDS):
        return True
    return bool(_LATIN_TRANS_RE.search(t))


def is_translated_entry(title: str | None, info_dict: dict | None = None) -> bool:
    """التحقق مما إذا كان المقطع يحمل مؤشرات أنه مترجم أو يملك مسارات ترجمة"""
    if is_translated_text(title):
        return True
    if isinstance(info_dict, dict):
        subs = info_dict.get("subtitles") or {}
        auto_caps = info_dict.get("automatic_captions") or {}
        desc = info_dict.get("description") or ""
        if subs or is_translated_text(desc):
            return True
        if any(k.lower().startswith("ar") for k in subs) or any(k.lower().startswith("ar") for k in auto_caps):
            return True
    return False


# ==========================================
# 4. خادم البث والتصفح المباشر (Mini App Browser & Player + HLS)
# ==========================================
app = Flask(__name__)

BROWSER_PLAYER_HTML = """<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{{ title }}</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
  <style>
    body { margin: 0; background: #0e0e10; color: #f1f5f9; font-family: system-ui, sans-serif;
           display: flex; flex-direction: column; align-items: center; min-height: 100vh; }
    .bar { width: 100%; background: #1c1c21; padding: 10px 14px; box-sizing: border-box;
           display: flex; justify-content: space-between; align-items: center; font-size: 13px;
           border-bottom: 1px solid #2e2e36; }
    .bar span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 72%; color: #ddd; }
    .bar a { color: #4ea8de; text-decoration: none; font-weight: 600; white-space: nowrap; }
    video { width: 100%; max-width: 960px; max-height: 82vh; background: #000; margin-top: 12px; }
    iframe { width: 100%; height: calc(100vh - 46px); border: 0; background: #fff; }
    .gate { max-width: 440px; margin: 18vh auto 0; padding: 24px; text-align: center;
            background: #16181d; border: 1px solid #2e2e36; border-radius: 10px; line-height: 1.7; font-size: 14px; }
    .gate button { margin-top: 14px; padding: 10px 18px; border: 0; border-radius: 8px;
                   background: #f59e0b; color: #0e0e10; font-weight: 700; cursor: pointer; }
  </style>
</head>
<body>
  <div class="bar">
    <span>{{ title }}</span>
    <a href="{{ external_url }}" target="_blank" rel="noopener noreferrer">
      {% if privacy_mode %}فتح خارجياً (خارج الوسيط) ↗{% else %}فتح خارجياً ↗{% endif %}
    </a>
  </div>
  {% if is_video %}
    <video id="player" controls autoplay playsinline></video>
    <script>
      const src = {{ stream_src | tojson }};
      const isHls = {{ is_hls | tojson }};
      const video = document.getElementById("player");
      if (isHls && window.Hls && Hls.isSupported()) {
        const hls = new Hls();
        hls.loadSource(src);
        hls.attachMedia(video);
      } else {
        video.src = src;
      }
    </script>
  {% elif privacy_mode %}
    <div id="gate" class="gate">
      <strong>تنبيه خصوصية قبل فتح الصفحة الكاملة</strong>
      <p>البحث وبث الفيديو تمر عبر وسيط الخادم، لكن عرض صفحة ويب كاملة يتصل مباشرة من جهازك ويظهر عنوان IP الخاص بك للموقع.</p>
      <button type="button" onclick="openDirect()">متابعة وفتح الصفحة (اتصال مباشر من جهازك)</button>
    </div>
    <script>
      function openDirect() {
        document.getElementById("gate").remove();
        const f = document.createElement("iframe");
        f.src = {{ external_url | tojson }};
        f.referrerPolicy = "no-referrer";
        f.allowFullscreen = true;
        f.sandbox = "allow-scripts allow-same-origin allow-forms allow-presentation";
        document.body.appendChild(f);
      }
    </script>
  {% else %}
    <iframe src="{{ external_url }}" referrerpolicy="no-referrer" allowfullscreen
            sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"></iframe>
  {% endif %}
  <script>
    if (window.Telegram && window.Telegram.WebApp) {
      window.Telegram.WebApp.ready();
      window.Telegram.WebApp.expand();
    }
  </script>
</body>
</html>
"""


@app.route("/health")
def health():
    return {"ok": True, "proxy_configured": bool(OUTBOUND_PROXY_URL)}, 200


@app.route("/stream/<vid_id>")
def proxy_stream(vid_id: str):
    data = VIDEO_CACHE.get(vid_id)
    if not data or not data.get("is_video"):
        return "الفيديو غير متاح للبث.", 404
    token = request.args.get("t", "")
    if token and verify_proxy_token(token, "media") != f"item:{vid_id}":
        return "رمز البث غير صالح.", 403

    target = data.get("stream_url") or data["url"]
    headers: dict[str, str] = {}
    rng = request.headers.get("Range", "").strip()
    if rng and re.match(r"^bytes=\d*-\d*$", rng):
        headers["Range"] = rng
    try:
        upstream = safe_get(target, timeout=25, extra_headers=headers)
    except Exception:
        return "تعذر جلب البث من المصدر.", 502

    ct = (upstream.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip().lower()
    if not (ct.startswith(("video/", "audio/")) or ct in ("application/vnd.apple.mpegurl", "application/x-mpegurl", "application/octet-stream")):
        ct = "application/octet-stream"

    def generate():
        try:
            for chunk in upstream.iter_content(chunk_size=65536):
                if chunk:
                    yield chunk
        finally:
            upstream.close()

    resp = Response(stream_with_context(generate()), status=upstream.status_code, content_type=ct)
    resp.headers["Accept-Ranges"] = "bytes"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    if upstream.headers.get("Content-Length"):
        resp.headers["Content-Length"] = upstream.headers["Content-Length"]
    if upstream.headers.get("Content-Range"):
        resp.headers["Content-Range"] = upstream.headers["Content-Range"]
    return resp


@app.route("/thumb")
def proxy_thumb():
    token = request.args.get("t", "")
    target = verify_proxy_token(token, "thumb")
    if not target:
        return "رمز الصورة غير صالح.", 403
    try:
        upstream = safe_get(target, timeout=10)
    except Exception:
        return "", 502
    try:
        ct = (upstream.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if not upstream.ok or not ct.startswith("image/") or ct == "image/svg+xml":
            return "", 415
        body = upstream.raw.read(5_000_001, decode_content=True)
        if len(body) > 5_000_000:
            return "", 413
        resp = Response(body, status=200, content_type=ct)
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["Cache-Control"] = "private, max-age=1800"
        return resp
    finally:
        upstream.close()


@app.route("/watch")
def watch_item():
    vid_id = request.args.get("id", "")
    data = VIDEO_CACHE.get(vid_id)
    if not data:
        return "انتهت صلاحية الرابط، أعد إرساله للبوت.", 404

    if data.get("is_video") and not data.get("stream_url"):
        stream_url, resolved_title = resolve_stream_url(data["url"])
        data["stream_url"] = stream_url
        if resolved_title and resolved_title != "فيديو":
            data["title"] = resolved_title

    target = data.get("stream_url") or data["url"]
    if not target.startswith(("http://", "https://")):
        return "الرابط غير صالح.", 400
    p_param = request.args.get("privacy")
    privacy_mode = PRIVACY_MODE_DEFAULT if p_param is None else p_param != "0"
    is_hls = ".m3u8" in target.lower()
    media_token = sign_proxy_token(f"item:{vid_id}", "media")
    stream_src = f"/stream/{urllib.parse.quote(vid_id)}?t={urllib.parse.quote(media_token)}" if privacy_mode else target
    return render_template_string(
        BROWSER_PLAYER_HTML,
        stream_src=stream_src,
        external_url=data["url"],
        title=data.get("title", "متصفح البوت"),
        is_video=bool(data.get("is_video", True)),
        is_hls=is_hls,
        privacy_mode=privacy_mode,
    )


def run_web():
    serve(app, host="0.0.0.0", port=PORT, threads=6)


# ==========================================
# 5. البحث الشامل في كل المواقع وداخل موقع محدد
# ==========================================
def normalize_entry_url(entry: dict, parent_url: str) -> str | None:
    for key in ("webpage_url", "original_url", "url"):
        val = entry.get(key)
        if isinstance(val, str) and val.startswith(("http://", "https://")):
            return val
    vid_id = str(entry.get("id") or entry.get("url") or "").strip()
    ie_key = str(entry.get("ie_key") or "").lower()
    if vid_id and ie_key.startswith("youtube"):
        return f"https://www.youtube.com/watch?v={urllib.parse.quote(vid_id)}"
    if vid_id and ie_key == "vimeo" and vid_id.isdigit():
        return f"https://vimeo.com/{vid_id}"
    if isinstance(entry.get("url"), str) and entry["url"].strip():
        return urllib.parse.urljoin(parent_url, entry["url"].strip())
    return None


def search_across_all_websites(query: str, prefer_translated: bool = True) -> tuple[str, list[dict]]:
    """البحث عن المقطع في جميع مواقع الإنترنت مع إعطاء الأولوية للنسخ المترجمة"""
    fixed_query = sanitize_and_fix_title(query)
    has_trans_word = is_translated_text(fixed_query)
    has_arabic = bool(re.search(r"[\u0600-\u06FF]", fixed_query))
    trans_suffix = "مترجم" if has_arabic else "arabic subtitles"
    queries_to_run = [fixed_query] if (has_trans_word or not prefer_translated) else [f"{fixed_query} {trans_suffix}", fixed_query]

    results: list[dict] = []
    seen_urls: set[str] = set()

    def add_result(item: dict):
        u = item.get("url")
        if not u or not u.startswith(("http://", "https://")) or u in seen_urls:
            return
        seen_urls.add(u)
        results.append(item)

    proxy_attempts: list[str | None] = [OUTBOUND_PROXY_URL, None] if (OUTBOUND_PROXY_URL and not PROXY_STRICT) else [OUTBOUND_PROXY_URL or None]

    for proxy_arg in proxy_attempts:
        before = len(results)
        try:
            with DDGS(proxy=proxy_arg) as ddgs:
                for q in queries_to_run:
                    try:
                        for v in ddgs.videos(q, max_results=10):
                            v_url = v.get("content") or v.get("embed_url")
                            v_title = sanitize_and_fix_title(v.get("title") or "فيديو")
                            publisher = v.get("publisher") or urllib.parse.urlparse(v_url or "").netloc
                            add_result({
                                "title": f"[{publisher}] {v_title}",
                                "url": v_url,
                                "translated": is_translated_text(f"{v_title} {v.get('description', '')}"),
                                "is_video": True,
                            })
                    except Exception:
                        pass

                for q in queries_to_run:
                    web_q = f"{q} مشاهدة وتحميل" if has_arabic else q
                    try:
                        for r in ddgs.text(web_q, max_results=8):
                            page_url = r.get("href")
                            page_title = sanitize_and_fix_title(r.get("title") or "صفحة موقع")
                            domain = urllib.parse.urlparse(page_url or "").netloc
                            add_result({
                                "title": f"[{domain}] {page_title}",
                                "url": page_url,
                                "translated": is_translated_text(f"{page_title} {r.get('body', '')}"),
                                "is_video": False,
                            })
                    except Exception:
                        pass
        except Exception:
            pass
        if len(results) > before:
            break

    # 3. بحث إضافي عبر yt-dlp (ytsearch15)
    for proxy_arg in proxy_attempts:
        before = len(results)
        ydl_opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "socket_timeout": 10}
        if proxy_arg:
            ydl_opts["proxy"] = proxy_arg
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            for q in queries_to_run:
                try:
                    info = ydl.extract_info(f"ytsearch15:{q}", download=False)
                    for e in (info.get("entries") or []):
                        if not e:
                            continue
                        v_url = normalize_entry_url(e, "https://www.youtube.com")
                        v_title = sanitize_and_fix_title(e.get("title") or "مقطع بدون عنوان")
                        add_result({
                            "title": f"[YouTube] {v_title}",
                            "url": v_url,
                            "translated": is_translated_entry(v_title, e),
                            "is_video": True,
                        })
                except Exception:
                    continue
        if len(results) > before:
            break

    if prefer_translated:
        results.sort(key=lambda x: (not x["translated"], not x["is_video"]))
    else:
        results.sort(key=lambda x: (not x["is_video"],))
    return fixed_query, results


def search_videos_smart(query: str, site_url: str | None = None, prefer_translated: bool = True) -> tuple[str, list[dict]]:
    """بحث بالاسم أو داخل موقع محدد مع إعطاء الأولوية للنسخ المترجمة"""
    if not site_url:
        return search_across_all_websites(query, prefer_translated=prefer_translated)

    domain = clean_domain(site_url)
    assert_safe_url(f"https://{domain}")
    cleaned_query = sanitize_and_fix_title(query)
    search_terms = [cleaned_query]
    if prefer_translated and not is_translated_text(cleaned_query):
        search_terms.insert(0, f"{cleaned_query} مترجم")

    results: list[dict] = []
    seen_urls: set[str] = set()

    def matches_domain(url: str) -> bool:
        host = clean_domain(urllib.parse.urlparse(url).netloc)
        return host == domain or host.endswith(f".{domain}")

    proxy_attempts: list[str | None] = [OUTBOUND_PROXY_URL, None] if (OUTBOUND_PROXY_URL and not PROXY_STRICT) else [OUTBOUND_PROXY_URL or None]
    for proxy_arg in proxy_attempts:
        before = len(results)
        try:
            with DDGS(proxy=proxy_arg) as ddgs:
                for term in search_terms:
                    try:
                        for v in ddgs.videos(f"site:{domain} {term}", max_results=10):
                            v_url = v.get("content") or v.get("embed_url") or ""
                            if not v_url or v_url in seen_urls or not matches_domain(v_url):
                                continue
                            v_title = sanitize_and_fix_title(v.get("title") or "فيديو")
                            seen_urls.add(v_url)
                            results.append({
                                "title": v_title,
                                "url": v_url,
                                "translated": is_translated_text(f"{v_title} {v.get('description', '')}"),
                                "is_video": True,
                            })
                    except Exception:
                        pass

                for term in search_terms:
                    try:
                        for r in ddgs.text(f"site:{domain} {term}", max_results=6):
                            p_url = r.get("href") or ""
                            if not p_url or p_url in seen_urls or not matches_domain(p_url):
                                continue
                            p_title = sanitize_and_fix_title(r.get("title") or "صفحة موقع")
                            seen_urls.add(p_url)
                            results.append({
                                "title": p_title,
                                "url": p_url,
                                "translated": is_translated_text(f"{p_title} {r.get('body', '')}"),
                                "is_video": False,
                            })
                    except Exception:
                        pass
        except Exception:
            pass
        if len(results) > before:
            break

    ydl_opts = apply_ydl_proxy({"quiet": True, "no_warnings": True, "extract_flat": True, "socket_timeout": 10})
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        for term in search_terms:
            try:
                info = ydl.extract_info(f"ytsearch15:site:{domain} {term}", download=False)
                for e in (info.get("entries") or []):
                    if not e:
                        continue
                    v_url = normalize_entry_url(e, f"https://{domain}")
                    if not v_url or v_url in seen_urls or not matches_domain(v_url):
                        continue
                    v_title = sanitize_and_fix_title(e.get("title") or "مقطع بدون عنوان")
                    seen_urls.add(v_url)
                    results.append({
                        "title": v_title,
                        "url": v_url,
                        "translated": is_translated_entry(v_title, e),
                        "is_video": True,
                    })
            except Exception:
                continue

    if not results:
        try:
            target = site_url if site_url.startswith(("http://", "https://")) else f"https://{domain}"
            _, scraped = scrape_page_videos(target)
            q_lower = cleaned_query.lower()
            for item in scraped:
                fixed_t = sanitize_and_fix_title(item["title"])
                if not q_lower or q_lower in fixed_t.lower() or q_lower in item["url"].lower():
                    results.append({
                        "title": fixed_t,
                        "url": item["url"],
                        "translated": is_translated_text(fixed_t),
                        "is_video": True,
                    })
        except Exception:
            pass

    if prefer_translated:
        results.sort(key=lambda x: (not x["translated"], x["title"]))
    return cleaned_query, results


# ==========================================
# 6. المحرك الهجين للاستخراج والتحميل
# ==========================================
def scrape_page_videos(page_url: str) -> tuple[str, list[dict]]:
    resp = safe_get(page_url, timeout=12)
    try:
        if not resp.ok:
            return page_url, []
        raw_bytes = resp.raw.read(2_000_000, decode_content=True)
        text = raw_bytes.decode("utf-8", errors="replace")
        final_url = resp.url
    finally:
        resp.close()

    soup = BeautifulSoup(text, "html.parser")
    page_title = sanitize_and_fix_title(soup.title.string.strip()) if (soup.title and soup.title.string) else final_url

    found: list[dict] = []
    seen: set[str] = set()

    def add_item(raw: str | None, title: str, is_video: bool = True):
        if not raw or len(found) >= MAX_PLAYLIST_ITEMS:
            return
        full = urllib.parse.urljoin(final_url, raw.strip().replace("\\/", "/"))
        if not full.startswith(("http://", "https://")) or full in seen:
            return
        seen.add(full)
        clean_t = sanitize_and_fix_title(title) or f"فيديو {len(found) + 1}"
        found.append({
            "title": clean_t[:140],
            "url": full,
            "translated": is_translated_text(clean_t),
            "is_video": is_video,
        })

    for sel in ('meta[property="og:video:secure_url"]', 'meta[property="og:video"]', 'meta[name="twitter:player:stream"]'):
        for tag in soup.select(sel):
            add_item(tag.get("content"), page_title)

    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        try:
            payload = json.loads(script.string or "{}")
            nodes = payload if isinstance(payload, list) else [payload]
            for node in nodes:
                if isinstance(node, dict) and "videoobject" in str(node.get("@type", "")).lower():
                    add_item(node.get("contentUrl") or node.get("embedUrl"), node.get("name") or page_title)
        except Exception:
            pass

    for tag in soup.find_all(["video", "source"]):
        add_item(tag.get("src") or tag.get("data-src"), tag.get("title") or "")

    for iframe in soup.find_all("iframe", src=True):
        src = iframe["src"]
        if any(k in src.lower() for k in ("embed", "player", "video", "stream", "watch")):
            add_item(src, iframe.get("title") or "مشغل مضمّن في الصفحة")

    for a_tag in soup.find_all("a", href=True):
        if urllib.parse.urlparse(a_tag["href"]).path.lower().endswith(VIDEO_EXTENSIONS):
            add_item(a_tag["href"], a_tag.get_text(strip=True))

    unescaped = text.replace("\\/", "/")
    pattern = r"https?://[^\s'\"<>\\]+?(?:\.mp4|\.m3u8|\.webm|\.mpd)(?:\?[^\s'\"<>\\]*)?"
    for idx, match in enumerate(re.findall(pattern, unescaped, flags=re.IGNORECASE)[:60]):
        add_item(match, f"رابط بث مباشر {idx + 1}")

    return page_title, found


def extract_url_content(url: str) -> tuple[str, object]:
    safe_url = assert_safe_url(url)
    path = urllib.parse.urlparse(safe_url).path.lower()
    if path.endswith(VIDEO_EXTENSIONS):
        t = sanitize_and_fix_title(os.path.basename(path)) or "فيديو مباشر"
        return "single", {"title": t, "url": safe_url, "stream_url": safe_url, "is_video": True, "translated": is_translated_text(t)}

    ydl_opts = apply_ydl_proxy({
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "playlistend": MAX_PLAYLIST_ITEMS,
        "socket_timeout": 12,
    })
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(safe_url, download=False)
            if info:
                return "ytdlp", info
    except Exception:
        pass

    try:
        page_title, scraped = scrape_page_videos(safe_url)
        return "scraped", {"title": page_title, "items": scraped}
    except Exception:
        return "webpage", {"title": safe_url, "items": []}


def resolve_stream_url(url: str) -> tuple[str, str]:
    safe_url = assert_safe_url(url)
    if urllib.parse.urlparse(safe_url).path.lower().endswith(VIDEO_EXTENSIONS):
        return safe_url, sanitize_and_fix_title(os.path.basename(urllib.parse.urlparse(safe_url).path)) or "فيديو"
    ydl_opts = apply_ydl_proxy({"quiet": True, "no_warnings": True, "noplaylist": True, "format": "best[ext=mp4]/best"})
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(safe_url, download=False)
            return info.get("url") or safe_url, sanitize_and_fix_title(info.get("title") or "فيديو")
    except Exception:
        return safe_url, "فيديو"


def download_video_file(url: str, quality: str) -> tuple[str, str, str]:
    if quality not in ("medium", "high"):
        raise ValueError("الجودة المسموحة فقط: medium أو high.")
    safe_url = assert_safe_url(url)
    if quality == "medium":
        fmt = "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[height<=480]/best"
    else:
        fmt = "bestvideo[height<=1080][ext=mp4][filesize<42M]+bestaudio[ext=m4a][filesize<8M]/best[height<=1080][ext=mp4][filesize<49M]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best"

    job_dir = tempfile.mkdtemp(prefix="anwer_dl_")
    try:
        ydl_opts = apply_ydl_proxy({
            "format": fmt,
            "noplaylist": True,
            "outtmpl": os.path.join(job_dir, "media.%(ext)s"),
            "merge_output_format": "mp4",
            "max_filesize": 60 * 1024 * 1024,
            "quiet": True,
            "no_warnings": True,
        })
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(safe_url, download=True)
            title = sanitize_and_fix_title(info.get("title") or "فيديو")
        files = [f for f in os.listdir(job_dir) if f.startswith("media.") and not f.endswith(".part")]
        if not files:
            raise RuntimeError("لم يتم إنتاج ملف بعد التحميل.")
        chosen = "media.mp4" if "media.mp4" in files else files[0]
        return os.path.join(job_dir, chosen), title, job_dir
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise


# ==========================================
# 7. معالجات تيليجرام (HTML + بحث ذكي + تصفح + جودتين فقط)
# ==========================================
def open_button(label: str, url: str, is_private: bool) -> InlineKeyboardButton:
    if is_private and url.startswith("https://"):
        return InlineKeyboardButton(label, web_app=WebAppInfo(url=url))
    return InlineKeyboardButton(label, url=url)


def render_playlist_view(pl_id: str, page: int, is_private: bool, parent_back: str = "") -> tuple[str, InlineKeyboardMarkup] | None:
    pl = PLAYLIST_CACHE.get(pl_id)
    if not pl:
        return None
    item_ids = pl["item_ids"]
    total = len(item_ids)
    total_pages = max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE)
    page = max(0, min(page, total_pages - 1))
    start = page * PAGE_SIZE
    rows: list[list[InlineKeyboardButton]] = []

    site_key = pl.get("site_key")
    if site_key and not pl.get("is_search"):
        site_url = f"{BASE_URL}/watch?id={site_key}" if BASE_URL.startswith("https://") else pl.get("source_url", "")
        rows.append([open_button("فتح وتصفح الموقع بالكامل", site_url, is_private)])

    for offset, vid_id in enumerate(item_ids[start : start + PAGE_SIZE]):
        item = VIDEO_CACHE.get(vid_id)
        if not item:
            continue
        num = start + offset + 1
        badge = "مترجم" if item.get("translated") else ("فيديو" if item.get("is_video", True) else "موقع")
        title = item["title"][:36] + ("…" if len(item["title"]) > 36 else "")
        rows.append([InlineKeyboardButton(f"{num}. {badge} | {title}", callback_data=f"sel|{vid_id}|{pl_id}|{page}")])

    if total_pages > 1:
        nav = []
        if page > 0:
            nav.append(InlineKeyboardButton("السابق", callback_data=f"pl|{pl_id}|{page - 1}"))
        nav.append(InlineKeyboardButton(f"{page + 1} / {total_pages}", callback_data="noop"))
        if page < total_pages - 1:
            nav.append(InlineKeyboardButton("التالي", callback_data=f"pl|{pl_id}|{page + 1}"))
        rows.append(nav)

    if pl.get("is_search"):
        pref = pl.get("prefer_translated", True)
        rows.append([InlineKeyboardButton(f"أولوية المترجم: {'مفعّلة' if pref else 'متوقفة'}", callback_data=f"tr|{pl_id}")])

    effective_parent = parent_back or pl.get("parent_back", "")
    if effective_parent:
        _, p_id, p_page = effective_parent.split("|")
        rows.append([InlineKeyboardButton("العودة إلى نتائج البحث", callback_data=f"pl|{p_id}|{p_page}")])

    if pl.get("is_search"):
        scope = f"داخل <code>{html.escape(pl['site_domain'])}</code>" if pl.get("site_domain") else "<b>جميع المواقع</b>"
        text = (
            f"الاسم بعد التنقية والإصلاح: <b>{html.escape(pl['fixed_query'])}</b>\n"
            f"نطاق البحث: {scope} · <b>{total}</b> نتيجة (صفحة {page + 1} من {total_pages}).\n"
            f"اختر أي نتيجة لفتحها وعرض خيارات المشاهدة أو التحميل:"
        )
    else:
        text = (
            f"<b>{html.escape(pl['title'][:150])}</b>\n"
            f"تم فتح الموقع واستخراج <b>{total}</b> فيديو (صفحة {page + 1} من {total_pages}).\n"
            f"تصفح الموقع أو اضغط على أي فيديو:"
        )
    return text, InlineKeyboardMarkup(rows)


def render_video_view(vid_id: str, data: dict, is_private: bool, back: str = "") -> tuple[str, InlineKeyboardMarkup]:
    watch_url = f"{BASE_URL}/watch?id={vid_id}" if BASE_URL.startswith("https://") else data["url"]
    if data.get("is_video", True):
        rows = [[open_button("مشاهدة (بث مباشر)", watch_url, is_private), InlineKeyboardButton("تحميل", callback_data=f"dlm|{vid_id}{back}")]]
    else:
        rows = [
            [open_button("فتح وتصفح الموقع بالكامل", watch_url, is_private)],
            [InlineKeyboardButton("محاولة تحميل كفيديو", callback_data=f"dlm|{vid_id}{back}")],
        ]
    if back:
        _, pl_id, page = back.split("|")
        rows.append([InlineKeyboardButton("العودة إلى القائمة", callback_data=f"pl|{pl_id}|{page}")])
    text = f"<b>{html.escape(data['title'][:180])}</b>\n\nاختر مشاهدة مباشرة أو تحميل (جودة متوسطة أو عالية فقط):"
    return text, InlineKeyboardMarkup(rows)


async def send_search_results(status_msg, fixed_query: str, items: list[dict], is_private: bool, site_domain: str | None = None, prefer_translated: bool = True):
    if not items:
        await status_msg.edit_text(
            f"لم يتم العثور على نتائج مطابقة لـ: <b>{html.escape(fixed_query)}</b>",
            parse_mode="HTML",
        )
        return
    ids = [VIDEO_CACHE.set(it) for it in items[:80]]
    pl_id = PLAYLIST_CACHE.set({
        "title": fixed_query,
        "fixed_query": fixed_query,
        "site_domain": site_domain,
        "prefer_translated": prefer_translated,
        "is_search": True,
        "item_ids": ids,
    })
    view = render_playlist_view(pl_id, 0, is_private)
    if view:
        await status_msg.edit_text(view[0], reply_markup=view[1], parse_mode="HTML")


async def open_and_extract_url(status_msg, url: str, is_private: bool, parent_back: str = ""):
    try:
        source_type, payload = await asyncio.to_thread(extract_url_content, url)
    except ValueError as err:
        await status_msg.edit_text(html.escape(str(err)), parse_mode="HTML")
        return
    except Exception:
        kb = InlineKeyboardMarkup([[open_button("فتح الرابط في المتصفح", url, is_private)]])
        await status_msg.edit_text("تعذر فحص الرابط تلقائياً. يمكنك فتحه مباشرة:", reply_markup=kb)
        return

    if source_type == "single":
        vid_id = VIDEO_CACHE.set(payload)
        text, kb = render_video_view(vid_id, payload, is_private, parent_back)
        await status_msg.edit_text(text, reply_markup=kb, parse_mode="HTML")
        return

    site_key = VIDEO_CACHE.set({"title": url, "url": url, "stream_url": url, "is_video": False})

    if source_type == "ytdlp":
        entries = [e for e in (payload.get("entries") or []) if e]
        if len(entries) > 1:
            ids = []
            for idx, entry in enumerate(entries[:MAX_PLAYLIST_ITEMS]):
                e_url = normalize_entry_url(entry, url)
                if not e_url:
                    continue
                v_title = sanitize_and_fix_title(entry.get("title") or f"فيديو {idx + 1}")
                ids.append(VIDEO_CACHE.set({"title": v_title, "url": e_url, "is_video": True, "translated": is_translated_entry(v_title, entry)}))
            pl_id = PLAYLIST_CACHE.set({
                "title": sanitize_and_fix_title(payload.get("title") or "قائمة فيديوهات"),
                "source_url": url,
                "site_key": site_key,
                "is_search": False,
                "parent_back": parent_back,
                "item_ids": ids,
            })
            view = render_playlist_view(pl_id, 0, is_private, parent_back)
            if view:
                await status_msg.edit_text(view[0], reply_markup=view[1], parse_mode="HTML")
                return
        v_title = sanitize_and_fix_title(payload.get("title") or "فيديو")
        item = {"title": v_title, "url": url, "is_video": True, "translated": is_translated_entry(v_title, payload)}
        vid_id = VIDEO_CACHE.set(item)
        text, kb = render_video_view(vid_id, item, is_private, parent_back)
        await status_msg.edit_text(text, reply_markup=kb, parse_mode="HTML")
        return

    scraped_items = payload.get("items", []) if isinstance(payload, dict) else []
    if scraped_items:
        ids = [VIDEO_CACHE.set(it) for it in scraped_items[:MAX_PLAYLIST_ITEMS]]
        pl_id = PLAYLIST_CACHE.set({
            "title": payload.get("title") or url,
            "source_url": url,
            "site_key": site_key,
            "is_search": False,
            "parent_back": parent_back,
            "item_ids": ids,
        })
        view = render_playlist_view(pl_id, 0, is_private, parent_back)
        if view:
            await status_msg.edit_text(view[0], reply_markup=view[1], parse_mode="HTML")
            return

    text, kb = render_video_view(site_key, {"title": url, "url": url, "is_video": False}, is_private, parent_back)
    await status_msg.edit_text(text, reply_markup=kb, parse_mode="HTML")


def _build_main_menu_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup([
        [
            InlineKeyboardButton("🌐 استخراج محتوى رابط", callback_data="ext|start"),
            InlineKeyboardButton("💬 محادثة مباشرة", callback_data="chat|start"),
        ],
        [InlineKeyboardButton("🔎 بحث عن فيديو / فتح موقع", callback_data="cmd|search")],
        [InlineKeyboardButton("🖼️ استخراج نص من صورة أو PDF", callback_data="cmd|ocr")],
        [
            InlineKeyboardButton("🌐 أولوية المترجم", callback_data="cmd|tr"),
            InlineKeyboardButton("🛡️ الخصوصية والوسيط", callback_data="cmd|privacy"),
        ],
    ])


def _get_groq_keys() -> list[str]:
    raw = (GROQ_API_KEY or "").strip().strip('"').strip("'")
    if not raw or "MY_GROQ" in raw:
        return []
    return [k.strip() for k in raw.split(",") if len(k.strip()) >= 16]


def _extract_page_text_py(raw_url: str) -> dict:
    from bs4 import BeautifulSoup
    if not re.match(r"^https?://", raw_url, re.I):
        raw_url = "https://" + raw_url
    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("الرابط غير صالح.")
    if is_private_host(parsed.hostname or ""):
        raise ValueError("لا يُسمح بفتح عناوين الشبكة الداخلية.")
    resp = requests.get(raw_url, timeout=18, headers={"User-Agent": USER_AGENT, "Accept-Language": "ar,en;q=0.9"})
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text[:2_000_000], "html.parser")
    title = (soup.title.string.strip() if soup.title and soup.title.string else parsed.netloc)[:180]
    for tag in soup(["script", "style", "noscript", "svg", "iframe"]):
        tag.decompose()
    text = re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+", " ", soup.get_text("\n"))).strip()
    full_text = f"العنوان: {title}\nالرابط: {resp.url}\n\n{text[:80000]}"
    return {"title": title, "url": resp.url, "text": full_text}


async def _send_extract_guide(message, context: ContextTypes.DEFAULT_TYPE):
    context.user_data["direct_chat"] = False
    context.user_data["extract_waiting"] = True
    await message.reply_text(
        "<b>🌐 استخراج محتوى أي رابط</b>\n\nأرسل الآن أي رابط موقع أو مقال وسأستخرج لك محتواه بالكامل مع خيارات النسخ أو التحويل لملف أو المشاركة.",
        parse_mode="HTML",
        reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton("❌ إلغاء", callback_data="ext|cancel")]]),
    )


async def extract_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    arg = " ".join(context.args).strip() if context.args else ""
    if arg:
        await _handle_link_extract_py(update, context, arg)
    else:
        await _send_extract_guide(update.message, context)


async def _handle_link_extract_py(update: Update, context: ContextTypes.DEFAULT_TYPE, raw_url: str):
    context.user_data["extract_waiting"] = False
    status = await update.message.reply_text("جاري استخراج محتوى الرابط...")
    try:
        info = await asyncio.to_thread(_extract_page_text_py, raw_url)
    except Exception as err:
        await status.edit_text(f"تعذر استخراج محتوى الرابط: {err}")
        return
    context.user_data["last_extracted"] = info
    _remember_chat_snippet(context, info["title"], info["text"])
    share_url = f"https://t.me/share/url?url={urllib.parse.quote(info['url'])}&text={urllib.parse.quote(info['title'][:120])}"
    kb = InlineKeyboardMarkup([
        [
            InlineKeyboardButton("📋 نسخ النص", callback_data="ext|copy"),
            InlineKeyboardButton("📤 مشاركة", url=share_url),
        ],
        [
            InlineKeyboardButton("📝 تحويل لملف TXT", callback_data="ext|txt"),
            InlineKeyboardButton("🏠 القائمة الرئيسية", callback_data="cmd|menu"),
        ],
    ])
    preview = html.escape(info["text"][:3200])
    await status.edit_text(f"<b>🌐 {html.escape(info['title'])}</b>\n\n{preview}", parse_mode="HTML", reply_markup=kb)


def _build_chat_control_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("📥 تصدير كل النصوص ملف", callback_data="chat|export")],
        [
            InlineKeyboardButton("🗑️ مسح المحادثة", callback_data="chat|clear"),
            InlineKeyboardButton("❌ إغلاق المحادثة", callback_data="chat|stop"),
        ],
        [InlineKeyboardButton("🏠 القائمة الرئيسية", callback_data="cmd|menu")],
    ])


def _remember_chat_snippet(context: ContextTypes.DEFAULT_TYPE, label: str, text: str):
    clean = (text or "").strip()
    if not clean:
        return
    bucket = context.user_data.setdefault("captured_texts", [])
    if not any(item.get("text") == clean for item in bucket):
        bucket.append({"label": label[:48], "text": clean[:50000]})
        if len(bucket) > 50:
            del bucket[:-50]


def _call_direct_chat_gemini(user_text: str, history: list, captured: list) -> dict:
    import json as _json
    groq_keys = _get_groq_keys()
    has_gemini = bool(GEMINI_API_KEY and "MY_GEMINI" not in GEMINI_API_KEY)
    if not groq_keys and not has_gemini:
        raise ValueError("خدمة المحادثة المباشرة غير مفعّلة لأن GROQ_API_KEY و GEMINI_API_KEY غير مضبوطين في متغيرات البيئة.")
    history_txt = "\n".join(
        f"{'المستخدم' if m['role'] == 'user' else 'المساعد'}: {m['text'][:1200]}"
        for m in history[-20:]
    )
    snippets_txt = "\n".join(
        f"[{i+1}] {s.get('label', 'نص')}: {s.get('text', '')[:1500]}"
        for i, s in enumerate(captured[-15:])
    )
    full_input = (
        (f"[سجل المحادثة السابقة]:\n{history_txt}\n\n" if history_txt else "")
        + f"[رسالة المستخدم الحالية]:\n{user_text[:12000]}\n\n"
        + (f"[النصوص الملتقطة في جلسة المستخدم ({len(captured)})]:\n{snippets_txt}" if captured else "[لا توجد نصوص ملتقطة بعد]")
    )
    schema = {
        "type": "object",
        "properties": {
            "reply": {"type": "string"},
            "action": {"type": "string", "enum": ["reply", "create_file", "copy_bot_texts_to_file"]},
            "copy_format": {"type": "string", "enum": ["txt", "md", "csv", "json", "html"]},
            "file": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "format": {"type": "string", "enum": ["txt", "md", "csv", "json", "html"]},
                    "filename": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["title", "format", "filename", "content"],
            },
        },
        "required": ["reply", "action"],
    }
    sys_msg = (
        "أنت المساعد المباشر داخل بوت أنور ميديا. أجب بدقة ووضوح على أي سؤال. "
        "إذا طلب المستخدم إنشاء ملف فأعد action='create_file' مع كائن file كامل. "
        "إذا طلب نسخ كل نصوص البوت أو المحادثة في ملف فأعد action='copy_bot_texts_to_file'. "
        "لا تدّعِ القدرة على قراءة رسائل قديمة من بوت آخر دون إعادة توجيهها هنا."
    )
    for gkey in groq_keys:
        try:
            gresp = requests.post(
                "https://api.groq.com/openai/v1/chat/completions",
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {gkey}"},
                json={
                    "model": os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile"),
                    "messages": [
                        {"role": "system", "content": sys_msg + "\nJSON schema:\n" + _json.dumps(schema, ensure_ascii=False)},
                        {"role": "user", "content": full_input},
                    ],
                    "response_format": {"type": "json_object"},
                    "temperature": 0.4,
                },
                timeout=35,
            )
            if gresp.ok:
                raw = ((gresp.json().get("choices") or [{}])[0].get("message") or {}).get("content", "").strip()
                if raw:
                    try:
                        return _json.loads(raw)
                    except Exception:
                        return {"reply": raw, "action": "reply"}
        except Exception:
            continue
    if not has_gemini:
        raise RuntimeError("تعذر الحصول على رد من GROQ_API_KEY حالياً.")
    payload = {
        "model": "gemini-helium",
        "system_instruction": sys_msg,
        "input": full_input,
        "store": False,
        "response_format": {
            "type": "text",
            "mime_type": "application/json",
            "schema": schema,
        },
    }
    resp = requests.post(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY, "User-Agent": "aistudio-build"},
        json=payload,
        timeout=90,
    )
    if not resp.ok:
        raise RuntimeError(f"تعذر الحصول على رد من المحادثة المباشرة (HTTP {resp.status_code}).")
    data = resp.json()
    raw = (data.get("output_text") or "").strip()
    if not raw:
        raise RuntimeError("لم يُعد النموذج أي رد.")
    try:
        return _json.loads(raw)
    except Exception:
        return {"reply": raw, "action": "reply"}


async def _send_chat_export_file(message, context: ContextTypes.DEFAULT_TYPE, fmt: str = "txt"):
    import io as _io
    bucket = context.user_data.get("captured_texts") or []
    if not bucket:
        history = context.user_data.get("chat_history") or []
        bucket = [
            {"label": "رسالة المستخدم" if m["role"] == "user" else "رد البوت", "text": m["text"]}
            for m in history if m.get("text")
        ]
    if not bucket:
        await message.reply_text(
            "لا توجد نصوص ملتقطة في هذه الجلسة بعد. أعد توجيه (Forward) أو الصق النصوص هنا ثم اضغط «تصدير كل النصوص ملف».",
            reply_markup=_build_chat_control_keyboard(),
        )
        return
    safe_fmt = fmt if fmt in ("txt", "md", "csv", "json", "html") else "txt"
    joined = "\n\n".join(f"=== {i+1}. {it.get('label', 'نص')} ===\n{it.get('text', '')}" for i, it in enumerate(bucket))
    buf = _io.BytesIO(joined.encode("utf-8"))
    buf.name = f"bot_texts.{safe_fmt}"
    await message.reply_document(
        document=buf,
        caption=f"تم تصدير كل النصوص ({len(bucket)} نص).",
        reply_markup=_build_chat_control_keyboard(),
    )


async def _send_direct_chat_intro(message, context: ContextTypes.DEFAULT_TYPE):
    context.user_data["direct_chat"] = True
    count = len(context.user_data.get("captured_texts") or [])
    await message.reply_text(
        "<b>💬 محادثة مباشرة مع البوت</b>\n\n"
        "المحادثة المباشرة مفعّلة الآن — اسأل أي سؤال، أو اطلب إنشاء ملف، أو اطلب «انسخ كل النصوص في البوت وسويها ملف».\n"
        f"عدد النصوص الملتقطة في الجلسة حالياً: <b>{count}</b>\n"
        "للنصوص من محادثة قديمة أو بوت آخر، أعد توجيهها هنا وسأضمّها كلها في الملف.",
        parse_mode="HTML",
        reply_markup=_build_chat_control_keyboard(),
    )


async def chat_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data["direct_chat"] = True
    arg = " ".join(context.args).strip() if context.args else ""
    if arg:
        await _handle_direct_chat_text(update, context, arg)
    else:
        await _send_direct_chat_intro(update.message, context)


async def _handle_direct_chat_text(update: Update, context: ContextTypes.DEFAULT_TYPE, raw_text: str):
    import io as _io
    _remember_chat_snippet(context, "رسالة المستخدم", raw_text)
    history = context.user_data.setdefault("chat_history", [])
    captured = context.user_data.get("captured_texts") or []
    try:
        res = await asyncio.to_thread(_call_direct_chat_gemini, raw_text, history, captured)
    except Exception as err:
        await update.message.reply_text(str(err), reply_markup=_build_chat_control_keyboard())
        return

    reply = str(res.get("reply") or "تم تنفيذ طلبك.").strip()
    history.append({"role": "user", "text": raw_text})
    history.append({"role": "assistant", "text": reply})
    if len(history) > 32:
        del history[:-32]

    for chunk in _split_telegram_text(reply)[:15]:
        await update.message.reply_text(chunk, reply_markup=_build_chat_control_keyboard())

    action = res.get("action")
    if action == "copy_bot_texts_to_file":
        await _send_chat_export_file(update.message, context, str(res.get("copy_format") or "txt"))
    elif action == "create_file" and isinstance(res.get("file"), dict):
        fobj = res["file"]
        fmt = str(fobj.get("format") or "txt").lower().strip(".")
        if fmt not in ("txt", "md", "csv", "json", "html"):
            fmt = "txt"
        content = str(fobj.get("content") or "")
        safe_title = re.sub(r'[/\\:*?"<>|\x00-\x1f]', " ", str(fobj.get("title") or "document")).strip()[:40] or "document"
        buf = _io.BytesIO(content.encode("utf-8"))
        buf.name = f"{safe_title}.{fmt}"
        _remember_chat_snippet(context, safe_title, content)
        await update.message.reply_document(
            document=buf,
            caption=f"تم إنشاء الملف: {safe_title} ({fmt.upper()})",
            reply_markup=_build_chat_control_keyboard(),
        )


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    chat = update.effective_chat
    if chat and chat.type == "private":
        try:
            from telegram import MenuButtonCommands
            await context.bot.set_chat_menu_button(chat_id=chat.id, menu_button=MenuButtonCommands())
        except Exception:
            pass
    await update.message.reply_text(
        "<b>🏠 القائمة الرئيسية — المتصفح ومحمل الفيديو الشامل</b>\n\n"
        "• <b>اكتب اسم أي مقطع أو فيلم:</b> سأصحح الاسم تلقائياً وأبحث في <b>كل المواقع كافة</b> مع إعطاء الأولوية للنسخ <b>المترجمة</b>.\n"
        "• <b>ابحث داخل موقع محدد:</b> <code>site:youtube.com شرح بايثون</code> أو <code>شرح بايثون | youtube.com</code> أو رابط متبوع بكلمة بحث.\n"
        "• <b>أرسل عنوان موقع أو رابط:</b> مثل <code>vimeo.com</code> أو رابطاً كاملاً — سأفتحه مباشرة وأستخرج فيديوهاته للمشاهدة أو التحميل (متوسط / عالي فقط).\n"
        "• <b>استخراج النص من الصور وPDF:</b> أرسل أي صورة أو ملف PDF وسأستخرج لك كل محتواه النصي كاملاً كما هو.\n"
        "• <b>الأوامر:</b> /menu القائمة · /search بحث · /ocr استخراج نص · /translated المترجم · /privacy الخصوصية.",
        parse_mode="HTML",
        reply_markup=_build_main_menu_keyboard(),
    )


async def ocr_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "<b>🖼️ استخراج النص الكامل من الصور وملفات PDF</b>\n\n"
        "أرسل الآن أي صورة أو ملف PDF مباشرة في المحادثة وسأستخرج لك كامل محتواه النصي كما هو.",
        parse_mode="HTML",
        reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton("🏠 القائمة الرئيسية", callback_data="cmd|menu")]]),
    )


async def search_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "<b>🔎 البحث الذكي وفتح المواقع</b>\n\n"
        "اكتب اسم الفيديو أو الفيلم مباشرة، أو استخدم <code>site:youtube.com شرح</code>، أو أرسل رابط الموقع مثل <code>vimeo.com</code>.",
        parse_mode="HTML",
        reply_markup=InlineKeyboardMarkup([[InlineKeyboardButton("🏠 القائمة الرئيسية", callback_data="cmd|menu")]]),
    )


async def privacy_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    arg = (context.args[0].strip().lower() if context.args else "")
    enabled = context.user_data.get("privacy_mode", PRIVACY_MODE_DEFAULT)
    if arg in ("on", "1", "تفعيل"):
        enabled = True
        context.user_data["privacy_mode"] = True
    elif arg in ("off", "0", "ايقاف", "إيقاف"):
        enabled = False
        context.user_data["privacy_mode"] = False
    proxy_state = "مفعّل" if OUTBOUND_PROXY_URL else "غير مضبوط (تمر الطلبات عبر IP الخادم نفسه)"
    await update.message.reply_text(
        "<b>حالة الخصوصية والوسيط</b>\n\n"
        f"• وضع الخصوصية: <b>{'مفعّل' if enabled else 'متوقف'}</b>\n"
        f"• البروكسي الخارجي: <b>{proxy_state}</b>\n\n"
        "تمر عمليات البحث والفحص والتحميل وبث الفيديو عبر الخادم لإخفاء IP جهازك؛ أما الصفحات الكاملة فتتصل مباشرة من جهازك بعد التأكيد.",
        parse_mode="HTML",
    )


async def toggle_translated_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    current = context.user_data.get("prefer_translated", True)
    context.user_data["prefer_translated"] = not current
    state = "تفعيل" if not current else "إيقاف"
    await update.message.reply_text(f"تم <b>{state}</b> أولوية النسخ المترجمة في نتائج البحث.", parse_mode="HTML")


async def handle_message(update: Update, context: ContextTypes.DEFAULT_TYPE):
    raw_text = (update.message.text or "").strip()
    if not raw_text:
        return

    if context.user_data.get("extract_waiting"):
        await _handle_link_extract_py(update, context, raw_text)
        return

    if context.user_data.get("direct_chat"):
        await _handle_direct_chat_text(update, context, raw_text)
        return

    _remember_chat_snippet(context, "رسالة", raw_text)
    is_private = update.effective_chat.type == "private"
    prefer_trans = context.user_data.get("prefer_translated", True)

    # 1. رابط كامل (وحده أو متبوع بنص بحث داخل الموقع)
    url_match = re.search(r"https?://\S+", raw_text)
    if url_match:
        url = url_match.group(0).rstrip(".,);]>")
        extra_query = raw_text.replace(url_match.group(0), "").strip()
        if extra_query:
            domain = clean_domain(urllib.parse.urlparse(url).netloc)
            status = await update.message.reply_text(
                f"جاري البحث داخل <code>{html.escape(domain)}</code> عن: <b>{html.escape(sanitize_and_fix_title(extra_query))}</b>...",
                parse_mode="HTML",
            )
            try:
                fixed_q, items = await asyncio.to_thread(search_videos_smart, extra_query, url, prefer_trans)
                await send_search_results(status, fixed_q, items, is_private, domain, prefer_trans)
            except ValueError as err:
                await status.edit_text(html.escape(str(err)), parse_mode="HTML")
            return
        status = await update.message.reply_text("جاري فتح الموقع واستخراج كل ما فيه...")
        await open_and_extract_url(status, url, is_private)
        return

    # 2. عنوان موقع بدون https:// (مثل vimeo.com)
    detected_url = normalize_site_or_url(raw_text)
    if detected_url:
        status = await update.message.reply_text("جاري فتح الموقع واستخراج كل ما فيه...")
        await open_and_extract_url(status, detected_url, is_private)
        return

    # 3. البحث داخل موقع بصيغة site:domain الاسم أو الاسم | domain
    site_domain = None
    search_query = raw_text
    site_match = re.search(r"\bsite:([^\s]+)\s+(.+)", raw_text, flags=re.IGNORECASE)
    if site_match:
        site_domain = clean_domain(site_match.group(1))
        search_query = site_match.group(2).strip()
    elif "|" in raw_text:
        left, right = raw_text.split("|", 1)
        cand_domain = clean_domain(right)
        if left.strip() and "." in cand_domain and " " not in cand_domain:
            search_query = left.strip()
            site_domain = cand_domain
    else:
        tokens = raw_text.split(None, 1)
        if len(tokens) == 2 and normalize_site_or_url(tokens[0]):
            site_domain = clean_domain(tokens[0])
            search_query = tokens[1].strip()

    fixed_preview = sanitize_and_fix_title(search_query)
    status = await update.message.reply_text(
        f"جاري تنقية الاسم والبحث عن: <b>{html.escape(fixed_preview)}</b>...",
        parse_mode="HTML",
    )
    try:
        fixed_q, items = await asyncio.to_thread(search_videos_smart, search_query, site_domain, prefer_trans)
        await send_search_results(status, fixed_q, items, is_private, site_domain, prefer_trans)
    except ValueError as err:
        await status.edit_text(html.escape(str(err)), parse_mode="HTML")


async def button_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    if query.data == "noop":
        return

    parts = query.data.split("|")
    action = parts[0]
    is_private = update.effective_chat.type == "private"

    if action == "ext":
        import io as _io
        sub = parts[1] if len(parts) > 1 else ""
        if sub == "start":
            await _send_extract_guide(query.message, context)
            return
        if sub == "cancel":
            context.user_data["extract_waiting"] = False
            await query.message.reply_text("تم إلغاء وضع استخراج المحتوى.", reply_markup=_build_main_menu_keyboard())
            return
        info = context.user_data.get("last_extracted")
        if not info:
            await query.message.reply_text("أعد إرسال الرابط أولاً لاستخراج محتواه.")
            return
        if sub == "copy":
            for chunk in _split_telegram_text(info["text"])[:6]:
                await query.message.reply_text(chunk)
            return
        if sub == "txt":
            buf = _io.BytesIO(info["text"].encode("utf-8"))
            buf.name = "extracted_content.txt"
            await query.message.reply_document(document=buf, caption="تم تحويل محتوى الرابط إلى ملف TXT.")
            return

    if action == "chat":
        sub = parts[1] if len(parts) > 1 else ""
        if sub == "start":
            await _send_direct_chat_intro(query.message, context)
            return
        if sub == "stop":
            context.user_data["direct_chat"] = False
            await query.message.reply_text(
                "تم إغلاق المحادثة المباشرة والعودة للوضع العادي.",
                reply_markup=_build_main_menu_keyboard(),
            )
            return
        if sub == "clear":
            context.user_data["chat_history"] = []
            context.user_data["direct_chat"] = True
            await query.message.reply_text(
                "تم مسح سجل المحادثة. اكتب سؤالك الجديد الآن.",
                reply_markup=_build_chat_control_keyboard(),
            )
            return
        if sub == "export":
            await _send_chat_export_file(query.message, context, "txt")
            return

    if action == "cmd":
        sub = parts[1] if len(parts) > 1 else ""
        if sub == "menu":
            await query.message.reply_text(
                "<b>🏠 القائمة الرئيسية — اختر الوظيفة المطلوبة:</b>",
                parse_mode="HTML",
                reply_markup=_build_main_menu_keyboard(),
            )
            return
        if sub == "ocr":
            await query.message.reply_text(
                "<b>🖼️ استخراج النص الكامل من الصور وملفات PDF</b>\n\nأرسل الآن أي صورة أو ملف PDF مباشرة في المحادثة.",
                parse_mode="HTML",
            )
            return
        if sub == "search":
            await query.message.reply_text(
                "<b>🔎 البحث الذكي وفتح المواقع</b>\n\nاكتب اسم الفيديو أو الفيلم أو أرسل رابط الموقع مباشرة.",
                parse_mode="HTML",
            )
            return
        if sub == "tr":
            next_pref = not context.user_data.get("prefer_translated", True)
            context.user_data["prefer_translated"] = next_pref
            await query.message.reply_text(
                "تم <b>تفعيل</b> أولوية النسخ المترجمة." if next_pref else "تم <b>إيقاف</b> أولوية النسخ المترجمة.",
                parse_mode="HTML",
            )
            return
        if sub == "privacy":
            enabled = context.user_data.get("privacy_mode", PRIVACY_MODE_DEFAULT)
            proxy_state = "مفعّل" if OUTBOUND_PROXY_URL else "غير مضبوط (تمر الطلبات عبر IP الخادم نفسه)"
            await query.message.reply_text(
                f"<b>حالة الخصوصية والوسيط</b>\n• وضع الخصوصية: <b>{'مفعّل' if enabled else 'متوقف'}</b>\n• البروكسي الخارجي: <b>{proxy_state}</b>",
                parse_mode="HTML",
            )
            return

    if action == "tr":
        pl_id = parts[1]
        pl = PLAYLIST_CACHE.get(pl_id)
        if not pl or not pl.get("is_search"):
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد البحث.")
            return
        next_pref = not pl.get("prefer_translated", True)
        pl["prefer_translated"] = next_pref
        context.user_data["prefer_translated"] = next_pref
        entries = [(vid_id, VIDEO_CACHE.get(vid_id)) for vid_id in pl["item_ids"]]
        entries = [(k, v) for k, v in entries if v]
        entries.sort(key=lambda pair: (not pair[1].get("translated") if next_pref else False, not pair[1].get("is_video", True)))
        pl["item_ids"] = [k for k, _ in entries]
        view = render_playlist_view(pl_id, 0, is_private)
        if view:
            await query.edit_message_text(view[0], reply_markup=view[1], parse_mode="HTML")
        return

    if action == "pl":
        view = render_playlist_view(parts[1], int(parts[2]), is_private)
        if not view:
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد البحث أو إرسال الرابط.")
            return
        await query.edit_message_text(view[0], reply_markup=view[1], parse_mode="HTML")
        return

    if action == "sel":
        vid_id = parts[1]
        data = VIDEO_CACHE.get(vid_id)
        if not data:
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد البحث أو إرسال الرابط.")
            return
        back = f"|{parts[2]}|{parts[3]}" if len(parts) >= 4 else ""
        if not data.get("is_video", True):
            await query.edit_message_text("جاري الفتح والفحص...")
            await open_and_extract_url(query.message, data["url"], is_private, back)
            return
        text, kb = render_video_view(vid_id, data, is_private, back)
        await query.edit_message_text(text, reply_markup=kb, parse_mode="HTML")
        return

    if action == "vw":
        vid_id = parts[1]
        data = VIDEO_CACHE.get(vid_id)
        if not data:
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد البحث أو إرسال الرابط.")
            return
        back = f"|{parts[2]}|{parts[3]}" if len(parts) >= 4 else ""
        text, kb = render_video_view(vid_id, data, is_private, back)
        await query.edit_message_text(text, reply_markup=kb, parse_mode="HTML")
        return

    if action == "dlm":
        vid_id = parts[1]
        data = VIDEO_CACHE.get(vid_id)
        if not data:
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد إرسال الرابط.")
            return
        back = f"|{parts[2]}|{parts[3]}" if len(parts) >= 4 else ""
        kb = InlineKeyboardMarkup([
            [
                InlineKeyboardButton("جودة متوسطة (480p)", callback_data=f"dl|m|{vid_id}{back}"),
                InlineKeyboardButton("جودة عالية (1080p)", callback_data=f"dl|h|{vid_id}{back}"),
            ],
            [InlineKeyboardButton("رجوع", callback_data=f"vw|{vid_id}{back}")],
        ])
        await query.edit_message_text(
            f"<b>تحميل:</b> {html.escape(data['title'][:160])}\n\nاختر الجودة (متوسطة أو عالية فقط):",
            reply_markup=kb,
            parse_mode="HTML",
        )
        return

    if action == "dl":
        quality = "medium" if parts[1] == "m" else "high"
        vid_id = parts[2]
        data = VIDEO_CACHE.get(vid_id)
        if not data:
            await query.edit_message_text("انتهت صلاحية الجلسة، أعد إرسال الرابط.")
            return
        q_label = "المتوسطة (480p)" if quality == "medium" else "العالية (1080p)"
        await query.edit_message_text(f"جاري التحميل بالجودة <b>{q_label}</b>...", parse_mode="HTML")

        job_dir = None
        try:
            file_path, title, job_dir = await asyncio.to_thread(download_video_file, data["url"], quality)
            size_mb = os.path.getsize(file_path) / (1024 * 1024)
            if size_mb > TELEGRAM_MAX_MB:
                await query.edit_message_text(
                    f"حجم الملف (<b>{size_mb:.1f} MB</b>) يتجاوز حد البوت في تيليجرام (50 MB).\n"
                    f"جرّب <b>الجودة المتوسطة</b> أو استخدم <b>المشاهدة المباشرة</b>.",
                    parse_mode="HTML",
                )
            else:
                with open(file_path, "rb") as fh:
                    await query.message.reply_video(
                        video=fh,
                        caption=f"<b>{html.escape(title[:180])}</b>\nالجودة: {q_label}",
                        parse_mode="HTML",
                        supports_streaming=True,
                    )
                await query.message.delete()
        except Exception as err:
            await query.edit_message_text(
                f"تعذر التحميل المباشر لهذا الرابط:\n<code>{html.escape(redact_secrets(str(err))[:140])}</code>",
                parse_mode="HTML",
            )
        finally:
            if job_dir:
                shutil.rmtree(job_dir, ignore_errors=True)


_OCR_EXT_MIME = {
    ".pdf": "application/pdf",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".heic": "image/heic",
    ".heif": "image/heif",
}

_OCR_SYSTEM_INSTRUCTION = (
    "أنت محرك نسخ نصي (OCR) دقيق للغاية. استخرج كل النص المرئي داخل الصورة أو ملف PDF كاملاً وحرفياً كما هو دون حذف أو اختصار أو تلخيص أو ترجمة أو شرح. "
    "حافظ على اللغة الأصلية والرموز والأرقام وعلامات الترقيم والأسطر والترتيب الطبيعي للقراءة وكل الصفحات. لا تضف أي مقدمات أو خواتيم؛ أعد النص الخام فقط. "
    "إذا لم يوجد أي نص مقروء فأعد سلسلة فارغة فقط."
)


def _resolve_ocr_mime(mime_type: str | None, file_name: str | None) -> tuple[str, str] | None:
    norm = (mime_type or "").lower().split(";")[0].strip()
    if norm == "application/pdf":
        return "document", "application/pdf"
    if norm == "image/jpg":
        return "image", "image/jpeg"
    if norm in ("image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff", "image/heic", "image/heif"):
        return "image", norm
    ext = os.path.splitext(file_name or "")[1].lower()
    mapped = _OCR_EXT_MIME.get(ext)
    if mapped == "application/pdf":
        return "document", mapped
    if mapped:
        return "image", mapped
    return None


def _verify_ocr_magic_bytes(data: bytes, expected_mime: str) -> bool:
    if len(data) < 8:
        return False
    if expected_mime == "application/pdf":
        return b"%PDF-" in data[:1024]
    if expected_mime == "image/jpeg":
        return data[:3] == b"\xff\xd8\xff"
    if expected_mime == "image/png":
        return data[:4] == b"\x89PNG"
    if expected_mime == "image/gif":
        return data[:6] in (b"GIF87a", b"GIF89a")
    if expected_mime == "image/webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    if expected_mime == "image/bmp":
        return data[:2] == b"BM"
    if expected_mime == "image/tiff":
        return data[:4] in (b"II*\x00", b"MM\x00*")
    if expected_mime in ("image/heic", "image/heif"):
        return len(data) >= 12 and data[4:8] == b"ftyp"
    return False


def _split_telegram_text(full_text: str, max_len: int = 3900) -> list[str]:
    text = full_text.strip()
    if not text:
        return []
    chunks = []
    pos = 0
    while pos < len(text):
        if pos + max_len >= len(text):
            chunks.append(text[pos:])
            break
        end = pos + max_len
        min_break = pos + int(max_len * 0.55)
        cut = text.rfind("\n\n", min_break, end)
        if cut == -1:
            cut = text.rfind("\n", min_break, end)
        if cut == -1:
            cut = text.rfind(" ", min_break, end)
        if cut == -1:
            chunks.append(text[pos:end])
            pos = end
        else:
            chunks.append(text[pos:cut])
            pos = cut + 1
    return [c for c in chunks if c]


def _extract_verbatim_text_gemini(file_bytes: bytes, kind: str, mime_type: str) -> str:
    if not GEMINI_API_KEY or "MY_GEMINI" in GEMINI_API_KEY:
        raise ValueError("خدمة استخراج النص غير مفعّلة بعد لأن GEMINI_API_KEY غير مضبوط.")
    if len(file_bytes) > MAX_OCR_BYTES:
        raise ValueError("حجم الملف يتجاوز الحد المسموح (18 MB).")
    if not _verify_ocr_magic_bytes(file_bytes, mime_type):
        raise ValueError("محتوى الملف لا يطابق صيغة صورة أو PDF صالحة.")

    payload = {
        "model": "gemini-helium",
        "system_instruction": _OCR_SYSTEM_INSTRUCTION,
        "input": [
            {"type": kind, "mime_type": mime_type, "data": base64.b64encode(file_bytes).decode("ascii")},
            {"type": "text", "text": "استخرج جميع النصوص الموجودة في هذا الملف كاملةً وحرفياً كما هي بالضبط، دون إضافة أو حذف أو تلخيص."},
        ],
        "generation_config": {"thinking_level": "low"},
        "store": False,
    }
    resp = requests.post(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY, "User-Agent": "aistudio-build"},
        json=payload,
        timeout=90,
    )
    if not resp.ok:
        raise RuntimeError(f"تعذر استخراج النص (HTTP {resp.status_code}).")
    data = resp.json()
    out = data.get("output_text")
    if isinstance(out, str) and out.strip():
        return out.replace("\r\n", "\n").strip()
    parts = []
    for step in (data.get("steps") or []):
        if step.get("type") == "model_output":
            for block in (step.get("content") or []):
                if block.get("type") == "text" and isinstance(block.get("text"), str):
                    parts.append(block["text"])
    return "\n".join(parts).replace("\r\n", "\n").strip()


async def _run_ocr_for_message(update: Update, file_obj, kind: str, mime_type: str, file_name: str, kind_label: str):
    if not GEMINI_API_KEY or "MY_GEMINI" in GEMINI_API_KEY:
        await update.message.reply_text("ميزة استخراج النص غير مفعّلة لأن GEMINI_API_KEY غير مضبوط في متغيرات البيئة.")
        return
    if file_obj.file_size and file_obj.file_size > MAX_OCR_BYTES:
        await update.message.reply_text("حجم الملف يتجاوز الحد المسموح (18 MB).")
        return
    status_msg = await update.message.reply_text(f"جاري قراءة {kind_label} واستخراج كل المحتوى النصي كاملاً كما هو...")
    try:
        tg_file = await file_obj.get_file()
        raw = bytes(await tg_file.download_as_bytearray())
        extracted = await asyncio.to_thread(_extract_verbatim_text_gemini, raw, kind, mime_type)
        if not extracted:
            await status_msg.edit_text("لم يتم العثور على أي نص واضح داخل هذا الملف.")
            return
        chunks = _split_telegram_text(extracted)
        if len(chunks) == 1:
            header = "النص المستخرج كاملاً كما هو:\n\n"
            if len(header) + len(chunks[0]) <= 4090:
                await status_msg.edit_text(header + chunks[0])
            else:
                await status_msg.edit_text(f"تم استخراج النص كاملاً ({len(extracted)} حرفاً):")
                await update.message.reply_text(chunks[0])
            return
        send_count = min(len(chunks), 25)
        await status_msg.edit_text(f"تم استخراج النص كاملاً ({len(extracted)} حرفاً · {len(chunks)} أجزاء):")
        for chunk in chunks[:send_count]:
            await update.message.reply_text(chunk)
            await asyncio.sleep(0.25)
        if len(chunks) > 2 or len(chunks) > send_count:
            safe_base = re.sub(r"[^\w-]+", "_", os.path.splitext(file_name or "document")[0]).strip("_")[:60] or "extracted"
            buf = io.BytesIO(extracted.encode("utf-8"))
            buf.name = f"{safe_base}_text.txt"
            await update.message.reply_document(document=buf, caption=f"الملف النصي الكامل ({len(extracted)} حرفاً)")
    except Exception as err:
        await status_msg.edit_text(redact_secrets(str(err))[:300] or "تعذر استخراج النص حالياً.")


async def handle_photo(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not update.message or not update.message.photo:
        return
    largest = update.message.photo[-1]
    await _run_ocr_for_message(update, largest, "image", "image/jpeg", "photo.jpg", "الصورة")


async def handle_document(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not update.message or not update.message.document:
        return
    doc = update.message.document
    resolved = _resolve_ocr_mime(doc.mime_type, doc.file_name)
    if not resolved:
        await update.message.reply_text("لاستخراج النص، يرجى إرسال صورة (JPG / PNG / WebP / GIF / BMP / TIFF / HEIC) أو ملف PDF فقط.")
        return
    kind, mime_type = resolved
    await _run_ocr_for_message(update, doc, kind, mime_type, doc.file_name or "document.pdf", "ملف PDF" if kind == "document" else "الصورة")


async def _register_commands(application: Application):
    from telegram import (
        BotCommand,
        BotCommandScopeAllGroupChats,
        BotCommandScopeAllPrivateChats,
        BotCommandScopeDefault,
        MenuButtonCommands,
    )
    commands = [
        BotCommand("menu", "🏠 القائمة الرئيسية وأزرار التحكم"),
        BotCommand("extract", "🌐 استخراج كل محتوى أي رابط (نسخ/ملف/مشاركة)"),
        BotCommand("chat", "💬 محادثة مباشرة مع البوت وإنشاء ملفات"),
        BotCommand("search", "🔎 بحث عن فيديو أو فتح رابط موقع"),
        BotCommand("ocr", "🖼️ استخراج نص كامل من صورة أو PDF"),
        BotCommand("translated", "🌐 أولوية النسخ المترجمة في البحث"),
        BotCommand("privacy", "🛡️ وضع الخصوصية والوسيط"),
        BotCommand("help", "❓ دليل الاستخدام والأزرار"),
        BotCommand("start", "▶️ بدء وتشغيل البوت"),
    ]
    for scope, lang in [
        (BotCommandScopeDefault(), None),
        (BotCommandScopeAllPrivateChats(), None),
        (BotCommandScopeAllGroupChats(), None),
        (BotCommandScopeDefault(), "ar"),
        (BotCommandScopeAllPrivateChats(), "ar"),
    ]:
        try:
            if lang:
                await application.bot.set_my_commands(commands, scope=scope, language_code=lang)
            else:
                await application.bot.set_my_commands(commands, scope=scope)
        except Exception:
            pass
    try:
        await application.bot.set_chat_menu_button(menu_button=MenuButtonCommands())
    except Exception:
        pass
    try:
        await application.bot.set_my_short_description(
            "بحث وتحميل فيديو، محادثة مباشرة ذكية تنشئ ملفات، استخراج نص صور/PDF، مع وضع الخصوصية."
        )
        await application.bot.set_my_description(
            "مرحباً بك في أنور ميديا — المتصفح ومحمل الفيديو الشامل.\n"
            "• محادثة مباشرة ذكية تجيب عن أي سؤال وتنشئ ملفات\n"
            "• البحث في جميع المواقع مع أولوية النسخ المترجمة\n"
            "• فتح أي رابط موقع واستخراج فيديوهاته\n"
            "• استخراج النص الكامل من الصور وملفات PDF\n\n"
            "اضغط Start أو زر القائمة (Menu) بالأسفل لعرض الأوامر."
        )
    except Exception:
        pass


def main():
    if not BOT_TOKEN:
        raise RuntimeError("يرجى تعيين BOT_TOKEN أو TELEGRAM_BOT_TOKEN في ملف .env أو متغيرات البيئة.")
    threading.Thread(target=run_web, daemon=True).start()
    application = Application.builder().token(BOT_TOKEN).post_init(_register_commands).build()
    application.add_handler(CommandHandler(["start", "menu", "help"], start))
    application.add_handler(CommandHandler("extract", extract_cmd))
    application.add_handler(CommandHandler("chat", chat_cmd))
    application.add_handler(CommandHandler("search", search_cmd))
    application.add_handler(CommandHandler("ocr", ocr_cmd))
    application.add_handler(CommandHandler("translated", toggle_translated_cmd))
    application.add_handler(CommandHandler("privacy", privacy_cmd))
    application.add_handler(MessageHandler(filters.PHOTO, handle_photo))
    application.add_handler(MessageHandler(filters.Document.ALL, handle_document))
    application.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_message))
    application.add_handler(CallbackQueryHandler(button_callback))
    print("البوت الشامل يعمل الآن...")
    application.run_polling(allowed_updates=["message", "callback_query"])


if __name__ == "__main__":
    main()
`;
