# ReelCatch Video Downloader for Chromium and Firefox

ReelCatch 2.4 is free for everyone. Every download, preview, recording, conversion and subtitle feature runs locally and is available without an account or subscription. There is no download allowance, cooldown or fixed batch size.

## Screenshots

| Detected media and quality choices | Video preview and highlights |
| --- | --- |
| <a href="artwork/screenshots/detected-media.png"><img src="artwork/screenshots/detected-media.png" width="350" alt="ReelCatch lists four sources with thumbnails and a quality selector beside each Download button."></a> | <a href="artwork/screenshots/preview-highlights.png"><img src="artwork/screenshots/preview-highlights.png" width="350" alt="The dark-theme player previews Sintel with a highlight marked from 0:27 to 0:31.40."></a> |

<details>
<summary>See playlist selection and download history</summary>

| Playlist selection | Download history |
| --- | --- |
| <a href="artwork/screenshots/playlist-selection.png"><img src="artwork/screenshots/playlist-selection.png" width="350" alt="Three of four playlist entries are selected with a maximum video quality of 720p."></a> | <a href="artwork/screenshots/download-history.png"><img src="artwork/screenshots/download-history.png" width="350" alt="Searching for Sintel shows the saved MP3 soundtrack and 720p MP4 with their verified track details."></a> |

</details>

