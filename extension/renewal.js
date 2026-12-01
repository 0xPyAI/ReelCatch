import {downloadSource, signedResource} from "./catalog.js";

const sameResource = (a, b) => a === b || !!signedResource(a) && signedResource(a) === signedResource(b);

export function renewedRecipe(recipe, catalog, choice, observed = new Set()) {
  const old = recipe.item;
  const publisher = ["siteMediaId","vimeoId","pornhubId","instagramId","youtubeId"].find(key => old[key]);
  const owns = candidate => !publisher || candidate?.[publisher] === old[publisher];
  const original = catalog.byId.get(recipe.cardId);
  let card = original && owns(original) ? original : publisher ? catalog.items.find(owns)
    : catalog.items.find(item => sameResource(old.url, item.url));
  if (!recipe.routeId && (!card || card.url === old.url)) {
    const visible = catalog.items.find(item => owns(item) && observed.has(item.url) && item.url !== old.url && sameResource(item.url, old.url));
    if (visible) card = visible;
  }
  if (!card) throw new Error("The original video is no longer on the page.");
  let item = card;
  if (old.youtubeExact) {
    item = downloadSource(card, {...recipe.options, choice:"youtube-hls/" + old.youtubeExact.height}).item;
  } else if (recipe.routeId) {
    const matches = card.renditions?.filter(r => r.kind === old.kind && sameResource(old.url,r.url)) || [];
    const rendition = card.renditions?.find(r => r.id === recipe.routeId) || (matches.length === 1 && matches[0]);
    if (!rendition) throw new Error("The original rendition is no longer on the page.");
    item = downloadSource(card, {...recipe.options, choice:"observed/" + rendition.id}).item;
  } else if (!sameResource(old.url, item.url) && !(publisher || card.id.startsWith("x-hls/"))) {
    throw new Error("The refreshed link belongs to a different source.");
  }
  if (old.kind !== item.kind || (old.height && item.height && old.height !== item.height && item.kind === "file")) {
    throw new Error("The original format or quality is no longer available.");
  }
  if (item.kind === "file" && old.url === item.url) throw new Error("The page hasn’t supplied a new file link yet.");
  const {manifestChildren, renditions, declaredSources, siteInputs, ...fresh} = item;
  return {...recipe, item:fresh, options:{...recipe.options, choice:choice?.id || recipe.options.choice},
    renewed:true, lockedQuality:choice || recipe.lockedQuality};
}
