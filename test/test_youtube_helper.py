import hashlib
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
import urllib.error
from unittest.mock import MagicMock, patch
from xml.etree import ElementTree as ET
from native.reelcatch_youtube import FIREFOX_ID, HOST, chromium_id, install, install_downloader, playlist_answers, public_url, resolve, site_sources, sources


class BundledSetup(unittest.TestCase):
    def test_uses_the_selected_chromium_folder_or_its_manifest_key(self):
        with TemporaryDirectory() as temporary:
            folder = Path(temporary) / "ReelCatch & café"
            folder.mkdir()
            manifest = folder / "manifest.json"
            manifest.write_text('{"short_name":"ReelCatch"}', encoding="utf-8")
            absolute = str(folder.resolve())
            encoded = absolute.encode("utf-16-le") if os.name == "nt" else os.fsencode(absolute)
            def expected(raw):
                return "".join(chr(ord("a") + int(c, 16)) for c in hashlib.sha256(raw).hexdigest()[:32])
            self.assertEqual(chromium_id(folder), expected(encoded))
            manifest.write_text('{"short_name":"ReelCatch","key":"AQID"}', encoding="utf-8")
            self.assertEqual(chromium_id(folder), expected(bytes([1, 2, 3])))
            manifest.write_text('{"short_name":"Other"}', encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "ReelCatch Chromium folder"):
                chromium_id(folder)

    def test_failed_verification_preserves_installed_dependency_and_retry_uses_verified_bytes(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            name, body = "yt-dlp", b"official download"
            target = root / name
            target.write_bytes(b"previous version")
            asset = {"name": name, "browser_download_url": "https://example.invalid/asset",
                     "digest": "sha256:" + hashlib.sha256(body).hexdigest()}
            release = json.dumps({"assets": [asset]}).encode()
            with patch("urllib.request.urlopen", side_effect=[io.BytesIO(release), io.BytesIO(b"incomplete")]):
                with self.assertRaisesRegex(ValueError, "checksum"):
                    install_downloader(root, name)
            self.assertEqual(target.read_bytes(), b"previous version")
            self.assertEqual(list(root.iterdir()), [target])
            with patch("urllib.request.urlopen", side_effect=[io.BytesIO(release), io.BytesIO(body), io.BytesIO(release)]) as get:
                install_downloader(root, name)
                install_downloader(root, name)
                self.assertEqual(get.call_count, 3)
            self.assertEqual(target.read_bytes(), body)

    @unittest.skipUnless(os.name == "nt", "uses the Windows registrar")
    def test_setup_keeps_existing_chromium_permission_and_registers_both_browser_families(self):
        import winreg
        with TemporaryDirectory() as temporary:
            app = Path(temporary)
            host = app / "packaged.exe"
            host.write_bytes(b"packaged native host")
            installed = app / "ReelCatch/YouTube"
            installed.mkdir(parents=True)
            manifest = installed / "chromium.json"
            old, new = "a" * 32, "b" * 32
            manifest.write_text(json.dumps({"allowed_origins": [f"chrome-extension://{old}/"]}), encoding="utf-8")
            def key(_hive, name):
                entry = MagicMock()
                entry.__enter__.return_value = name
                return entry
            with patch.dict(os.environ, {"LOCALAPPDATA": str(app)}), patch.object(sys, "frozen", True, create=True), \
                    patch.object(sys, "executable", str(host)), patch("native.reelcatch_youtube.install_downloader"), \
                    patch.object(winreg, "CreateKey", side_effect=key), patch.object(winreg, "SetValueEx") as write:
                install([new])
                install([new])
            chromium = json.loads(manifest.read_text(encoding="utf-8"))
            self.assertEqual(chromium["allowed_origins"], [f"chrome-extension://{i}/" for i in (old, new)])
            self.assertEqual(Path(chromium["path"]).read_bytes(), host.read_bytes())
            firefox_path = installed / "firefox.json"
            firefox = json.loads(firefox_path.read_text(encoding="utf-8"))
            self.assertEqual(firefox["allowed_extensions"], [FIREFOX_ID])
            self.assertEqual(firefox["path"], chromium["path"])
            entries = {call.args[0]: call.args[-1] for call in write.call_args_list}
            for vendor in [r"Google\Chrome", r"BraveSoftware\Brave-Browser", "Chromium", r"Microsoft\Edge", "Mozilla"]:
                self.assertEqual(entries[rf"Software\{vendor}\NativeMessagingHosts\{HOST}"],
                                 str(firefox_path if vendor == "Mozilla" else manifest))


class PublicSiteFormats(unittest.TestCase):
    page = "https://ok.ru/video/123456"
    hls = "https://media.okcdn.ru/film/master.m3u8"
    video = {"format_id": "1080", "protocol": "https", "ext": "mp4", "width": 1920, "height": 1080,
             "vcodec": "avc1", "acodec": "none", "url": "https://media.okcdn.ru/film/vid.mp4"}
    audio = {"format_id": "de", "protocol": "https", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2",
             "language": "de", "url": "https://media.okcdn.ru/film/audio.m4a"}

    def test_preserves_paired_sources_other_masters_direct_files_and_captions(self):
        formats = [self.video, self.audio,
                   {"format_id": "hls-720", "protocol": "m3u8_native", "url": self.hls.replace("master", "720"), "manifest_url": self.hls},
                   {"format_id": "hls-360", "protocol": "m3u8_native", "url": self.hls.replace("master", "360"), "manifest_url": self.hls},
                   {**self.video, "format_id": "mux", "acodec": "aac", "url": self.video["url"] + "?muxed=1"},
                   {**self.video, "has_drm": True, "url": self.video["url"] + "?protected=1"}]
        info = {"id": "123456", "extractor_key": "Odnoklassniki", "duration": 31, "formats": formats,
                "subtitles": {"de": [{"ext": "vtt", "url": "https://media.okcdn.ru/film/de.vtt"}]}}
        resolved = site_sources(info, self.page)
        self.assertEqual(resolved["pageUrl"], self.page)
        self.assertEqual([s["url"] for s in resolved["alternatives"]], [self.hls, self.video["url"] + "?muxed=1"])
        self.assertEqual(set(resolved["trackUrls"]), {self.video["url"], self.audio["url"]})
        self.assertEqual(resolved["captions"][0]["language"], "de")
        self.assertEqual(len(ET.fromstring(resolved["dash"]).findall(".//{*}Representation")), 2)
        with self.assertRaises(ValueError):
            site_sources({**info, "has_drm": True}, self.page)
        with self.assertRaises(ValueError):
            site_sources({**info, "_type": "playlist"}, self.page)

    def test_refused_master_playlist_yields_each_rendition_playlist(self):
        variants = [{"format_id": "hls-" + str(height), "protocol": "m3u8_native", "vcodec": "avc1", "acodec": "mp4a.40.2",
                     "width": height * 16 // 9, "height": height, "manifest_url": self.hls,
                     "url": self.hls.replace("master", str(height))} for height in (720, 360)]
        info = {"id": "123456", "extractor_key": "Example", "duration": 31, "formats": variants}
        asked = []
        refused = site_sources(info, self.page, lambda url: asked.append(url) or False)
        self.assertEqual(asked, [self.hls])
        self.assertEqual([(s["url"], s["height"]) for s in refused["alternatives"]], [(v["url"], v["height"]) for v in variants])
        accepted = site_sources(info, self.page, lambda url: True)
        self.assertEqual([s["url"] for s in accepted["alternatives"]], [self.hls])
        self.assertNotIn("height", accepted["alternatives"][0])
        opener = MagicMock()
        with patch("urllib.request.build_opener", return_value=opener):
            opener.open.side_effect = urllib.error.HTTPError(self.hls, 403, "Forbidden", {}, None)
            self.assertFalse(playlist_answers(self.hls))
            opener.open.side_effect = urllib.error.HTTPError(self.hls, 302, "Found", {}, None)
            self.assertTrue(playlist_answers(self.hls))
            opener.open.side_effect = TimeoutError()
            self.assertTrue(playlist_answers(self.hls))

    def test_site_request_uses_named_extractors_and_rejects_non_public_destinations(self):
        for value in ["https://localhost/watch", "https://127.0.0.1/movie", "https://name:pw@ok.ru/video/1",
                      "https://ok.ru:444/m", "https://device.internal/file", "file:///video.mp4"]:
            self.assertFalse(public_url(value))
            with self.assertRaises(ValueError):
                resolve({"pageUrl": value})
        info = {"id": "123456", "extractor_key": "OK", "formats": [{**self.video, "acodec": "aac"}]}
        with patch("shutil.which", return_value="yt-dlp"), patch("subprocess.run") as process:
            process.return_value.returncode = 0
            process.return_value.stdout = json.dumps(info).encode()
            self.assertEqual(resolve({"pageUrl": self.page})["alternatives"][0]["height"], 1080)
            args = process.call_args.args[0]
            self.assertEqual(args[-2:], ["--", self.page])
            self.assertEqual(args[args.index("--use-extractors") + 1], "default,-generic")
            self.assertIn("--flat-playlist", args)


class YoutubeFormats(unittest.TestCase):
    video = "8peJK-8BSQA"
    host = "https://r1.googlevideo.com/videoplayback?"
    master = "https://manifest.googlevideo.com/api/manifest/hls_variant/id/8peJK-8BSQA"

    def test_manifest_covers_all_downloadable_heights(self):
        formats = [{"format_id": str(h), "height": h, "url": self.host + str(h),
                    "protocol": "m3u8_native", "manifest_url": self.master} for h in (144, 360, 1080, 2160)]
        self.assertEqual(sources({"id": self.video, "formats": formats}, self.video)["master"], self.master)
        with self.assertRaises(ValueError):
            sources({"id": self.video, "formats": [{**f, "has_drm": True} for f in formats]}, self.video)

    def test_direct_tracks_keep_source_dimensions_and_original_audio(self):
        fmt = {"url": self.host + "id=x&itag=401", "protocol": "https", "ext": "mp4", "format_id": "401",
               "height": 2160, "width": 3840, "vcodec": "av01", "acodec": "none", "filesize": 8388617}
        audio = {**fmt, "format_id": "140", "url": self.host + "itag=140", "height": None, "vcodec": "none",
                 "ext": "m4a", "acodec": "mp4a.40.2", "language": "en-US"}
        hls = {"format_id": "h720", "height": 720, "width": 1280, "url": self.host + "720",
               "protocol": "m3u8_native", "manifest_url": self.master}
        data = sources({"id": self.video, "duration": 20, "language": "en-US", "formats": [fmt, audio, hls]}, self.video)
        self.assertEqual(data["extra"], [{"url": self.master, "width": 1280, "height": 720}])
        tracks = ET.fromstring(data["dash"])
        self.assertEqual(tracks.find(".//{*}Representation[@height='2160']/{*}BaseURL").text, fmt["url"])
        ranges = tracks.findall(".//{*}Representation[@height='2160']/{*}SegmentList/{*}SegmentURL")
        self.assertEqual([s.get("mediaRange") for s in ranges], ["0-8388607","8388608-8388616"])
        self.assertIsNotNone(tracks.find(".//{*}AdaptationSet[@lang='en-US']/{*}Role[@value='main']"))
