import unittest
from native.reelcatch_youtube import sources
from xml.etree import ElementTree as ET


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
