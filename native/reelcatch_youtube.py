#!/usr/bin/env python3
"""Resolve public media renditions for the ReelCatch browser extension."""

import argparse
import base64
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET


HOST = "org.reelcatch.youtube"
FIREFOX_ID = "reelcatch@extension.local"


def media_url(value):
    if not isinstance(value, str) or len(value) > 8192:
        return False
    u = urlsplit(value)
    return u.scheme == "https" and (u.hostname or "").endswith(".googlevideo.com") and not u.username and not u.password and not u.port


def public_url(value):
    if not isinstance(value, str) or len(value) > 8192 or re.search(r"[\x00-\x20\\]", value):
        return False
    try:
        url = urlsplit(value)
        host = (url.hostname or "").lower()
        if url.scheme != "https" or url.port not in (None, 443) or url.username is not None or url.password is not None:
            return False
        if "." not in host or not re.fullmatch(r"[a-z0-9.-]+", host) or not re.fullmatch(r"[a-z]{2,63}|xn--[a-z0-9-]+", host.rsplit(".", 1)[1]):
            return False
        if host.endswith((".localhost", ".local", ".internal", ".test", ".invalid", ".onion", ".home.arpa")):
            return False
        try:
            ipaddress.ip_address(host)
        except ValueError:
            return True
        return False
    except ValueError:
        return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def playlist_answers(url):
    """Tell whether a playlist address accepts an ordinary anonymous request. Only a clear refusal counts as no."""
    request = urllib.request.Request(url, headers={"Accept": "*/*", "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=8) as reply:
            reply.read(1)
        return True
    except urllib.error.HTTPError as error:
        return error.code not in (401, 403, 404, 410)
    except (OSError, ValueError):
        return True


def direct_manifest(videos, audios, duration, language, byte_ranges=False):
    mpd = ET.Element("MPD", xmlns="urn:mpeg:dash:schema:mpd:2011", type="static",
                     mediaPresentationDuration="PT" + str(duration) + "S")
    period = ET.SubElement(mpd, "Period")
    for f in [*videos, *audios]:
        audio = f.get("vcodec") == "none"
        kind = "audio" if audio else "video"
        mime = kind + ("/webm" if f["ext"] == "webm" else "/mp4")
        code = str(f["format_id"])
        group = ET.SubElement(period, "AdaptationSet", id=kind + "-" + code, contentType=kind,
                              mimeType=mime, lang=f.get("language") or "und")
        if audio and language and f.get("language") == language:
            ET.SubElement(group, "Role", value="main")
        fields = {} if audio else {"width": str(f["width"]), "height": str(f["height"])}
        if not audio and f.get("fps"):
            fields["frameRate"] = str(f["fps"])
        rep = ET.SubElement(group, "Representation", id=code, codecs=f["acodec" if audio else "vcodec"],
                            bandwidth=str(max(1, round((f.get("tbr") or f.get("abr") or 1) * 1000))), **fields)
        ET.SubElement(rep, "BaseURL").text = f["url"]
        size = f.get("filesize")
        if byte_ranges and isinstance(size, int) and size > 0:
            # The YouTube CDN serves original file bytes at these ranges.
            mib = 1024 * 1024
            chunk = max(8, math.ceil(size / (128 * mib))) * mib
            segments = ET.SubElement(rep, "SegmentList")
            for start in range(0, size, chunk):
                ET.SubElement(segments, "SegmentURL", mediaRange=str(start) + "-" + str(min(start + chunk, size) - 1))
    return ET.tostring(mpd, encoding="unicode")


def sources(info, video_id):
    if info.get("id") != video_id or info.get("live_status") in ("is_live", "is_upcoming"):
        raise ValueError("A finished video is required.")
    formats = [f for f in info.get("formats", []) if not f.get("has_drm") and media_url(f.get("url"))]
    masters = {}
    for f in formats:
        master = f.get("manifest_url")
        if f.get("height") and f.get("protocol", "").startswith("m3u8") and media_url(master):
            masters.setdefault(master, set()).add(f["height"])
    best = max(masters, key=lambda url: (max(masters[url]), len(masters[url])), default=None)
    result = {"id": video_id, "title": info.get("title"), "duration": info.get("duration"), "language": info.get("language")}
    direct = [f for f in formats if f.get("protocol") == "https" and f.get("ext") in ("mp4", "m4a", "webm")
              and urlsplit(f["url"]).path == "/videoplayback"]
    videos = [f for f in direct if f.get("height") and f.get("acodec") == "none"]
    audios = [f for f in direct if f.get("vcodec") == "none" and f.get("acodec") not in ("none", None)]
    def with_other_qualities(source, heights):
        alternatives = {}
        for f in formats:
            manifest, height = f.get("manifest_url"), f.get("height")
            if manifest in masters and height and f.get("width") and height not in heights:
                alternatives[height] = {"url": manifest, "width": f["width"], "height": height}
        if alternatives:
            source.update(extra=list(alternatives.values()), primaryHeights=sorted(heights))
        return source
    if videos and audios and info.get("duration"):
        # Keep each resolution, frame rate and dynamic range. Prefer broadly playable MP4/AAC sources when equivalent.
        def preferred(formats, key):
            ordered = sorted(formats, key=lambda f: (
                f["ext"] in ("mp4", "m4a"), not f["format_id"].endswith("-drc"),
                str(f.get("vcodec", "")).startswith("avc"), f.get("tbr") or 0), reverse=True)
            unique = {}
            for fmt in ordered:
                unique.setdefault(key(fmt), fmt)
            return unique.values()
        videos = preferred(videos, lambda f: (f["width"], f["height"], f.get("fps"), f.get("dynamic_range")))
        audios = preferred(audios, lambda f: (f.get("language"), f.get("language_preference")))
        dash = direct_manifest(videos, audios, info["duration"], info.get("language"), byte_ranges=True)
        return with_other_qualities({**result, "dash": dash}, {f["height"] for f in videos})
    if best:
        return with_other_qualities({**result, "master": best}, masters[best])
    raise ValueError("YouTube returned no downloadable adaptive streams for this video.")


def site_sources(info, page, answers=None):
    if info.get("_type", "video") != "video" or info.get("has_drm") or info.get("live_status") == "is_upcoming":
        raise ValueError("Open an individual playable video on this site.")
    if not info.get("id") or not info.get("extractor_key"):
        raise ValueError("The site did not identify an individual video.")
    direct_types = {"mp4": "video/mp4", "webm": "video/webm", "mov": "video/quicktime", "m4a": "audio/mp4",
                    "mp3": "audio/mpeg", "ogg": "audio/ogg", "opus": "audio/ogg", "flac": "audio/flac",
                    "aac": "audio/aac", "wav": "audio/wav"}
    alternatives, videos, audios, masters = {}, [], [], {}

    def add(url, mime, fmt, playlist=False):
        if url not in alternatives:
            alternatives[url] = {"url": url, "mime": mime, "id": mime + "/" + str(fmt.get("format_id") or len(alternatives)),
                                 "audio": fmt.get("vcodec") == "none", "language": fmt.get("language")}
            if not playlist:
                alternatives[url].update(width=fmt.get("width"), height=fmt.get("height"))
        elif fmt.get("vcodec") != "none":
            alternatives[url]["audio"] = False

    for fmt in info.get("formats") or [info]:
        if not isinstance(fmt, dict) or fmt.get("has_drm") or not public_url(fmt.get("url")):
            continue
        protocol, url, master = fmt.get("protocol", ""), fmt["url"], fmt.get("manifest_url")
        video, audio = fmt.get("vcodec"), fmt.get("acodec")
        if video == audio == "none":
            continue
        if protocol in ("m3u8_native", "m3u8"):
            # Some sites sign the master playlist for their own player only. Each rendition's playlist still answers.
            if answers and public_url(master) and master != url and master not in masters and len(masters) < 4:
                masters[master] = answers(master)
            master = master if public_url(master) and masters.get(master, True) else url
            add(master, "application/vnd.apple.mpegurl", fmt, playlist=master != url)
        elif protocol == "http_dash_segments" and public_url(master):
            add(master, "application/dash+xml", fmt, playlist=True)
        elif protocol in ("https", "http") and fmt.get("ext") in direct_types:
            mime = direct_types[fmt["ext"]]
            if video == "none" and fmt["ext"] == "webm":
                mime = "audio/webm"
            if audio == "none" and video and fmt.get("width") and fmt.get("height") and fmt["ext"] in ("mp4", "webm"):
                videos.append(fmt)
            elif video == "none" and audio and fmt["ext"] in ("m4a", "mp4", "webm"):
                audios.append(fmt)
            else:
                add(url, mime, fmt)
    duration = info.get("duration")
    result = {"pageUrl": page, "id": str(info["id"]), "extractor": str(info["extractor_key"]),
              "title": info.get("title") or "", "duration": duration, "language": info.get("language"),
              "poster": info.get("thumbnail") if public_url(info.get("thumbnail")) else None}
    if videos and audios and isinstance(duration, (int, float)) and math.isfinite(duration) and duration > 0:
        result["dash"] = direct_manifest(videos, audios, duration, info.get("language"))
        result["trackUrls"] = list(dict.fromkeys(f["url"] for f in [*videos, *audios]))
    else:
        for fmt in audios:
            add(fmt["url"], "audio/webm" if fmt["ext"] == "webm" else "audio/mp4", fmt)
        if not audios:
            for fmt in videos:
                add(fmt["url"], direct_types[fmt["ext"]], fmt)
    result["alternatives"] = list(alternatives.values())
    result["captions"] = [{"url": t["url"], "language": lang, "label": t.get("name") or lang, "format": t["ext"]}
                          for lang, tracks in (info.get("subtitles") or {}).items() for t in tracks
                          if t.get("ext") in ("vtt", "srt", "ttml") and public_url(t.get("url"))]
    if not alternatives and not result.get("dash"):
        raise ValueError("The site did not publish a supported media file or playlist for this video.")
    return result


def resolve(request):
    if not isinstance(request, dict):
        raise ValueError("Invalid media lookup.")
    video_id = request.get("videoId")
    page = request.get("pageUrl")
    if page is not None:
        if video_id is not None or not public_url(page):
            raise ValueError("Open a public HTTPS video page to look up its sources.")
        target = page
    elif isinstance(video_id, str) and re.fullmatch(r"[\w-]{11}", video_id, flags=re.ASCII):
        target = "https://www.youtube.com/watch?v=" + video_id
    else:
        raise ValueError("Invalid YouTube video ID.")
    home = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
    local = home / ("yt-dlp.exe" if os.name == "nt" else "yt-dlp")
    binary = str(local) if local.is_file() else shutil.which("yt-dlp")
    if not binary:
        raise ValueError("Run the setup included in the ReelCatch package.")
    program = [sys.executable, binary] if os.name != "nt" and local.is_file() and not local.is_symlink() else [binary]
    command = [*program, "--ignore-config", "--no-playlist", "--no-warnings", "--socket-timeout", "12", "--retries", "1"]
    if page is not None:
        # Generic web pages already use the browser scanner. Only a registered site extractor may handle a native lookup.
        command.extend(["--no-plugin-dirs", "--use-extractors", "default,-generic", "--flat-playlist", "--playlist-items", "1"])
    command.extend(["--dump-single-json", "--", target])
    run = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=65,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if run.returncode:
        if page is not None:
            raise ValueError("The resolver found no public playback sources for this page.")
        raise ValueError("YouTube could not supply the formats. Run ReelCatch setup to update yt-dlp, then scan again.")
    info = json.loads(run.stdout)
    return site_sources(info, page, playlist_answers) if page is not None else sources(info, video_id)


def serve():
    prefix = sys.stdin.buffer.read(4)
    if len(prefix) != 4:
        return
    try:
        (length,) = struct.unpack("=I", prefix)
        if not 0 < length <= 16384:
            raise ValueError("Invalid request size.")
        result = resolve(json.loads(sys.stdin.buffer.read(length)))
        data = json.dumps(result).encode()
        if len(data) > 960_000:
            raise ValueError("The list of media tracks is too large.")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        data = json.dumps({"error": str(error)[:240]}).encode()
    sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
    sys.stdout.buffer.flush()


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        json.dump(value, out, indent=2)
    Path(out.name).replace(path)


def chromium_id(directory):
    directory = directory.resolve(strict=True)
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("short_name") != "ReelCatch":
        raise ValueError(f"Choose the ReelCatch Chromium folder containing manifest.json: {directory}")
    if "key" in manifest:
        identity = base64.b64decode("".join(manifest["key"].split()), validate=True)
    elif os.name == "nt":
        # Chromium uppercases the drive letter and hashes the native UTF-16 path.
        path = str(directory)
        if path[1:2] == ":":
            path = path[0].upper() + path[1:]
        identity = path.encode("utf-16-le")
    else:
        identity = os.fsencode(directory)
    return hashlib.sha256(identity).hexdigest()[:32].translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))