The film frames in these screenshots are licensed under Creative Commons Attribution 3.0. [https://creativecommons.org/licenses/by/3.0/](https://creativecommons.org/licenses/by/3.0/)

- *Big Buck Bunny* © 2008 Blender Foundation. [https://www.bigbuckbunny.org/](https://www.bigbuckbunny.org/)
- *Sintel* © Blender Foundation. [https://durian.blender.org/](https://durian.blender.org/)

## Install or update

**Download ReelCatch 2.4.8** and extract the whole ZIP into a folder you plan to keep. It contains the Chromium extension, Firefox add-on and media resolver. [https://github.com/0xPyAI/ReelCatch/releases/download/v2.4.8/reelcatch-2.4.8.zip](https://github.com/0xPyAI/ReelCatch/releases/download/v2.4.8/reelcatch-2.4.8.zip)

Load ReelCatch in your browser to save media files and supported HLS and DASH streams. Run the included setup for additional qualities on YouTube and other supported public video pages. If you used the YouTube-only helper from 2.4.6 or earlier, run setup again to update it. Both browsers share the resolver. Setup downloads yt-dlp from its official release and verifies its SHA-256 checksum.

- **Windows x64** — Double-click `Setup.cmd` in the extracted folder.
- **macOS or Linux** — With Python 3.11 or newer installed, open a terminal in the extracted folder and run `sh Setup.sh`.

### Chromium desktop

1. Open the extensions page in your browser and enable **Developer mode**. [brave://extensions/](brave://extensions/) · [chrome://extensions/](chrome://extensions/) · [edge://extensions/](edge://extensions/)
2. Choose **Load unpacked** and select the `chromium` folder inside the extracted package. Setup registers that folder automatically.
3. For future updates, finish active transfers, extract the new package over the same folder and click **Reload** on the ReelCatch card. Refresh the video page. If you move the folder, run setup again for its new location.

**Updating from 2.4.4 or earlier** — To keep your settings and history, copy the **contents** of `chromium` into the extension folder your browser already loads. Run `Setup.cmd "path to your existing extension folder"` from the new package on Windows, or `sh Setup.sh "path to your existing extension folder"` on macOS or Linux. Click **Reload**. The same setup command works with the `extension` folder in a source checkout.

### Firefox desktop

1. Open [about:debugging#/runtime/this-firefox](about:debugging#/runtime/this-firefox) and choose **Load Temporary Add-on**.
2. Select `ReelCatch-Firefox.xpi` inside the extracted package, then refresh the video page. Firefox removes a temporary installation on restart. Permanent installation in standard Firefox requires a Mozilla-signed XPI. [https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)
3. Use the toolbar popup or open ReelCatch in the Firefox sidebar. The Firefox build runs in regular windows only. Firefox shares extension background state across regular and private windows, so ReelCatch disables private-window access to keep media links and download history separate. [https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/incognito](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/incognito)

## YouTube downloads

The watch page and playlist downloader can both pair separate video and audio tracks published by the player. On a playlist, select the videos and quality you want, then click **Download selected**.

ReelCatch reads the current player's published manifests. When the player supplies complete adaptive video and audio URLs directly, ReelCatch can pair those tracks in the browser. The bundled desktop resolver uses yt-dlp to find additional downloadable streams, including on watch pages that expose only a low-resolution file. Running setup again updates yt-dlp. [https://github.com/yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp)

Open the watch page and open ReelCatch, choose a quality beside **Download**, and click **Download**. The dropdown lists the resolutions the source supplies. **More download options** includes the available audio languages. ReelCatch downloads the selected video and soundtrack and combines them in the browser. You can leave the player paused.

The resolver needs several seconds for each video. ReelCatch asks it a few seconds after a watch page loads, so the list is often ready when you open the panel. Until the list is complete, the dropdown shows only **Finding qualities…**. If you click **Download** at that time, ReelCatch waits for the list and then uses it. To ask the resolver only when you open ReelCatch, turn off **Settings → Find YouTube qualities when a video page opens**.

A YouTube player embedded in another website gets its own card with the same qualities as its watch page.

## Work with media

When a player publishes several playlists for one video, the quality dropdown includes the available renditions from each. Select a resolution beside **Download** or choose a soundtrack under **More download options**. Preview, link check and download all use your selection. **Automatic** prefers a video rendition when one is available.

When the page scan finds no media, opening ReelCatch also asks the installed desktop resolver for formats that a yt-dlp reader supports on that site. **Scan again** asks the resolver on any public video page. For example, an OK.ru post can supply its streaming playlist and direct MP4 files on the same card. Each video in a feed or carousel keeps its own card.

| To | In ReelCatch |
| --- | --- |
| Save a video | Play it on the source page, open ReelCatch and click **Download**. **Alt+Shift+V** opens the popup. **Alt+Shift+D** saves the video that you watch, or else the first detected stream or file, using your defaults. |
| See one card per video | When a page has several media, ReelCatch shows one card for the video that you watch: the player that you last clicked or focused, or else the largest player on the page, preferably one that plays. **More media on this page** shows the other cards. **Select** shows every card. |
| Preview a source | Hover over a video thumbnail for a muted preview. Move away to stop, or click to keep it playing. Touch and keyboard users can press the play button. Choose **··· → Open player** for a larger preview. On supported YouTube watch pages the thumbnail can show frames from the page player. |
| Choose quality or soundtrack | Open the dropdown beside **Download** for video qualities, available audio renditions, or an audio-only M4A or MP3. **Download selected** keeps each card’s choice. **Automatic** follows your preferences. The dropdown includes full-length file sizes when available. A `~` marks an estimate based on duration and bitrate, declared byte ranges or a sample segment’s reported size. YouTube and X encodings share one card, as do renditions explicitly linked by a detected HLS or supported DASH manifest. While ReelCatch reads a playlist or asks the resolver, the dropdown shows one line, **Loading qualities…** or **Finding qualities…**, and then the complete list. Choose **···** for soundtrack language, subtitles and other options. |
| Export audio or video | Choose MP3 at 128, 192 or 320 kbps in the quality dropdown. Under **···**, MP3 and M4A can embed a title and available JPEG or PNG cover art. Video outputs include MP4, MKV and WebM. |
| Save highlights | Choose **··· → Open player → Highlights**. Mark a start and an end during playback, give the clip a name, and click **Add highlight**. **Download highlights** queues each marked range as its own file. You can also enter exact seconds under **Clip a time range**. |
| Test a media link | Choose **··· → Check link**. ReelCatch reads the selected playlist and samples its first media data. If a check fails, **Rescan & recheck** looks for a refreshed link and keeps the chosen quality when it is still available. |
| Recover an expired link | Keep the original video page open. When a file, playlist or segment request expires, ReelCatch scans that tab and retries the same job with its selected rendition. The Downloads row shows when it is looking for a fresh link. |
| Understand an empty list | **On this page** reports what ReelCatch observed, including a player waiting for playback, a temporary player address, stream fragments, protected playback, or missing site access. While ReelCatch still asks the resolver, the panel shows **Reading this page’s media**. |
| Record a tab or window | Choose **Record → Choose tab or window**, select a source in the browser, and check the preview and audio status. Click **Start recording**, then **Stop & save**. Ending sharing also saves an active recording. Keep the recorder tab open. Available surfaces and shared audio depend on the browser and operating system. |
| Check the saved video | **Downloads** shows the measured resolution, duration and audio tracks, plus warnings about missing or unreadable media. Source-file downloads normally preserve the original bytes. If the browser needs to save directly, choose **More actions → Check saved file** and select the downloaded file for a local check. |
| Download captions | In **Options**, select a subtitle track to include in a video, or choose **Save subtitles separately** for a WebVTT or SRT file. Separate subtitles also work with players that don't display embedded WebVTT. |
| Record a live HLS broadcast | Choose **Options → Record live HLS**. Set a duration or click **Finish & save** in Downloads. Recording starts at the newest complete segment. **Cancel** discards the recording. |
| Queue several items | Use **Select** on a video page or **Add links** to paste direct media and playlist URLs separated by new lines or commas. Pasting multiple links for the same X video queues it once. Choose how many jobs run at once in **Settings**. The rest wait in the queue. |
| Choose playlist entries | Open **Playlist** on YouTube or paste a YouTube playlist link into **Add links**. **Playlist** also imports M3U and PLS lists. Select videos by title, choose a quality, and click **Download selected**. Each YouTube job looks up its source when its turn starts. **Skip entries already saved at this quality** checks that the previous file still exists. |
| Save a YouTube video that only offers playback | In **Playlist**, choose **Record playback as WebM if needed** before starting the batch. ReelCatch first checks for a downloadable source. For playback recording it switches to a muted player tab, waits for the video to begin and records at the player's resolution in real time. You can close the popup and follow elapsed time in **Downloads**. If the player stops with an error, the job reports it and discards the incomplete recording. |
| Manage a long download | **Downloads** shows segments, bytes, rate and estimated time remaining. **Pause** and **Resume** control on-demand transfers. To continue after a browser restart, turn on **Settings → Resume unfinished HLS and DASH downloads after a restart** with history enabled before starting the download. |
| Organize files | Edit the filename in **Options**, enable **Ask where to save**, or use per-site subfolders and filename templates in **Settings**. **More actions** can reopen the source, copy details, open the saved file, or delete it after confirmation. |

Subfolders are relative to the browser’s Downloads directory. A filename template can use a title, site, date, time, format, quality label, or text matched by a site-specific CSS selector. Settings can be exported and imported as JSON.

## Compatibility and local data

ReelCatch 2.4.8 was checked on Windows in a separate Brave profile against 41 public pages, listed in `live-tests/sites.json`. 38 pages showed a card when ReelCatch opened, and 37 passed **Check link**. The other pages showed a human check or an error page to the test browser, and one Vimeo demo declares DRM. A TikTok download through the page tab saved the 720 × 1280 HEVC encoding with AAC audio at the exact size the page publishes. A Loom HLS download saved 1280 × 720 video with its full 27 seconds. OK.ru showed one card with every quality from 144p to 2160p.

On Windows, ReelCatch 2.4.7 found 74 entries in the linked YouTube playlist. Chromium and Firefox both downloaded the selected “ORDER FLOW: Trading Setups Book (FREE DOWNLOAD)” entry as a 640 × 360 H.264 file with stereo English AAC. The entire three-minute file decoded in both tests. Firefox also saved the full 71-minute watch video at 3840 × 2160 with AV1 video and stereo AAC. [https://www.youtube.com/playlist?list=PLeqqhqnIoka_-HXyzUYJHToxVzqZWoM-l](https://www.youtube.com/playlist?list=PLeqqhqnIoka_-HXyzUYJHToxVzqZWoM-l) · [https://www.youtube.com/watch?v=8peJK-8BSQA](https://www.youtube.com/watch?v=8peJK-8BSQA)

On OK.ru, the “Big Buck Bunny” card offered eight file resolutions up to 2160p. Its complete 144p MP4 decoded with video and audio. The installed resolver also returned the public HLS, DASH and MP4 sources for Brightcove’s “yachats” player. [https://ok.ru/video/8540390816](https://ok.ru/video/8540390816) · [https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001](https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001)

On Bilibili, Chromium saved the full nine-minute 360p selection using the player’s published CDN and finite byte ranges. The output decoded at 640 × 360 with H.264 video and stereo AAC. On media.ccc.de, the “Closing - Day 2” card included the 1080p MP4, both 576p files and both audio encodings. [https://www.bilibili.com/video/BV13x41117TL/](https://www.bilibili.com/video/BV13x41117TL/) · [https://media.ccc.de/v/sps26-110881-closing-day-2](https://media.ccc.de/v/sps26-110881-closing-day-2)

On Windows, ReelCatch 2.4.6 saved test files with H.264 video and AAC audio from extensionless URLs, HLS and DASH in Chromium and Firefox. Brightcove’s public “yachats” player showed one card with HLS up to 1080p, DASH and a direct 720p MP4. Its 270p HLS download decoded with picture and sound for 60 seconds. [https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001](https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001)

On Vimeo, ReelCatch found three direct MP4 sizes for “Big Buck Bunny.” Vimeo’s player demo listed 270p, 360p, 540p, 720p and English audio on one card. Selecting its 270p HLS stream displayed the DRM protection message. [https://player.vimeo.com/video/1084537](https://player.vimeo.com/video/1084537) · [https://player.vimeo.com/video/76979871](https://player.vimeo.com/video/76979871)

ReelCatch 2.4.5 was tested from the combined ZIP. On Windows, Chromium and Firefox each showed one card with eight YouTube resolutions from 144p to 2160p, plus audio. Both accepted the 2160p selection. Ubuntu setup also registered the resolver for both browser families and returned downloadable streams for the same video. [https://www.youtube.com/watch?v=8peJK-8BSQA](https://www.youtube.com/watch?v=8peJK-8BSQA)

With ReelCatch 2.4.4, Brave and Firefox recovered a failed Eporner download from its original error after the source tab was closed. Brave completed the 720p download, and the saved MP4 contained 1280 × 720 H.264 video and AAC audio.

ReelCatch 2.4.3 showed one Pornhub video card in Brave and Firefox on Windows. Both browsers found 240p, 480p, 720p and 1080p in MP4 and HLS on the same watch page. On a separate test video, both saved the original 720p MP4 and converted a 360p HLS stream to MP4 with its audio.

ReelCatch 2.4.2 displayed eight downloadable resolutions from 144p to 2160p in Chromium and Firefox on Windows. The Chromium download of the full 71-minute test video contained 3840 × 2160 AV1 video and stereo AAC audio. [https://www.youtube.com/watch?v=8peJK-8BSQA](https://www.youtube.com/watch?v=8peJK-8BSQA)

ReelCatch 2.4.1 was tested in Brave and Firefox on Windows. Both listed 74 distinct videos from a YouTube playlist and saved a nine-second playback test with video and audio.

ReelCatch 2.4.0 was tested in Brave and Firefox on Windows with expiring HLS and DASH links. Both browsers recovered the selected rendition, and the original-file downloads matched the source byte for byte. The recorder produced a WebM with shared audio in Brave and a video-only WebM from a simulated display source in Firefox.

ReelCatch 2.3.3 was tested in Brave and Firefox. The MDN video demo displayed one card with MP4 and WebM choices. The Media Chrome demo exposed its HLS stream, and a multi-player page retained all eight initial videos and a ninth added after load. [https://interactive-examples.mdn.mozilla.net/pages/tabbed/video.html](https://interactive-examples.mdn.mozilla.net/pages/tabbed/video.html) · [https://www.media-chrome.org/](https://www.media-chrome.org/)

ReelCatch 2.3.2 was tested on the same public Instagram post in Brave, Edge and Firefox on Windows. Each browser showed one card with a thumbnail, hover playback and the available video and audio choices. The saved MP4s played through with picture and sound at the selected sizes of 360 × 640 and 720 × 1280.

ReelCatch 2.3.0 was tested on Windows with Brave 1.100, Chrome 158, Edge 158 and Firefox 161. In all four browsers, the tests verified hover playback, a 540p selection from a multi-quality playlist, MP3 audio at 192 kbps, and direct MP4, HLS and DASH downloads. Queued streams finished after the panel closed. The saved direct file matched the source byte for byte.

- On Instagram posts, Reels and embedded posts, ReelCatch reads the media published for that post. A carousel can have one card per video slide. The quality menu includes the supplied video sizes, separate audio tracks and the complete MP4 when available. After following a link within Instagram, **Scan again** can also read the public permalink without sending sign-in cookies.
- On Instagram feeds, ReelCatch checks links on the loaded posts and collects their published video slides. A public permalink lookup is available for posts with a video player on the page.
- On Eporner watch pages, ReelCatch checks the site's download links, groups MP4 files by resolution and labels AV1 encodings. Qualities that lead to the site's sign-in page are labelled in the menu. **Retry** also repairs older downloads that used an Eporner placeholder URL.
- On Pornhub watch pages, ReelCatch shows one card for the current video, with the available MP4 and streaming qualities beside **Download**. Keep the video tab open until the download finishes. ReelCatch also detects the player in embedded videos.
- On TikTok video pages, ReelCatch shows one card for the page’s video, with its title, cover and every quality the page publishes. TikTok’s servers answer only TikTok’s own pages, so ReelCatch reads the file through the open tab. Keep the TikTok tab open until the download finishes. Videos that TikTok loads in advance do not get cards. On other TikTok pages, ReelCatch lists the files the player plays.
- ReelCatch reads media published by players on Facebook, Threads, Bilibili, VK, Kick, OK.ru, Canva, iQIYI and TwitCasting. The formats, captions and languages available depend on the particular post and what its player supplies.
- On Bilibili, each video or audio track keeps its publisher-provided CDN alternatives. When the CDN serves the file in byte ranges, ReelCatch checks the ranges as it assembles the download. On media.ccc.de, a recording’s direct downloads, audio files and player mirrors share one card. [https://www.bilibili.com/video/BV13x41117TL/](https://www.bilibili.com/video/BV13x41117TL/) · [https://media.ccc.de/v/sps26-110881-closing-day-2](https://media.ccc.de/v/sps26-110881-closing-day-2)
- **Scan again** checks each accessible frame, including inline frames, open web components, lazy media attributes, player playlists, and earlier media requests. Encodings declared together in one player's source list share a card and a quality menu.
- On a page with a grid of video thumbnails, the clip that a tile plays on hover is a preview of the page that the tile links to. When the page has a video of its own, these preview clips do not get cards. A page that shows only thumbnails still lists them.
- Vimeo embeds can list their published playlists, progressive files and captions before playback. Alternate CDN addresses for the same clip share a card. ReelCatch also reads the current sources from JW Player and Video.js, recognizes HLS, DASH and progressive URLs declared together in player JSON, and follows local Schema.org references to a video's encodings.
- For extensionless requests, ReelCatch checks media response headers and filename or MIME hints. When a player fetches an untyped playlist from a manifest-like URL, ReelCatch reads a small anonymous sample to confirm HLS or DASH. Nested playlist entries stay with their parent video when the relationships are unambiguous. A player can also read a stream as numbered files or as parts of a file, with `bytes=START-END` or similar in the address. ReelCatch treats these as pieces of one stream, not as separate videos.
- When a playing HTTP video or audio file has no recognizable filename or media type, ReelCatch can identify its format from the first 512 bytes using an anonymous range request. Players that use temporary blob URLs need an underlying media file or supported playlist.
- The thumbnail can come from a video poster, the image attached to a media link, publisher-supplied metadata, or a frame from the matching video. When artwork is missing, visible video tiles can briefly read the source to draw a still. Generated frames stay in the open panel. Direct, HLS and DASH previews depend on browser codec support and source availability.
- HLS supports finished MPEG-TS and fragmented MP4 playlists, separate audio renditions, byte ranges, and standard AES-128 identity keys delivered by the source. When a server refuses a segment of a signed playlist, ReelCatch asks again with the playlist’s own signature, as players on Loom and similar sites do. Live recording needs complete segments. DASH supports static, single-period MP4 and WebM representations, including separate video and audio. The quality menu lists DASH tracks whose segment addressing ReelCatch can read.
- Caption sources include HTML text tracks, HLS WebVTT, and supported DASH WebVTT and TTML tracks. Source captions must be available as text. Live captions, image-based subtitles, and closed captions painted into the video are outside the current capture path.
- Container changes copy compatible tracks and use available browser codecs where conversion is needed. MP3 and AAC software encoders ship in the extension. Video transcoding availability depends on the browser and the machine. An existing subtitle inside a source file is preserved by an original-file download. When converting, select an available text track to include it.
- Stream fetches are anonymous by default. An optional site rule uses the regular browser session when the detected media and page share the same HTTPS origin. Other origins stay anonymous. ReelCatch does not read cookies or replay custom authorization headers. Browser cookie policy still applies. TikTok files are read through the open TikTok tab, so those requests carry that page’s own session, and they go only to TikTok’s media servers. DRM license processing is outside the supported formats.
- Source links are session-only by default. During an active on-demand stream download, completed responses can be reused for the same manifest, URL and byte range. Across changed manifests or recognized signed URLs, ReelCatch reuses a part when the source confirms its strong ETag. Opting into restart recovery also keeps the unfinished stream recipe across browser restarts. Expired-link recovery needs the original tab and a matching source. Temporary parts are cleared when the job ends.
- History can retain filenames, status and a fingerprint of the chosen output. The browser maintains its own download history. Saved-file detection needs the matching history entry and a file the browser still lists as present.
- Saving, converting and checkpointing large streams needs temporary local disk space. Keep the browser open during live recording. Interrupted output assembly starts again from available media parts when restart recovery is enabled.

The feature comparison and ranked suggestions are in `FEATURES.md`. [https://github.com/0xPyAI/ReelCatch/blob/main/FEATURES.md](https://github.com/0xPyAI/ReelCatch/blob/main/FEATURES.md)

## Development

The full-resolution ReelCatch logo is available as a 1254 × 1254 PNG. [https://github.com/0xPyAI/ReelCatch/blob/main/artwork/reelcatch-logo.png](https://github.com/0xPyAI/ReelCatch/blob/main/artwork/reelcatch-logo.png)

<details>
<summary>ImageGen prompt for the logo</summary>

Create an opaque square ReelCatch icon. A bold mint R, shaped like a curling film ribbon, wraps around a right-facing play triangle on a solid, edge-to-edge deep evergreen field. Center the mark and use broad, clean strokes readable at 16 pixels. Two flat inks. Omit extra text and decoration.

</details>

The extension folder includes the runtime libraries. To build the complete release on Windows x64, install PyInstaller with `python -m pip install pyinstaller`. If it is installed in a different Python environment, set `REELCATCH_PYTHON` to that interpreter. On other build platforms, set `REELCATCH_WINDOWS_HOST` to the Windows x64 resolver built from the same source revision. FFmpeg and FFprobe enable the media integration tests.

To check detection on real websites, run `node live-tests/site-coverage.mjs live-tests/sites.json`. It opens each page in a new headless Brave profile with the unpacked extension. It records the cards and qualities the panel lists before and after **Scan again**, and whether **Check link** passes. This check uses the public internet and is not part of `npm test`. The comment at the top of the script lists its settings, including real test downloads.

~~~sh
npm ci
npm run vendor
npm test
python -B -m unittest discover -s test -p test_youtube_helper.py
npm run build
~~~

The release build writes one versioned ZIP under `dist/`, including both browser formats and the resolver.

The pinned media toolkit and software encoders include source references and license notices in the vendor directory. [https://github.com/0xPyAI/ReelCatch/tree/main/extension/vendor](https://github.com/0xPyAI/ReelCatch/tree/main/extension/vendor)
