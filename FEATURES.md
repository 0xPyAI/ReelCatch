# ReelCatch and Video DownloadHelper

Comparison checked on November 29, 2026 against the current Premium page, the publisher’s help center, the Chrome Web Store listing, and the installed Brave extension version 10.7.9.2.

## How the extensions find media

On December 1, 2026, REA static analysis of the published Video DownloadHelper 10.7.9.2 Firefox package identified a background response listener that reads media headers, a Vimeo-specific reader for the embedded player's configuration, and a bundled media worker. The analysis covered the manifest and four JavaScript entry points. In a separate Firefox profile, the reference extension displayed the public Vimeo demo as a 720p HLS download. REA evidence ID `ev_fd1761651c1f96e2541996b41fcb607f45c62f897469be6a27a91bdf66ee50ee`. [https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/versions/](https://addons.mozilla.org/en-US/firefox/addon/video-downloadhelper/versions/) · [https://player.vimeo.com/video/76979871](https://player.vimeo.com/video/76979871)

ReelCatch 2.4.6 combines response headers, player-declared sources and manifest contents. On Vimeo it reads the current clip's published playlists, direct files and caption tracks. For JW Player and Video.js it asks the active player for its source list. On Brightcove's public “yachats” example, that list exposed HLS, DASH and a 720p MP4. [https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001](https://players.brightcove.net/1507807800001/default_default/index.html?videoId=6071787405001)

Other players can supply the same information through declarative JSON or Schema.org metadata. Individual pages can offer different files, codecs or protection, so coverage is verified per stream. [https://schema.org/encoding](https://schema.org/encoding) · [https://cdn.bitmovin.com/player/web/8/docs/interfaces/Core.SourceConfig.html](https://cdn.bitmovin.com/player/web/8/docs/interfaces/Core.SourceConfig.html)

ReelCatch 2.4.7 also reads site-specific player data, including separate Bilibili tracks and individual videos in Facebook and Threads feeds. **Scan again** can use a named yt-dlp extractor on public video pages. An OK.ru “Big Buck Bunny” post supplied an HLS playlist and eight file resolutions from 144p to 2160p. A grouped HLS and DASH test in Chromium and Firefox confirmed that choosing 2160p from the second manifest saved 3840 × 2160 video with the selected Spanish soundtrack. [https://ok.ru/video/8540390816](https://ok.ru/video/8540390816)

## What the paid plan adds

| Video DownloadHelper | ReelCatch 2.2 |
| --- | --- |
| Direct-file downloads are unlimited on the free plan. The free allowance for advanced downloads starts at three, then permits one every two hours. Premium removes the timed restriction. | Direct files and supported HLS/DASH transfers have no timed or lifetime quota. The simultaneous-job setting controls local resource use. Additional jobs wait in the queue. |
| Premium lists video subtitle support. The language guide describes selecting an available subtitle and soundtrack. | Select or prefer a language, embed an available text track, or save individual tracks as SRT or WebVTT. Separate exports can keep multiple languages alongside one video. |
| Premium includes priority support from the publisher. | ReelCatch is an independent local extension. Vendor accounts, billing, support staff and service-level commitments belong to Video DownloadHelper. |

The Premium page and the publisher’s restriction guide establish the plan boundaries above. The language guide documents source-provided tracks. [https://downloadhelper.net/premium](https://downloadhelper.net/premium) · [https://help.downloadhelper.net/article/29-non-premium-restrictions](https://help.downloadhelper.net/article/29-non-premium-restrictions) · [https://help.downloadhelper.net/article/26-subtitles](https://help.downloadhelper.net/article/26-subtitles)

## Downloader features available in ReelCatch

| Area | Available now | Coverage limits |
| --- | --- | --- |
| Preview | Left-hand tile with a real poster or video frame, click-to-play previews for direct files, HLS and DASH, and a larger player with sound and seeking. | Sources that provide neither a playable track nor usable artwork show a media icon. |
| Discovery | Current-tab badge, popup and side panel, embedded players and frames, media links and MIME, declared JSON-LD and social media metadata, rescan, link checks, right-click download and grouping by manifest membership. | Page-specific extractors vary between products. The publisher advertises 1,000+ sites. ReelCatch does not have a validated equivalent site catalog. |
| VOD and live | Direct files, HLS, static MP4 DASH, selectable quality with source-based size estimates, separate A/V merge, and rolling HLS recording with a timer or manual finish. | Dynamic DASH, multi-period DASH, and HLS feeds containing only partial segments are outstanding formats. |
| Audio and formats | MP3 at 128, 192 or 320 kbps, M4A, optional title and cover art, MP4/MKV/WebM export, browser transcoding, named highlights and preferred audio languages. | Encoding support varies by browser and hardware. Each audio-only export contains one selected soundtrack. |
| Captions | Detect eligible HTML/HLS/DASH text tracks, choose a language, embed WebVTT, or export SRT/VTT separately. | Burned-in, image-only, and live captions need a different capture path. Embedded WebVTT playback varies by player. |
| Queue and history | YouTube, M3U and PLS playlist selection, per-video source lookup, saved-file checks, adjustable concurrency, expired-link recovery, opt-in VOD restart recovery, pause, retry, progress, notifications and searchable history. | YouTube videos with player-only media can use opt-in, real-time WebM recording at the player's resolution. Other sites need the original video tab for link renewal. Reusing segments from a changed link requires a matching strong validator from the server. |
| Display recording and diagnostics | Choose a tab or window in the browser, preview shared audio availability, and record to a local file. Empty media lists show observations from the current page. | Browsers and operating systems offer different capture sources and audio options. |
| Finished-file verification | Check readable media samples, resolution, duration, track presence and declared audio languages. Inspect an original saved directly by the browser through the local file picker. | Checks use the source metadata available for the selected output. |
| Naming and preferences | Rename, Save As, per-site formats/quality/subfolders, filename templates, page text selectors, theme, popup width, text size, sorting, optional history and settings backup. | ReelCatch uses its own JSON settings schema. Video DownloadHelper’s TOML rule files need to be translated into ReelCatch rules. |
| Login and privacy | Native file downloads, anonymous stream fetches, optional exact-origin browser session per site, local processing, and private-window job isolation. | Sources requiring site-specific headers or commercial DRM licenses remain outside coverage. |

The publisher’s store listing describes its general formats, live streams, audio conversion and site coverage. Its Chrome build explicitly excludes YouTube downloading. Basic controls, smart naming and browser-session behavior are documented separately. [https://chromewebstore.google.com/detail/video-download-helper/lmjnegcaeklhafolokijcfjliaokphfk](https://chromewebstore.google.com/detail/video-download-helper/lmjnegcaeklhafolokijcfjliaokphfk) · [https://help.downloadhelper.net/article/4-basic-usage](https://help.downloadhelper.net/article/4-basic-usage) · [https://help.downloadhelper.net/article/15-smartnaming](https://help.downloadhelper.net/article/15-smartnaming) · [https://help.downloadhelper.net/article/21-about-v10](https://help.downloadhelper.net/article/21-about-v10)

## Suggested additions

These additions would extend the current download and recording tools.

| Priority | Suggested feature | What it would do |
| --- | --- | --- |
| 1 | Free-space and variable-bitrate estimates | Compare estimated temporary disk needs with available storage and show a size range for variable-bitrate sources. |
| 2 | Repair gaps in a saved stream | Identify missing intervals and retry individual recoverable segments. |
| 3 | Dynamic and multi-period DASH | Record live DASH and handle on-demand presentations split across periods. |
| 4 | Recurring live recordings | Schedule a start time, maximum duration, and end padding for a chosen stream. Report missed recordings when Brave was closed. |
| 5 | Multiple soundtracks and subtitle languages in one file | Build an archive MKV with selected commentary tracks, original audio, and several subtitle languages. |
| 6 | Bandwidth cap and queue priority | Limit throughput during calls, pause lower-priority items, and move an urgent download to the front. |
| 7 | Local transcription | Generate captions on the device for a video with no supplied text track. Let the user review and correct the transcript. |
| 8 | Episode numbering | Apply a series name and episode numbers to the selected playlist entries. |
| 9 | Chapter export | Save the named highlight markers as chapters in one file. |
