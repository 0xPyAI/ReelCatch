export function extensionApi() {
  return globalThis.browser ?? globalThis.chrome;
}

export function openSidePanel(api, windowId) {
  if (api.sidePanel?.open) return api.sidePanel.open({windowId});
  return api.sidebarAction.open();
}

export async function hasOffscreenDocument(api) {
  const contexts = await api.runtime.getContexts({contextTypes:["OFFSCREEN_DOCUMENT"]});
  return contexts.length !== 0;
}
