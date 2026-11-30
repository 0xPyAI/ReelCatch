# ReelCatch Video Downloader for Brave

ReelCatch 2.2 is free for everyone. Every download, preview, recording, conversion and subtitle feature runs locally and is available without an account or subscription. There is no download allowance, cooldown or fixed batch size.

## Install or update

1. Open [brave://extensions/](brave://extensions/) and enable **Developer mode**.
2. For a first install, click **Load unpacked** and select [C:\Users\aswathvanan\brave-video-downloader\extension](C:/Users/aswathvanan/brave-video-downloader/extension).
3. For an existing install, finish or cancel any active transfer before clicking **Reload** on the ReelCatch card. Refresh the video page.

## Work with media

| To | In ReelCatch |
| --- | --- |
| Save a video | Play it on the source page, open ReelCatch and click **Download**. **Alt+Shift+V** opens the popup. **Alt+Shift+D** saves the first detected stream or file using your defaults. |
| Preview a source | Hover over a video thumbnail for a muted preview. Move away to stop, or click to keep it playing. Touch and keyboard users can press the play button. Choose **··· → Open player** for a larger preview. On supported YouTube watch pages the thumbnail can show frames from the page player. |
| Choose quality or soundtrack | Open the dropdown beside **Download** for video qualities, available audio renditions, or an audio-only M4A or MP3. **Download selected** keeps each card’s choice. **Automatic** follows your preferences. The dropdown includes full-length file sizes when available. A `~` marks an estimate based on duration and bitrate, declared byte ranges or a sample segment’s reported size. YouTube and X encodings share one card, as do renditions explicitly linked by a detected HLS or supported DASH manifest. Choose **···** for soundtrack language, subtitles and other options. |
| Export audio or video | Choose MP3 at 128, 192 or 320 kbps in the quality dropdown. Under **···**, MP3 and M4A can embed a title and available JPEG or PNG cover art. Video outputs include MP4, MKV and WebM. |
| Save highlights | Choose **··· → Open player → Highlights**. Mark a start and an end during playback, give the clip a name, and click **Add highlight**. **Download highlights** queues each marked range as its own file. You can also enter exact seconds under **Clip a time range**. |
| Test a media link | Choose **··· → Check link**. ReelCatch reads the selected playlist and samples its first media data. If a check fails, **Rescan & recheck** looks for a refreshed link and keeps the chosen quality when it is still available. |
| Download captions | In **Options**, select a subtitle track to include in a video, or choose **Save subtitles separately** for a WebVTT or SRT file. Separate subtitles also work with players that don't display embedded WebVTT. |
| Record a live HLS broadcast | Choose **Options → Record live HLS**. Set a duration or click **Finish & save** in Downloads. Recording starts at the newest complete segment. **Cancel** discards the recording. |
| Queue several items | Use **Select** on a video page or **Add links** to paste direct media and playlist URLs separated by new lines or commas. Pasting multiple links for the same X video queues it once. Choose how many jobs run at once in **Settings**. The rest wait in the queue. |
| Choose playlist entries | Open **Playlist** for detected media or entries loaded on a YouTube playlist page. You can also import an M3U or PLS URL. Tick individual entries, pick a quality for the batch and leave **Skip entries already saved at this quality** enabled to check local download history. YouTube entries need a media link published by the page. |
| Manage a long download | **Downloads** shows segments, bytes, rate and estimated time remaining. **Pause** and **Resume** control on-demand transfers. To continue after a browser restart, turn on **Settings → Resume unfinished HLS and DASH downloads after a restart** with history enabled before starting the download. |
| Organize files | Edit the filename in **Options**, enable **Ask where to save**, or use per-site subfolders and filename templates in **Settings**. **More actions** can reopen the source, copy details, open the saved file, or delete it after confirmation. |

Subfolders are relative to Brave’s Downloads directory. A filename template can use a title, site, date, time, format, quality label, or text matched by a site-specific CSS selector. Settings can be exported and imported as JSON.

## Compatibility and local data

- The thumbnail can come from a video poster, the image attached to a media link, publisher-supplied metadata, or a frame from the matching video. When artwork is missing, visible video tiles can briefly read the source to draw a still. Generated frames stay in the open panel. Direct, HLS and DASH previews depend on browser codec support and source availability.
- HLS supports finished MPEG-TS and fragmented MP4 playlists, separate audio renditions, byte ranges, and standard AES-128 identity keys delivered by the source. Live recording needs complete segments. DASH supports static, single-period MP4 representations, including separate video and audio.
- Caption sources include HTML text tracks, HLS WebVTT, and supported DASH WebVTT and TTML tracks. Source captions must be available as text. Live captions, image-based subtitles, and closed captions painted into the video are outside the current capture path.
- Container changes copy compatible tracks and use available browser codecs where conversion is needed. MP3 and AAC software encoders ship in the extension. Video transcoding availability depends on Brave and the machine. An existing subtitle inside a source file is preserved by an original-file download. When converting, select an available text track to include it.
- Stream fetches are anonymous by default. An optional site rule uses the regular browser session when the detected media and page share the same HTTPS origin. Other origins stay anonymous. ReelCatch does not read cookies or replay custom authorization headers. Browser cookie policy still applies. DRM license processing is outside the supported formats.
- Source links are session-only by default. Opting into restart recovery keeps the unfinished stream’s source links and completed media parts on this device until the download ends. The saved manifest must still be reachable. ReelCatch reads the current manifest and reuses completed responses for the same manifest, URL and byte range. Live recordings, private windows and history-off jobs use session-only processing.
- History can retain filenames, status and a fingerprint of the chosen output. Brave maintains its own download history. Saved-file detection needs the matching history entry and a file the browser still lists as present.
- Saving, converting and checkpointing large streams needs temporary local disk space. Keep Brave open during live recording. Interrupted output assembly starts again from available media parts when restart recovery is enabled.

The comparison with Video DownloadHelper and the ranked feature suggestions are in [C:\Users\aswathvanan\brave-video-downloader\FEATURES.md](C:/Users/aswathvanan/brave-video-downloader/FEATURES.md).

## Development

The extension folder includes the runtime dependencies. To reproduce the bundled libraries and run the test suite from the project root, use the commands below. FFmpeg and FFprobe enable the media integration tests.

~~~sh
npm ci
npm run vendor
npm test
~~~

The pinned media toolkit and optional software encoders include source references and license notices in [C:\Users\aswathvanan\brave-video-downloader\extension\vendor](C:/Users/aswathvanan/brave-video-downloader/extension/vendor).
