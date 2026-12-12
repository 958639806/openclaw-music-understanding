"""Exercise the NetEase adapter using an offline bridge and synthetic audio."""

import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import netease
from music_jobs import sanitize_report


BASE = "https://music-bridge.example.com/ncm"
SONG = "9999999999999999"
CANONICAL = f"https://music.163.com/song?id={SONG}"
SHARE = "https://163cn.tv/example"
CARD = f"https://y.music.163.com/m/song/{SONG}/?app_version=0.0.0"
CDN = "https://m1.music.126.net/fixture.flac"
RELAY = f"{BASE}/v1/relay/{'a' * 32}/audio.flac"
AUDIO = b"fixture recording bytes"
FIXTURE_TOKEN = "fixture-authority"


class Response(BytesIO):
    status = 200


class Bridge:
    def __init__(self, *, grant=None, denial=None, content=AUDIO, redirect=CANONICAL):
        self.grant = {"provider": "netease", "format": "flac", "trial": False,
                      "bytes": len(AUDIO), "url": CDN, "relayUrl": RELAY, **(grant or {})}
        self.denial = denial
        self.content = content
        self.redirect = redirect
        self.requests = []

    def open(self, request, timeout):
        self.requests.append(request)
        url = request.full_url
        if url == SHARE:
            raise HTTPError(url, 302, "fixture redirect", {"Location": self.redirect}, BytesIO())
        if url.startswith(f"{BASE}/v1/source?"):
            if self.denial:
                raise HTTPError(url, self.denial, "fixture denial", {}, BytesIO())
            return Response(json.dumps(self.grant).encode())
        if url in {RELAY, CDN}:
            return Response(self.content)
        raise AssertionError("An unverified destination was requested")


