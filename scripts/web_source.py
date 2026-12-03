"""Fetch one publicly available audio track using yt-dlp's native downloaders."""

import ipaddress
import json
import math
import os
import socket
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

MAX_BYTES = 120 * 1024 * 1024
MAX_DURATION = 900


class PublicSourceError(ValueError):
    pass


def check_url(url: str) -> None:
    try:
        parsed = urlsplit(url)
        valid = (parsed.hostname and parsed.scheme in {"http", "https"} and parsed.username is None
                 and parsed.port in {None, 80, 443}
                 and not any(ord(char) <= 32 or char == "\\" for char in url))
    except ValueError:
        valid = False
    if not valid:
        raise PublicSourceError("请提供单条公开 HTTP(S) 音乐链接。")


def _public_lookup(resolve):
    # The worker only uses yt-dlp's Python/urllib transport. Validate the
    # addresses returned to the socket, including after HTTP redirects.
    def lookup(host, *args, **kwargs):
        results = resolve(host, *args, **kwargs)
        for _, _, _, _, address in results:
            ip = ipaddress.ip_address(address[0])
            if isinstance(ip, ipaddress.IPv6Address):
                if ip.sixtofour or ip.teredo or ip.scope_id is not None:
                    raise OSError("Unsupported IPv6 destination")
                ip = ip.ipv4_mapped or ip
            if not ip.is_global or ip.is_multicast or ip.is_reserved:
                raise OSError("Non-public destination")
        return results
    return lookup


class _QuietLogger:
    def debug(self, message):
        pass

    warning = error = debug


def _extract(url, directory):
    from yt_dlp import YoutubeDL
    from yt_dlp.downloader.external import FFmpegFD
    from yt_dlp.networking._urllib import RedirectHandler, UrllibRH
    from yt_dlp.networking.exceptions import RequestError
    from yt_dlp.utils import DownloadError

    class PublicRedirectHandler(RedirectHandler):
        handler_order = RedirectHandler.handler_order - 1

        def redirect_request(self, req, fp, code, msg, headers, newurl):
            try:
                check_url(newurl)
            except PublicSourceError as exc:
                raise RequestError("Redirect must use public HTTP(S)") from exc
            redirect = super().redirect_request(req, fp, code, msg, headers, newurl)
            redirect.remove_header("Authorization")
            redirect.remove_header("Proxy-Authorization")
            return redirect

    class PublicUrllibRH(UrllibRH):
        _SUPPORTED_URL_SCHEMES = ("http", "https")

        def _get_proxies(self, request):
            return {}

        def _create_instance(self, proxies, cookiejar, legacy_ssl_support=None):
            opener = super()._create_instance({}, cookiejar, legacy_ssl_support)
            opener.add_handler(PublicRedirectHandler())
            return opener

    class PublicDownloader(YoutubeDL):
        def build_request_director(self, handlers, preferences=None):
            return super().build_request_director([PublicUrllibRH])

        def urlopen(self, request):
            url = request if isinstance(request, str) else getattr(request, "url", None)
            check_url(request.full_url if url is None else url)
            return super().urlopen(request)

    def block_external_download(*args, **kwargs):
        raise DownloadError("Media requires an unsupported external downloader")

    def screen(info, *, incomplete):
        if info.get("live_status") in {"is_live", "is_upcoming", "post_live"} or info.get("is_live"):
            return "当前链接是直播。"
        duration = info.get("duration")
        if isinstance(duration, (int, float)) and duration > MAX_DURATION:
            return "公开链接音频超过 15 分钟。"
        if info.get("availability") in {"private", "premium_only", "subscriber_only", "needs_auth"}:
            return "平台要求登录或授权。"
        return None

    def progress(state):
        if state.get("downloaded_bytes", 0) and state["downloaded_bytes"] > MAX_BYTES:
            raise DownloadError("Downloaded file exceeds size limit")

    # Do not rely on cookie/config files, external format downloaders, a system
    # proxy, or third-party extractors in this unattended worker.
    options = {
        "logger": _QuietLogger(),
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "extract_flat": "in_playlist",
        "playlistend": 1,
        "cachedir": False,
        "proxy": "",
        "socket_timeout": 12,
        "retries": 1,
        "fragment_retries": 1,
        "skip_unavailable_fragments": False,
        "external_downloader": "native",
        "hls_prefer_native": True,
        "max_filesize": MAX_BYTES,
        "match_filter": screen,
        "progress_hooks": [progress],
        "outtmpl": str(directory / "public.%(ext)s"),
        "format": "ba[protocol~='^(https?|m3u8_native|http_dash_segments)$']/b[protocol~='^(https?|m3u8_native|http_dash_segments)$']",
        "fixup": "never",
        "js_runtimes": {"node": {}, "deno": {}},
        "allowed_extractors": ["default"],
    }
    check_url(url)
    original_lookup = socket.getaddrinfo
    original_ffmpeg_download = FFmpegFD.real_download
    socket.getaddrinfo = _public_lookup(original_lookup)
    # yt-dlp's native HLS downloader can otherwise delegate to FFmpeg
    # when a manifest uses an unsupported feature.
    FFmpegFD.real_download = block_external_download
    try:
        with PublicDownloader(options) as downloader:
            info = downloader.extract_info(url, download=False, process=True)
            if not isinstance(info, dict) or info.get("_type") not in {None, "video"}:
                raise PublicSourceError("请提供单首曲目或单个视频链接。")
            if reason := screen(info, incomplete=False):
                raise PublicSourceError(reason)
            downloader.process_info(info)
    finally:
        FFmpegFD.real_download = original_ffmpeg_download
        socket.getaddrinfo = original_lookup
    files = [p for p in directory.glob("public.*") if p.is_file() and p.suffix not in {".part", ".ytdl"}]
    if len(files) != 1 or not 0 < files[0].stat().st_size <= MAX_BYTES:
        raise RuntimeError("平台未提供可用音频，或音频超过 120 MiB。")
    duration = info.get("duration")
    return {"filename": files[0].name, "type": "public_url", "preview": None,
            "platform": info.get("extractor_key"), "title": _label(info.get("track") or info.get("title")),
            "artist": _label(info.get("artist") or info.get("creator")),
            "source_duration_seconds": duration if isinstance(duration, (int, float)) and math.isfinite(duration) else None}


