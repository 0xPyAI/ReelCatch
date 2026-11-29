# ReelCatch Video Downloader

ReelCatch is a local Brave extension inspired by Video Download Helper. The toolbar popup and side panel show media found in the current tab.

## Install in Brave

1. Open [brave://extensions/](brave://extensions/) and enable **Developer mode**.
2. Click **Load unpacked** and select [C:\Users\aswathvanan\brave-video-downloader\extension](C:/Users/aswathvanan/brave-video-downloader/extension). Select the folder that contains the manifest.
3. Open a video page, start playback, then click **ReelCatch** in the extensions menu. You can also open it with **Alt+Shift+V**.

After updating this folder, click **Reload** on the ReelCatch card in Brave and refresh the video page.

## Save a video

Direct files such as MP4 and WebM use Brave's download manager. For HLS or DASH, click **Download MP4** to save the highest available quality, or click **Choose quality** first. For HLS that offers a master playlist and separate audio and video playlists, select the master to include its default soundtrack. **Downloads** shows progress, cancellation, and the saved file's location.

For streams, **Reading playlist** identifies the source, **Downloading segments** shows how many parts and bytes have arrived, and **Writing MP4** finishes the local file. **Saving to Downloads** means Brave is transferring the finished file to your downloads folder. The popup can close while this runs.

ReelCatch supports finished HLS playlists with MPEG-TS or fragmented MP4 segments, including standard AES-128 when the playlist supplies an accessible identity key. It also supports static, single-period DASH with MP4 tracks and separate audio. Stream requests use the URLs supplied by the player. Streams requiring DRM licenses, private request headers or login cookies, and ongoing live broadcasts are outside its supported formats. Site-specific extractors and transcoding are outside this version's scope.

Stream processing runs on your device. Keep Brave open until saving finishes. The browser uses temporary disk space to assemble MP4s and releases it after the download. Detected media URLs stay in browser-session storage. Recent download names and statuses are kept locally.

## Development

The unpacked extension includes its media library and runs directly from the extension folder. To refresh the bundled dependency, run these commands from the project root.

~~~sh
npm ci
npm run vendor
npm test
~~~

The bundled, unmodified Mediabunny 1.66.5 library is distributed under MPL-2.0. The extension includes the license in its vendor directory. The corresponding source is available at [https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz).
