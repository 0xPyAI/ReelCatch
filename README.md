# ReelCatch Video Downloader for Brave

ReelCatch 2.1 is free for everyone. Every download, preview, recording, conversion and subtitle feature runs locally and is available without an account or subscription. There is no download allowance, cooldown or fixed batch size.

## Install or update

1. Open [brave://extensions/](brave://extensions/) and enable **Developer mode**.
2. For a first install, click **Load unpacked** and select [C:\Users\aswathvanan\brave-video-downloader\extension](C:/Users/aswathvanan/brave-video-downloader/extension).
3. For an existing install, finish or cancel any active transfer before clicking **Reload** on the ReelCatch card. Refresh the video page.

## Work with media

| To | In ReelCatch |
| --- | --- |
| Save a video | Play it on the source page, open ReelCatch and click **Download**. **Alt+Shift+V** opens the popup. **Alt+Shift+D** saves the first detected stream or file using your defaults. |
| Preview a source | Hover over a video thumbnail for a muted preview. Move away to stop, or click to keep it playing. Touch and keyboard users can press the play button. Choose **··· → Open player** for a larger preview. On supported YouTube watch pages the thumbnail can show frames from the page player. |
| Choose quality or soundtrack | Open the dropdown beside **Download** for video qualities, available audio renditions, or an audio-only M4A or MP3. **Download selected** keeps each card’s choice. **Automatic** follows your preferences. YouTube and X encodings identified as the same video share one card. Choose **···** for soundtrack language, subtitles and other options. |
| Export audio, video or a clip | Under **Options → Output format**, select MP3, M4A, MP4, MKV or WebM. Open **Clip a time range** and enter start and end seconds to keep an excerpt. |
| Download captions | In **Options**, select a subtitle track to include in a video, or choose **Save subtitles separately** for a WebVTT or SRT file. Separate subtitles also work with players that don't display embedded WebVTT. |
| Record a live HLS broadcast | Choose **Options → Record live HLS**. Set a duration or click **Finish & save** in Downloads. Recording starts at the newest complete segment. **Cancel** discards the recording. |
| Queue several items | Use **Select** on a video page or **Add links** to paste direct media and playlist URLs separated by new lines or commas. Pasting multiple links for the same X video queues it once. Choose how many jobs run at once in **Settings**. The rest wait in the queue. |
| Manage a long download | **Downloads** shows segments, bytes, rate, and estimated time remaining when enough data has arrived. **Pause** and **Resume** preserve an on-demand stream while Brave stays open. **Retry** starts a new attempt using the current session’s source. |
| Organize files | Edit the filename in **Options**, enable **Ask where to save**, or use per-site subfolders and filename templates in **Settings**. **More actions** can reopen the source, copy details, open the saved file, or delete it after confirmation. |

Subfolders are relative to Brave’s Downloads directory. A filename template can use a title, site, date, time, format, quality label, or text matched by a site-specific CSS selector. Settings can be exported and imported as JSON.

## Compatibility and local data

- The thumbnail can come from a video poster, the image attached to a media link, publisher-supplied metadata, or a frame from the matching video. When artwork is missing, visible video tiles can briefly read the source to draw a still. Generated frames stay in the open panel. Direct, HLS and DASH previews depend on browser codec support and source availability.
- HLS supports finished MPEG-TS and fragmented MP4 playlists, separate audio renditions, byte ranges, and standard AES-128 identity keys delivered by the source. Live recording needs complete segments. DASH supports static, single-period MP4 representations, including separate video and audio.
- Caption sources include HTML text tracks, HLS WebVTT, and supported DASH WebVTT and TTML tracks. Source captions must be available as text. Live captions, image-based subtitles, and closed captions painted into the video are outside the current capture path.
- Container changes copy compatible tracks and use available browser codecs where conversion is needed. MP3 and AAC software encoders ship in the extension. Video transcoding availability depends on Brave and the machine. An existing subtitle inside a source file is preserved by an original-file download. When converting, select an available text track to include it.
- Stream fetches are anonymous by default. An optional site rule uses the regular browser session when the detected media and page share the same HTTPS origin. Other origins stay anonymous. ReelCatch does not read cookies or replay custom authorization headers. Browser cookie policy still applies. DRM license processing is outside the supported formats.
- Signed source URLs and retry information stay in browser-session storage. History can persist filenames and status locally or be limited to the current session. Private-window jobs use session storage, are shown in private windows, and do not generate notifications. Brave also maintains its own download history.
- Keep Brave open while assembling, converting, or recording. Closing Brave or reloading the extension ends an active stream job. Saving or converting large streams needs temporary local disk space, which is released after the browser finishes the download.

The comparison with Video DownloadHelper and the ranked feature suggestions are in [C:\Users\aswathvanan\brave-video-downloader\FEATURES.md](C:/Users/aswathvanan/brave-video-downloader/FEATURES.md).

## Development

The extension folder includes the runtime dependencies. To reproduce the bundled libraries and run the test suite from the project root, use the commands below. FFmpeg and FFprobe enable the media integration tests.

~~~sh
npm ci
npm run vendor
npm test
~~~

The pinned media toolkit and optional software encoders include source references and license notices in [C:\Users\aswathvanan\brave-video-downloader\extension\vendor](C:/Users/aswathvanan/brave-video-downloader/extension/vendor).
