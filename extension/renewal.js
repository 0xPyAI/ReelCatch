import {downloadSource, signedResource} from "./catalog.js";

const sameResource = (a, b) => a === b || !!signedResource(a) && signedResource(a) === signedResource(b);

export function renewedRecipe(recipe, catalog, choice, observed = new Set()) {
  const old = recipe.item;
  let card = catalog.byId.get(recipe.cardId) || catalog.items.find(item => old.pornhubId && item.pornhubId === old.pornhubId)
    || catalog.items.find(item => sameResource(old.url, item.url));
  if (!recipe.routeId && (!card || card.url === old.url)) {
    const visible = catalog.items.find(item => observed.has(item.url) && item.url !== old.url && sameResource(item.url, old.url));
    if (visible) card = visible;
  }
  if (!card) throw new Error("The original video is no longer on the page.");
  let item = card;
  if (old.youtubeExact) {
    item = downloadSource(card, {...recipe.options, choice:"youtube-hls/" + old.youtubeExact.height}).item;
  } else if (recipe.routeId) {
    const rendition = card.renditions?.find(r => r.id === recipe.routeId || sameResource(old.url, r.url));
    if (!rendition) throw new Error("The original rendition is no longer on the page.");
    item = downloadSource(card, {...recipe.options, choice:"observed/" + rendition.id}).item;
  } else if (!sameResource(old.url, item.url) && !(card.instagramId || card.youtubeId ||
      (old.pornhubId && old.pornhubId === card.pornhubId) || card.id.startsWith("x-hls/"))) {
    throw new Error("The refreshed link belongs to a different source.");
  }
  if (old.kind !== item.kind || (old.height && item.height && old.height !== item.height && item.kind === "file")) {
    throw new Error("The original format or quality is no longer available.");
  }
  if (item.kind === "file" && old.url === item.url) throw new Error("The page hasn’t supplied a new file link yet.");
  const {manifestChildren, renditions, declaredSources, ...fresh} = item;
  return {...recipe, item:fresh, options:{...recipe.options, choice:choice?.id || recipe.options.choice},
    renewed:true, lockedQuality:choice || recipe.lockedQuality};
}