class NetEaseAcquisition(unittest.TestCase):
    def acquire(self, bridge, output, url=CANONICAL):
        with patch.object(netease, "build_opener", return_value=bridge), patch.dict(netease.os.environ, {
            "MUSIC_UNDERSTANDING_NCM_CACHE_DIR": str(output / "cache"),
            "MUSIC_UNDERSTANDING_NCM_BASE_URL": BASE,
            "MUSIC_UNDERSTANDING_NCM_TOKEN": FIXTURE_TOKEN,
        }):
            return netease.acquire_netease(url, output)

    def test_short_share_uses_authorized_relay_without_forwarding_bearer(self):
        bridge = Bridge()
        with TemporaryDirectory() as temp:
            audio, source = self.acquire(bridge, Path(temp), SHARE)
            self.assertEqual(audio.read_bytes(), AUDIO)
        redirect, grant, download = bridge.requests
        self.assertIsNone(redirect.get_header("Authorization"))
        self.assertEqual(grant.get_method(), "POST")
        self.assertEqual(parse_qs(urlsplit(grant.full_url).query),
                         {"id": [SONG], "quality": ["standard"], "use": ["download"], "relay": ["1"]})
        self.assertEqual(grant.get_header("Authorization"), f"Bearer {FIXTURE_TOKEN}")
        self.assertEqual(download.full_url, RELAY)
        self.assertIsNone(download.get_header("Authorization"))
        self.assertEqual(source["song_id"], SONG)
        self.assertEqual(source["acquisition"], "bridge_relay")

    def test_app_share_requests_the_path_song_id_through_the_same_grant(self):
        for url in (CARD, SHARE):
            with self.subTest(url=url), TemporaryDirectory() as temp:
                bridge = Bridge(redirect=CARD)
                audio, source = self.acquire(bridge, Path(temp), url)
                self.assertEqual(audio.read_bytes(), AUDIO)
                self.assertEqual(source["song_id"], SONG)
                self.assertEqual(source["canonical_url"], CANONICAL)
                grant, download = bridge.requests[-2:]
                self.assertEqual(parse_qs(urlsplit(grant.full_url).query)["id"], [SONG])
                self.assertEqual(download.full_url, RELAY)
                self.assertEqual(len(bridge.requests), 2 if url == CARD else 3)

    def test_numeric_song_routes_preserve_existing_forms_and_local_resolution(self):
        bridge = Bridge()
        for url in (SONG, CANONICAL, f"https://y.music.163.com/m/song?id={SONG}",
                    f"https://music.163.com/#/song?id={SONG}", f"https://music.163.com/song/{SONG}",
                    f"https://music.163.com/?id={SONG}#/song?id={SONG}",
                    f"https://music.163.com/song/{SONG}#/song?id={SONG}",
                    f"https://y.music.163.com/#/m/song/{SONG}/?id={SONG}"):
            with self.subTest(url=url):
                self.assertEqual(netease.song_id(url, bridge), SONG)
        self.assertEqual(bridge.requests, [])

    def test_ambiguous_or_untrusted_song_routes_are_rejected_before_fetch(self):
        bridge = Bridge()
        for url in (f"https://y.music.163.com/m/song/{SONG}/?id=1",
                    f"https://y.music.163.com/m/song/{SONG}/?id={SONG}&id=",
                    f"https://y.music.163.com/?id=1#/m/song/{SONG}/",
                    f"https://y.music.163.com/?id=1#/m/song?id={SONG}",
                    f"https://music.163.com/song/1#/song/{SONG}",
                    f"https://music.163.com/song?id={SONG}&id=",
                    f"https://music.163.com/song?id={SONG}&id={SONG}",
                    f"https://music.163.com/#//other.example/song/{SONG}",
                    f"https://y.music.163.com/m/song/{SONG}/track/",
                    f"https://y.music.163.com/m/song/0{SONG}/",
                    f"https://y.music.163.com:444/m/song/{SONG}/",
                    f"https://user@y.music.163.com/m/song/{SONG}/",
                    f"https://y.music.163.com.example/m/song/{SONG}/"):
            with self.subTest(url=url):
                with self.assertRaises(netease.NetEaseError):
                    netease.song_id(url, bridge)
        self.assertEqual(bridge.requests, [])

    def test_rejected_grant_and_preview_do_not_download(self):
        for bridge in (Bridge(denial=403), Bridge(grant={"trial": True}),
                       Bridge(grant={"bytes": netease.MAX_BYTES + 1}),
                       Bridge(grant={"relayUrl": "https://other.example/audio.flac"}),
                       Bridge(grant={"url": "https://other.example/audio.flac"})):
            with self.subTest(denial=bridge.denial), TemporaryDirectory() as temp:
                with self.assertRaises(netease.NetEaseError):
                    self.acquire(bridge, Path(temp))
                self.assertEqual(len(bridge.requests), 1)

    def test_grant_for_different_recording_is_rejected_before_transfer(self):
        for field in ("id", "song_id", "songId"):
            with self.subTest(field=field), TemporaryDirectory() as temp:
                bridge = Bridge(grant={field: 123})
                with self.assertRaisesRegex(netease.NetEaseError, "歌曲 ID"):
                    self.acquire(bridge, Path(temp))
                self.assertEqual(len(bridge.requests), 1)

    def test_partial_recording_never_returns_analysis_input(self):
        bridge = Bridge(content=AUDIO[:-1])
        with TemporaryDirectory() as temp:
            with self.assertRaisesRegex(netease.NetEaseError, "不完整"):
                self.acquire(bridge, Path(temp))
        self.assertEqual(len(bridge.requests), 2)

    def test_direct_cdn_download_accepts_matching_grant_without_forwarding_credentials(self):
        bridge = Bridge(grant={"relayUrl": None, "id": int(SONG), "songId": SONG})
        with TemporaryDirectory() as temp:
            audio, source = self.acquire(bridge, Path(temp))
            self.assertEqual(audio.read_bytes(), AUDIO)
        grant, download = bridge.requests
        self.assertEqual(grant.get_header("Authorization"), f"Bearer {FIXTURE_TOKEN}")
        self.assertEqual(download.full_url, CDN)
        self.assertIsNone(download.get_header("Authorization"))
        self.assertEqual(source["acquisition"], "netease_cdn")

    def test_cache_requires_matching_digest_before_using_local_audio(self):
        bridge = Bridge()
        with TemporaryDirectory() as temp:
            output = Path(temp)
            cache = output / "cache" / SONG
            cache.mkdir(parents=True)
            audio = cache / "source.flac"
            audio.write_bytes(AUDIO)
            manifest = {"provider": "netease", "quality": "standard", "format": "flac",
                        "song_id": SONG, "bytes": len(AUDIO), "trial": False,
                        "sha256": hashlib.sha256(AUDIO).hexdigest()}
            (cache / "source.json").write_text(json.dumps(manifest), encoding="utf-8")
            path, source = self.acquire(bridge, output)
            self.assertEqual(path, audio)
            self.assertEqual(source["acquisition"], "local_cache")
            self.assertEqual(bridge.requests, [])
            audio.write_bytes(b"x" * len(AUDIO))
            path, source = self.acquire(bridge, output)
            self.assertEqual(path.read_bytes(), AUDIO)
            self.assertEqual(source["acquisition"], "bridge_relay")
            self.assertEqual(len(bridge.requests), 2)

    def test_foreign_short_link_redirect_is_not_fetched(self):
        bridge = Bridge(redirect="https://other.example/song?id=1")
        with TemporaryDirectory() as temp:
            with self.assertRaises(netease.NetEaseError):
                self.acquire(bridge, Path(temp), SHARE)
        self.assertEqual(len(bridge.requests), 1)

    def test_job_reports_retain_only_recognized_netease_acquisition_labels(self):
        def stored_source(source):
            report = {"ok": True, "source": source, "scope": {}, "evidence": {}}
            return sanitize_report(report, {"url": CANONICAL})["source"]

        for label in ("local_cache", "bridge_relay", "netease_cdn"):
            with self.subTest(label=label):
                source = {"type": "netease", "song_id": SONG, "preview": False, "acquisition": label}
                self.assertEqual(stored_source(dict(source, url=RELAY)), source)
        for source in ({"type": "netease", "acquisition": RELAY},
                       {"type": "netease", "acquisition": ["bridge_relay"]},
                       {"type": "file", "acquisition": "bridge_relay"},
                       {"type": "netease"}):
            self.assertNotIn("acquisition", stored_source(source))


if __name__ == "__main__":
    unittest.main()
