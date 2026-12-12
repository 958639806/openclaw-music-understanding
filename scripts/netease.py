"""Read authorized NetEase audio through an operator-configured bridge or cache."""

import hashlib
import json
import os
import re
import time
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SONG_HOSTS = {"music.163.com", "y.music.163.com"}
SHORT_HOSTS = {"163cn.tv"}
MAX_BYTES = 150 * 1024 * 1024
MAX_GRANT_BYTES = 32 * 1024
FORMATS = {"mp3", "flac"}


class NetEaseError(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def is_netease_url(value):
    try:
        return urlsplit(value).hostname in SONG_HOSTS | SHORT_HOSTS
    except ValueError:
        return False


def _route_id(route):
    match = re.fullmatch(r"/(?:m/)?song(?:/([1-9][0-9]{0,15}))?/?", route.path)
    if not match:
        return None
    ids = parse_qs(route.query, keep_blank_values=True).get("id", [])
    song = match[1] or (ids[0] if ids else None)
    if song and re.fullmatch(r"[1-9][0-9]{0,15}", song) and (not ids or ids == [song]):
        return song
    return None


def _song_link_id(url):
    if not url.fragment.startswith("/"):
        return _route_id(url)
    if url.fragment.startswith("//"):
        return None
    song = _route_id(urlsplit(url.fragment))
    if url.path in {"", "/"}:
        outer_ids = parse_qs(url.query, keep_blank_values=True).get("id", [])
        return song if not outer_ids or outer_ids == [song] else None
    return song if _route_id(url) == song else None


def song_id(value, opener):
    if re.fullmatch(r"[1-9][0-9]{0,15}", value):
        return value
    for _ in range(5):
        try:
            url = urlsplit(value)
        except ValueError:
            break
        if (url.netloc.lower() not in SONG_HOSTS | SHORT_HOSTS or url.scheme not in {"http", "https"}
                or any(ord(char) <= 32 or char == "\\" for char in value)):
            break
        if url.hostname in SONG_HOSTS:
            song = _song_link_id(url)
            if song:
                return song
            break
        try:
            with opener.open(Request(url._replace(scheme="https").geturl()), timeout=8):
                break
        except HTTPError as exc:
            with exc:
                location = exc.headers.get("Location")
                if not location or exc.code not in {301, 302, 303, 307, 308}:
                    break
            try:
                value = urljoin(value, location)
            except ValueError:
                break
        except (HTTPException, OSError, ValueError):
            break
    raise NetEaseError("短链未解析出网易云单曲。请提供单曲链接或数字 ID。")


def _verified_cache(cache, song):
    manifest = cache / "source.json"
    try:
        if cache.is_symlink() or manifest.is_symlink() or not manifest.is_file():
            return None
        with manifest.open("rb") as stream:
            contents = stream.read(8193)
        if len(contents) > 8192:
            return None
        item = json.loads(contents)
        if (not isinstance(item, dict) or str(item.get("song_id")) != song or
                item.get("quality") != "standard" or item.get("provider") != "netease" or
                item.get("trial") is not False or item.get("format") not in FORMATS):
            return None
        audio = cache / ("source." + item["format"])
        size = audio.stat().st_size
        if audio.is_symlink() or not audio.is_file() or size != item.get("bytes") or not 0 < size <= MAX_BYTES:
            return None
        with audio.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() == item.get("sha256"):
                return audio
    except (OSError, UnicodeError, ValueError, TypeError):
        pass
    return None


def _bridge_base():
    base = os.environ.get("MUSIC_UNDERSTANDING_NCM_BASE_URL", "")
    if not base:
        raise NetEaseError("未配置网易云音频桥接服务。可上传音频继续分析。")
    try:
        url = urlsplit(base)
        valid_port = url.port is None or url.port > 0
    except ValueError:
        raise NetEaseError("网易云桥接服务地址无效。") from None
    if (url.scheme != "https" or not url.hostname or url.username is not None or not valid_port
            or any(ord(char) <= 32 or char in "\\?#" for char in base)):
        raise NetEaseError("网易云桥接服务地址需为不含凭据、查询参数或片段的 HTTPS 地址。")
    return url.geturl().rstrip("/")


def _token():
    token = os.environ.get("MUSIC_UNDERSTANDING_NCM_TOKEN")
    filename = os.environ.get("MUSIC_UNDERSTANDING_NCM_TOKEN_FILE")
    if token is None and filename:
        try:
            with Path(filename).expanduser().open(encoding="utf-8") as handle:
                token = handle.read(4097)
        except (OSError, UnicodeError):
            token = ""
    token = (token or "").strip()
    if not re.fullmatch(r"[!-~]{1,4096}", token):
        raise NetEaseError("无法读取网易云桥接服务的授权。可上传音频继续分析。")
    return token


def _read_grant(opener, base, song, token):
    query = urlencode({"id": song, "quality": "standard", "use": "download", "relay": "1"})
    req = Request(f"{base}/v1/source?{query}", data=b"", headers={"Authorization": "Bearer " + token})
    try:
        with opener.open(req, timeout=45) as response:
            payload = response.read(MAX_GRANT_BYTES + 1)
        if len(payload) > MAX_GRANT_BYTES:
            raise ValueError("Grant exceeded response limit")
        grant = json.loads(payload)
    except HTTPError as exc:
        with exc:
            code = exc.code
        if code in {401, 403, 404, 409, 415}:
            raise NetEaseError(f"网易云桥接服务未授予该曲完整下载权限（HTTP {code}）。可上传音频继续分析。") from None
        raise NetEaseError(f"网易云桥接服务暂不可用（HTTP {code}）。") from None
    except (HTTPException, OSError, ValueError):
        raise NetEaseError("网易云桥接服务连接失败或返回异常。") from None
    if (not isinstance(grant, dict) or grant.get("provider") != "netease" or
            grant.get("trial") is not False or not isinstance(grant.get("format"), str) or
            grant["format"] not in FORMATS or
            type(grant.get("bytes")) is not int or not 0 < grant["bytes"] <= MAX_BYTES):
        raise NetEaseError("桥接服务未提供符合分析范围的完整网易云音频。")
    for key in ("id", "song_id", "songId"):
        if key in grant and str(grant[key]) != song:
            raise NetEaseError("桥接服务返回的歌曲 ID 与请求不一致。")
    return grant


def _download(opener, base, grant, directory):
    relay = grant.get("relayUrl")
    cdn = grant.get("url")
    try:
        url = urlsplit(cdn) if isinstance(cdn, str) else None
    except ValueError:
        url = None
    if (not url or url.scheme != "https" or not re.fullmatch(r"m[0-9]+\.music\.126\.net", url.netloc)
            or any(ord(char) <= 32 or char in "\\#" for char in cdn)):
        raise NetEaseError("桥接服务未返回受支持的网易云音频地址。")
    pattern = re.escape(base) + r"/v1/relay/[a-f0-9]{32}/audio\." + grant["format"]
    if relay is not None and (not isinstance(relay, str) or not re.fullmatch(pattern, relay)):
        raise NetEaseError("桥接服务返回的中转地址无效。")
    dest = directory / ("netease." + grant["format"])
    headers = {"Accept-Encoding": "identity"}
    if not relay:
        headers["Referer"] = "https://music.163.com/"
    deadline = time.monotonic() + 120
    try:
        with opener.open(Request(relay or cdn, headers=headers), timeout=15) as response, dest.open("wb") as output:
            if response.status != 200:
                raise NetEaseError("未收到完整的网易云音频响应。")
            while chunk := response.read1(128 * 1024):
                if time.monotonic() >= deadline or output.tell() + len(chunk) > grant["bytes"]:
                    raise NetEaseError("网易云音频传输超时或大小超出授权。")
                output.write(chunk)
            if output.tell() != grant["bytes"]:
                raise NetEaseError("网易云音频下载不完整。")
    except (HTTPException, OSError, ValueError):
        raise NetEaseError("网易云音频传输失败。可稍后重试或上传音频。") from None
    return dest, "bridge_relay" if relay else "netease_cdn"


def acquire_netease(source: str, directory: Path) -> tuple[Path, dict]:
    opener = build_opener(ProxyHandler({}), NoRedirect())
    song = song_id(source, opener)
    cache_dir = os.environ.get("MUSIC_UNDERSTANDING_NCM_CACHE_DIR")
    cache = Path(cache_dir).expanduser() / song if cache_dir else None
    audio = _verified_cache(cache, song) if cache else None
    if audio:
        acquisition = "local_cache"
    else:
        base = _bridge_base()
        grant = _read_grant(opener, base, song, _token())
        audio, acquisition = _download(opener, base, grant, directory)
    metadata = {"type": "netease", "acquisition": acquisition, "song_id": song, "preview": False,
                "canonical_url": f"https://music.163.com/song?id={song}"}
    if acquisition == "local_cache":
        try:
            title = cache / "title.txt"
            if title.is_file() and not title.is_symlink():
                with title.open(encoding="utf-8") as stream:
                    metadata["title"] = stream.read(300).strip()
        except (OSError, UnicodeError):
            pass
    return audio, metadata