def _label(value):
    return value.strip()[:300] if isinstance(value, str) else None


def acquire_public(url: str, directory: Path) -> tuple[Path, dict]:
    check_url(url)
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA",
                              "TEMP", "TMP", "TMPDIR", "COMSPEC", "PATHEXT", "SSL_CERT_FILE", "SSL_CERT_DIR"}}
    env.update(PYTHONUTF8="1", YTDLP_NO_PLUGINS="1")
    try:
        result = subprocess.run([sys.executable, str(Path(__file__).resolve()), url, str(directory)],
                                capture_output=True, text=True, encoding="utf-8", env=env, timeout=140)
    except subprocess.TimeoutExpired:
        raise RuntimeError("公开音频获取超时。可重试或上传文件。") from None
    try:
        info = json.loads(result.stdout)
    except ValueError:
        raise RuntimeError("平台没有提供可获取的公开音轨。可上传文件。") from None
    if result.returncode:
        raise RuntimeError(info["error"])
    return directory / info.pop("filename"), info


if __name__ == "__main__":
    try:
        result = _extract(sys.argv[1], Path(sys.argv[2]))
    except ImportError:
        print(json.dumps({"error": "缺少 yt-dlp，需在技能环境安装 requirements.txt。"}))
        sys.exit(1)
    except PublicSourceError as exc:
        print(json.dumps({"error": str(exc)}))
        sys.exit(1)
    except Exception:
        print(json.dumps({"error": "平台没有提供可获取的公开音轨。可上传文件。"}))
        sys.exit(1)
    print(json.dumps(result, allow_nan=False))
