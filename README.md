# ReelCatch Video Downloader for Brave

ReelCatch 2.0 saves direct files, on-demand HLS and DASH, and live HLS. It can extract audio, convert video, clip a time range, and save subtitles. Downloads run locally with no account, watermark added by the extension, or timed quota.

## Install or update

1. Open [brave://extensions/](brave://extensions/) and enable **Developer mode**.
2. For a first install, click **Load unpacked** and select [C:\Users\aswathvanan\brave-video-downloader\extension](C:/Users/aswathvanan/brave-video-downloader/extension).
3. For an existing install, finish or cancel any active transfer before clicking **Reload** on the ReelCatch card. Refresh the video page.

## Work with media

| To | In ReelCatch |
| --- | --- |
| Save a video | Play it on the source page, open ReelCatch and click **Download**. **Alt+Shift+V** opens the popup. **Alt+Shift+D** saves the first detected stream or file using your defaults. |
| Choose quality or soundtrack | Click **Options**. Select an available rendition or audio language. **Settings** can apply a quality ceiling and an ordered list of preferred languages. |
| Export audio, video or a clip | Under **Options → Output format**, select MP3, M4A, MP4, MKV or WebM. Open **Clip a time range** and enter start and end seconds to keep an excerpt. |
| Download captions | In **Options**, select a subtitle track to include in a video, or choose **Save subtitles separately** for a WebVTT or SRT file. Separate subtitles also work with players that don't display embedded WebVTT. |
| Record a live HLS broadcast | Choose **Options → Record live HLS**. Set a duration or click **Finish & save** in Downloads. Recording starts at the newest complete segment. **Cancel** discards the recording. |
| Queue several items | Use **Select** on a video page or **Add links** to paste direct media and playlist URLs, one per line. Set the simultaneous-download limit in **Settings**. |
| Manage a long download | **Downloads** shows segments, bytes, rate, and estimated time remaining when enough data has arrived. **Pause** and **Resume** preserve an on-demand stream while Brave stays open. **Retry** starts a new attempt using the current session’s source. |
| Organize files | Edit the filename in **Options**, enable **Ask where to save**, or use per-site subfolders and filename templates in **Settings**. **More actions** can reopen the source, copy details, open the saved file, or delete it after confirmation. |

Subfolders are relative to Brave’s Downloads directory. A filename template can use a title, site, date, time, format, quality label, or text matched by a site-specific CSS selector. Settings can be exported and imported as JSON.

## Compatibility and local data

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
