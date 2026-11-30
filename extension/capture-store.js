const directoryName = "reelcatch-recordings";
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function directory(create = false) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(directoryName, {create});
}

export async function captureFile(id, create = false) {
  if (!validId.test(id)) throw new Error("Invalid recording identifier.");
  return (await directory(create)).getFileHandle(id, {create});
}

export async function removeCapture(id) {
  if (validId.test(id)) await (await directory()).removeEntry(id);
}

export async function pruneCaptures(keep) {
  const dir = await directory().catch(() => null);
  if (dir) for await (const name of dir.keys()) {
    if (validId.test(name) && !keep.has(name)) await dir.removeEntry(name).catch(() => {});
  }
}
