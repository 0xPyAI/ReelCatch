# ReelCatch 2.1 and Video DownloadHelper

Comparison checked on November 29, 2026 against the current Premium page, the publisher’s help center, the Chrome Web Store listing, and the installed Brave extension version 10.7.9.2.

## What the paid plan adds

| Video DownloadHelper | ReelCatch 2.1 |
| --- | --- |
| Direct-file downloads are unlimited on the free plan. The free allowance for advanced downloads starts at three, then permits one every two hours. Premium removes the timed restriction. | Direct files and supported HLS/DASH transfers have no timed or lifetime quota. The simultaneous-job setting controls local resource use. Additional jobs wait in the queue. |
| Premium lists video subtitle support. The language guide describes selecting an available subtitle and soundtrack. | Select or prefer a language, embed an available text track, or save individual tracks as SRT or WebVTT. Separate exports can keep multiple languages alongside one video. |
| Premium includes priority support from the publisher. | ReelCatch is an independent local extension. Vendor accounts, billing, support staff and service-level commitments belong to Video DownloadHelper. |

The Premium page and the publisher’s restriction guide establish the plan boundaries above. The language guide documents source-provided tracks. [https://downloadhelper.net/premium](https://downloadhelper.net/premium) · [https://help.downloadhelper.net/article/29-non-premium-restrictions](https://help.downloadhelper.net/article/29-non-premium-restrictions) · [https://help.downloadhelper.net/article/26-subtitles](https://help.downloadhelper.net/article/26-subtitles)

## Downloader features available in ReelCatch

| Area | Available now | Coverage limits |
| --- | --- | --- |
| Preview | Left-hand tile with a real poster or video frame, click-to-play previews for direct files, HLS and DASH, and a larger player with sound and seeking. | Sources that provide neither a playable track nor usable artwork show a media icon. |
| Discovery | Current-tab badge, popup and side panel, embedded players and frames, media links and MIME, declared JSON-LD and social media metadata, rescan and right-click download. | Page-specific extractors vary between products. The publisher advertises 1,000+ sites. ReelCatch does not have a validated equivalent site catalog. |
| VOD and live | Direct files, HLS, static MP4 DASH, selectable quality, separate A/V merge, and rolling HLS recording with a timer or manual finish. | Dynamic DASH, multi-period DASH, and HLS feeds containing only partial segments are outstanding formats. |
| Audio and formats | MP3 and M4A audio extraction, MP4/MKV/WebM video export, eligible track copying, browser transcoding, clip start/end and preferred audio languages. | Encoding support varies by browser and hardware. Each audio-only export contains one selected soundtrack. |
| Captions | Detect eligible HTML/HLS/DASH text tracks, choose a language, embed WebVTT, or export SRT/VTT separately. | Burned-in, image-only, and live captions need a different capture path. Embedded WebVTT playback varies by player. |
| Queue and history | Bulk selection, pasted links, adjustable concurrency, VOD pause/resume in the browser session, retry, progress/ETA, optional notifications, searchable history, open source, reveal/open/delete file and clear finished entries. | A browser restart or extension reload ends active segmented jobs. Retry uses a new transfer and requires a valid source URL. |
| Naming and preferences | Rename, Save As, per-site formats/quality/subfolders, filename templates, page text selectors, theme, popup width, text size, sorting, optional history and settings backup. | ReelCatch uses its own JSON settings schema. Video DownloadHelper’s TOML rule files need to be translated into ReelCatch rules. |
| Login and privacy | Native file downloads, anonymous stream fetches, optional exact-origin browser session per site, local processing, and private-window job isolation. | Sources requiring site-specific headers or commercial DRM licenses remain outside coverage. |

The publisher’s store listing describes its general formats, live streams, audio conversion and site coverage. Its Chrome build explicitly excludes YouTube downloading. Basic controls, smart naming and browser-session behavior are documented separately. [https://chromewebstore.google.com/detail/video-download-helper/lmjnegcaeklhafolokijcfjliaokphfk](https://chromewebstore.google.com/detail/video-download-helper/lmjnegcaeklhafolokijcfjliaokphfk) · [https://help.downloadhelper.net/article/4-basic-usage](https://help.downloadhelper.net/article/4-basic-usage) · [https://help.downloadhelper.net/article/15-smartnaming](https://help.downloadhelper.net/article/15-smartnaming) · [https://help.downloadhelper.net/article/21-about-v10](https://help.downloadhelper.net/article/21-about-v10)

## Suggested additions

The first three would make the biggest difference for long, high-resolution downloads.

| Priority | Suggested feature | What it would do |
| --- | --- | --- |
| 1 | Resume segmented jobs after restart | Checkpoint completed segments on disk and reacquire a fresh source URL when a signed link expires. A 1,000-segment transfer could continue from the last verified segment. |
| 2 | File-size and free-space estimate | Sample a few segments and estimate the final file, temporary working space, and time before starting a large download. Show a range for variable-bitrate video. |
| 3 | Download integrity and repair | Check the final duration, audio/video track presence, and segment continuity. Identify gaps and retry recoverable segments. |
| 4 | Dynamic and multi-period DASH | Record live DASH and handle on-demand presentations split across periods. |
| 5 | Recurring live recordings | Schedule a start time, maximum duration, and end padding for a chosen stream. Report missed recordings when Brave was closed. |
| 6 | Multiple soundtracks and subtitle languages in one file | Build an archive MKV with selected commentary tracks, original audio, and several subtitle languages. |
| 7 | Bandwidth cap and queue priority | Limit throughput during calls, pause lower-priority items, and move an urgent download to the front. |
| 8 | Local transcription | Generate captions on the device for a video with no supplied text track. Let the user review and correct the transcript. |
| 9 | Playlist and season selection | Import an explicitly selected list, preview titles and duplicates, and assign episode numbers before queuing. |
| 10 | Chapter and clip bookmarks | Mark several highlights during playback, then export individual clips or a single file with chapter markers. |