def install_downloader(root, asset_name):
    print("Checking the official yt-dlp release...", flush=True)
    with urllib.request.urlopen("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest", timeout=30) as reply:
        asset = next((a for a in json.load(reply)["assets"] if a["name"] == asset_name), None)
    if not asset or not re.fullmatch(r"sha256:[0-9a-f]{64}", asset.get("digest") or ""):
        raise ValueError("The official yt-dlp release did not supply a SHA-256 checksum.")
    expected = asset["digest"].split(":")[1]
    target = root / asset_name
    def checksum(path):
        digest = hashlib.sha256()
        with path.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    if target.is_file() and not target.is_symlink() and checksum(target) == expected:
        return
    print("Installing the verified yt-dlp dependency...", flush=True)
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as out:
        staging = Path(out.name)
    try:
        with urllib.request.urlopen(asset["browser_download_url"], timeout=90) as reply, staging.open("wb") as out:
            shutil.copyfileobj(reply, out)
        if checksum(staging) != expected:
            raise ValueError("The downloaded yt-dlp checksum did not match the official release.")
        staging.chmod(0o755)
        staging.replace(target)
    finally:
        staging.unlink(missing_ok=True)


def install(extension_ids):
    for extension_id in extension_ids:
        if not re.fullmatch("[a-p]{32}", extension_id):
            raise ValueError("The Chromium extension ID must contain 32 letters from a through p.")
    windows = os.name == "nt"
    darwin = sys.platform == "darwin"
    if not windows and sys.version_info < (3, 11):
        raise ValueError("ReelCatch setup requires Python 3.11 or newer.")
    home = Path.home()
    base = Path(os.environ["LOCALAPPDATA"]) if windows else home / ("Library/Application Support" if darwin else ".local/share")
    root = base / "ReelCatch" / "YouTube"
    root.mkdir(parents=True, exist_ok=True)
    frozen = getattr(sys, "frozen", False)
    src = Path(sys.executable if frozen else __file__).resolve()
    if windows and not frozen:
        raise ValueError("Run Setup.cmd from the extracted ReelCatch package.")
    install_downloader(root, "yt-dlp.exe" if windows else "yt-dlp")
    host = root / ("reelcatch-youtube.exe" if windows else "reelcatch-youtube.py")
    if src != host:
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as out:
            staging = Path(out.name)
        try:
            shutil.copy2(src, staging)
            staging.replace(host)
        finally:
            staging.unlink(missing_ok=True)
    host.chmod(0o755)
    if not windows:
        launcher = root / "reelcatch-youtube"
        launcher.write_text("#!/bin/sh\nexec " + shlex.join([sys.executable, str(host)]) + ' "$@"\n', encoding="utf-8")
        launcher.chmod(0o755)
        host = launcher
    manifest = {"name": HOST, "description": "ReelCatch media format resolver", "path": str(host), "type": "stdio"}
    chromium = root / "chromium.json"
    origins = json.loads(chromium.read_text(encoding="utf-8"))["allowed_origins"] if chromium.exists() else []
    origins = sorted(set(origins) | {"chrome-extension://" + i + "/" for i in extension_ids})
    chrome_json = {**manifest, "allowed_origins": origins}
    firefox_json = {**manifest, "allowed_extensions": [FIREFOX_ID]}
    write_json(chromium, chrome_json)
    if windows:
        import winreg
        firefox = root / "firefox.json"
        write_json(firefox, firefox_json)
        for vendor, path in [("Google\\Chrome", chromium), ("BraveSoftware\\Brave-Browser", chromium),
                             ("Chromium", chromium), ("Microsoft\\Edge", chromium), ("Mozilla", firefox)]:
            key = "Software\\" + vendor + "\\NativeMessagingHosts\\" + HOST
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as entry:
                winreg.SetValueEx(entry, "", 0, winreg.REG_SZ, str(path))
    else:
        config = home / ("Library/Application Support" if darwin else ".config")
        browsers = ["Google/Chrome", "BraveSoftware/Brave-Browser", "Chromium", "Microsoft Edge"] if darwin else ["google-chrome", "BraveSoftware/Brave-Browser", "chromium", "microsoft-edge"]
        for browser in browsers:
            write_json(config / browser / "NativeMessagingHosts" / (HOST + ".json"), chrome_json)
        mozilla = config / "Mozilla/NativeMessagingHosts" if darwin else home / ".mozilla/native-messaging-hosts"
        write_json(mozilla / (HOST + ".json"), firefox_json)
    print("ReelCatch setup is complete. Open the video in your browser and click Scan again.")


if __name__ == "__main__":
    if "--install" in sys.argv[1:]:
        parser = argparse.ArgumentParser()
        parser.add_argument("--install", action="store_true")
        parser.add_argument("--extension-id", action="append", default=[])
        parser.add_argument("--extension-dir", type=Path, action="append", default=[])
        args = parser.parse_args()
        try:
            install(args.extension_id + [chromium_id(directory) for directory in args.extension_dir])
        except (OSError, ValueError) as error:
            sys.exit(str(error))
    else:
        serve()
