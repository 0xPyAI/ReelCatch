export async function outputKey(value, legacy = false) {
  const json = JSON.stringify(value, legacy ? (key, v) => ["mp3Kbps","audioTags"].includes(key) ? undefined : v : undefined);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
