import {signedResource} from "./catalog.js";

const prefix = "reelcatch-vod-";

async function digest(value) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function removeDirectory(name) {
  const root = await navigator.storage.getDirectory();
  for (let attempt = 0; ; attempt++) {
    try { await root.removeEntry(name, {recursive:true}); return; }
    catch (error) {
      if (error.name === "NotFoundError") return;
      if (error.name !== "NoModificationAllowedError" || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 40 * 2 ** attempt));
    }
  }
}

export async function discardParts(id) {
  if (globalThis.navigator?.storage?.getDirectory) await removeDirectory(prefix + id);
}

export async function pruneParts(activeIds) {
  if (!globalThis.navigator?.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  for await (const name of root.keys()) {
    if (name.startsWith(prefix) && !activeIds.has(name.slice(prefix.length))) await removeDirectory(name);
  }
}

// A finished body and its small index are committed separately. Only indexed bodies can be reused.
export function createCheckpoint(id) {
  let directory, enabled = true;
  const writers = new Set();
  return {
    async stop() { enabled = false; await directory; await Promise.allSettled([...writers].map(stop => stop())); },
    async wrap(fetchMedia, manifest) {
      const scope = await digest(manifest);
      if (!enabled) return fetchMedia;
      directory ??= navigator.storage.getDirectory().then(root => root.getDirectoryHandle(prefix + id, {create:true})).catch(() => null);
      const dir = await directory;
      if (!dir || !enabled) return fetchMedia;
      return async (input, init = {}) => {
        if (!enabled) return fetchMedia(input, init);
        const url = typeof input === "string" ? input : input.url || input.href;
        const range = new Headers(init.headers || input.headers).get("range") || "";
        const [key, reusable] = await Promise.all([
          digest(JSON.stringify([scope, url, range])), digest(JSON.stringify(["validator", signedResource(url) || url, range]))
        ]);
        init.signal?.throwIfAborted();
        async function cached(name) {
          try {
            const index = await (await dir.getFileHandle(name)).getFile();
            const meta = JSON.parse(await index.text());
            const file = await (await dir.getFileHandle(meta.body)).getFile();
            if (file.size > 0 && file.size === meta.size) return {meta, file};
          } catch { /* The part can be new or an earlier write incomplete. */ }
        }
        const asResponse = part => new Response(part.file, {status:part.meta.status, headers:part.meta.headers});
        const exact = await cached(key);
        if (exact) return asResponse(exact);
        // Across changed manifests or signed URLs, the origin must confirm the same bytes.
        const prior = await cached(reusable);
        let res;
        if (prior?.meta.etag) {
          const headers = new Headers(init.headers || input.headers);
          headers.set("If-None-Match", prior.meta.etag);
          res = await fetchMedia(input, {...init, headers, cache:"no-store"});
          if (res.status === 304 && res.headers.get("etag") === prior.meta.etag) return asResponse(prior);
          if (res.status === 304 || res.status === 412) { await res.body?.cancel(); res = null; }
        }
        res ||= await fetchMedia(input, init);
        if (!enabled || ![200,206].includes(res.status) || !res.body) return res;
        const span = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(res.headers.get("content-range") || "");
        if (res.status === 206 && !span) return res;
        const requested = /^bytes=(\d+)-(\d*)$/i.exec(range);
        if (span && requested && (Number(span[1]) !== Number(requested[1]) || requested[2] && Number(span[2]) > Number(requested[2]))) return res;
        const expected = span ? Number(span[2]) - Number(span[1]) + 1
          : res.headers.has("content-length") && !res.headers.has("content-encoding") ? Number(res.headers.get("content-length")) : null;
        const body = "part-" + crypto.randomUUID();
        let sink;
        try { sink = await (await dir.getFileHandle(body, {create:true})).createWritable(); }
        catch { return res; }
        const headers = {};
        for (const name of ["content-type","content-range","accept-ranges"]) {
          if (res.headers.has(name)) headers[name] = res.headers.get(name);
        }
        let size = 0, closed = false;
        const reader = res.body.getReader();
        let finishing;
        const abort = () => { void reader.cancel().catch(() => {}); void finish(false); };
        const stop = () => finish(false);
        function finish(complete) {
          if (!finishing) finishing = commit(complete).finally(() => {
            writers.delete(stop); init.signal?.removeEventListener("abort", abort);
          });
          return finishing;
        }
        async function commit(complete) {
          closed = true;
          let writer;
          try {
            if (!sink || !complete || !enabled || !size || (expected !== null && size !== expected)) throw new Error();
            await sink.close();
            const tag = res.headers.get("etag");
            const etag = /^"[^"]*"$/.test(tag || "") ? tag : undefined;
            const meta = JSON.stringify({body, size, etag, headers:{...headers,"content-length":String(size)}, status:res.status});
            for (const index of etag ? [key,reusable] : [key]) {
              writer = await (await dir.getFileHandle(index, {create:true})).createWritable();
              await writer.write(meta);
              await writer.close();
            }
          } catch {
            await writer?.abort().catch(() => {});
            await sink?.abort().catch(() => {});
            await dir.removeEntry(body).catch(() => {});
          }
        }
        writers.add(stop);
        init.signal?.addEventListener("abort", abort, {once:true});
        if (init.signal?.aborted) abort();
        else if (!enabled) await stop();
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              const {done,value} = await reader.read();
              if (done) { await finish(true); controller.close(); return; }
              size += value.byteLength;
              if (sink && enabled && !closed) try { await sink.write(value); }
              catch { await sink.abort().catch(() => {}); sink = null; }
              controller.enqueue(value);
            } catch (e) { await finish(false); controller.error(e); }
          },
          async cancel(reason) { await reader.cancel(reason).catch(() => {}); await finish(expected !== null && expected === size); }
        }, {highWaterMark:0});
        return new Response(stream, res);
      };
    }
  };
}
