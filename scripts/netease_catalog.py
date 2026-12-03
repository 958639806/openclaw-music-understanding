"""Find exact single recordings in NetEase's public catalogue."""

import json
import re
import time
import unicodedata
from http.client import HTTPException
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener

from netease import NoRedirect


SEARCH_URL = "https://music.163.com/api/search/get"
PAGE_SIZE = 100
MAX_PAGES = 5
MAX_MATCHES = 5
MAX_PAGE_BYTES = 512 * 1024
SEARCH_SECONDS = 8


class CatalogLookupError(RuntimeError):
    pass


def _normalized(value: str) -> str:
    return unicodedata.normalize("NFC", value.strip()).casefold()


def _search_page(opener, query: str, offset: int, limit: int, deadline: float) -> tuple[list, int]:
    params = urlencode({"s": query, "type": 1, "limit": limit, "offset": offset})
    request = Request(f"{SEARCH_URL}?{params}", headers={
        "Referer": "https://music.163.com/",
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/json",
        "Accept-Encoding": "identity",
    })
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    data = bytearray()
    with opener.open(request, timeout=min(3, remaining)) as response:
        while chunk := response.read1(min(64 * 1024, MAX_PAGE_BYTES + 1 - len(data))):
            data.extend(chunk)
            if len(data) > MAX_PAGE_BYTES or time.monotonic() >= deadline:
                raise ValueError("Catalogue response exceeded its bounds")
    body = json.loads(data)
    if not isinstance(body, dict) or body.get("code") != 200 or not isinstance(body.get("result"), dict):
        raise ValueError("Invalid catalogue response")
    result = body["result"]
    count = result.get("songCount")
    rows = result.get("songs", []) if count == 0 else result.get("songs")
    if type(count) is not int or count < 0 or not isinstance(rows, list) or len(rows) > limit:
        raise ValueError("Invalid catalogue page")
    return rows, count


def _match(row: dict, song_id: str, title: str, artist: str | None) -> dict | None:
    name = row.get("name")
    aliases = row.get("alias", [])
    if not isinstance(name, str) or not isinstance(aliases, list) or any(not isinstance(a, str) for a in aliases):
        raise ValueError("Invalid catalogue title")
    if all(_normalized(label) != title for label in (name, *aliases)):
        return None

    credits = row.get("artists", [])
    if not isinstance(credits, list) or any(
        not isinstance(credit, dict) or not isinstance(credit.get("name"), str) for credit in credits
    ):
        raise ValueError("Invalid catalogue artist")
    names = [credit["name"] for credit in credits]
    if artist is not None:
        artist_names = [_normalized(name) for name in names]
        requested_team = [name.strip() for name in artist.split("、")]
        if artist not in artist_names and sorted(requested_team) != sorted(artist_names):
            return None

    recording = {"id": song_id, "title": name, "artist": "、".join(names)}
    album = row.get("album")
    if isinstance(album, dict) and isinstance(album.get("name"), str) and album["name"].strip():
        recording["album"] = album["name"]
    return recording


def lookup_recordings(title: str, artist: str | None = None) -> list[dict]:
    """Return verified matches, or raise if a partial search cannot settle selection."""
    if not isinstance(title, str) or not 0 < len(title.strip()) <= 160:
        raise ValueError("请提供一首歌的完整歌名。")
    if artist is not None and (not isinstance(artist, str) or not 0 < len(artist.strip()) <= 160):
        raise ValueError("请提供完整的歌手名。")
    query = title.strip()
    if artist is not None:
        query = f"{query} {artist.strip()}"
    title = _normalized(title)
    artist = _normalized(artist) if artist is not None else None

    opener = build_opener(ProxyHandler({}), NoRedirect())
    deadline = time.monotonic() + SEARCH_SECONDS
    matches = []
    seen_ids = set()
    count = None
    try:
        # The catalogue can set hasMore to false on intermediate pages. Use
        # a stable total and distinct song IDs to confirm a complete search.
        for _ in range(MAX_PAGES):
            offset = len(seen_ids)
            limit = PAGE_SIZE if count is None else min(PAGE_SIZE, count - offset)
            rows, reported_count = _search_page(opener, query, offset, limit, deadline)
            if (count is not None and reported_count != count) or offset + len(rows) > reported_count:
                break
            count = reported_count
            for row in rows:
                song_id = str(row.get("id")) if isinstance(row, dict) else ""
                if not re.fullmatch(r"[1-9][0-9]{0,15}", song_id) or song_id in seen_ids:
                    raise ValueError("Invalid or repeated catalogue ID")
                seen_ids.add(song_id)
                if recording := _match(row, song_id, title, artist):
                    matches.append(recording)
                    if len(matches) == MAX_MATCHES:
                        return matches
            if len(seen_ids) == count:
                return matches
            if not rows:
                break
    except (HTTPException, OSError, ValueError):
        pass
    if len(matches) > 1:
        return matches
    raise CatalogLookupError("网易云曲库查询未能核完结果，请提供单曲链接、歌曲 ID 或录音。")
