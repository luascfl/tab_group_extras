const api = typeof browser !== "undefined" ? browser : chrome;

const AVAILABLE_COLORS = new Set([
  "blue",
  "purple",
  "cyan",
  "orange",
  "yellow",
  "pink",
  "green",
  "gray",
  "red"
]);

const COLOR_CONTEXT_MENU_ID = "refresh-tab-group-colors";
const COPY_CONTEXT_MENU_ID = "copy-tab-group-names";
const TAB_GROUP_ID_NONE = (api.tabGroups && api.tabGroups.TAB_GROUP_ID_NONE) ?? -1;
const GROUPING_DEFAULTS = { enableGroupTab: true, placementMode: "after" };

let keywordMappings = [];
let colorMenuRegistered = false;
let copyMenuRegistered = false;
let enableGroupTab = GROUPING_DEFAULTS.enableGroupTab;
let placementMode = GROUPING_DEFAULTS.placementMode;
let lastActiveTab = null;
const activeHistory = new Map();
let snapshotIntervalId = null;
let tabGroupsAvailable = Boolean(api.tabGroups);
let tabGroupsErrorLogged = false;
let listenersRegistered = false;
let menuClickHandlerRegistered = false;
let copyMenuClickHandlerRegistered = false;

function safeRemoveMenu(menusApi, id) {
  return new Promise((resolve) => {
    try {
      menusApi.remove(id, () => {
        // Read lastError to avoid "unchecked" noise when the item does not exist.
        if (api.runtime && api.runtime.lastError) {
          void api.runtime.lastError;
        }
        resolve();
      });
    } catch (error) {
      resolve();
    }
  });
}

function safeCreateMenu(menusApi, props) {
  return new Promise((resolve) => {
    try {
      menusApi.create(props, () => {
        const lastError = api.runtime && api.runtime.lastError;
        if (lastError && String(lastError.message || lastError || "").includes("duplicate id")) {
          resolve(true);
          return;
        }
        resolve(!lastError);
      });
    } catch (error) {
      resolve(false);
    }
  });
}

function getStorageArea(areaName) {
  if (!api.storage) {
    return null;
  }
  return areaName === "sync" ? api.storage.sync || api.storage.local : api.storage.local;
}

async function safeStorageGet(areaName, keys, defaults = {}) {
  const area = getStorageArea(areaName);
  if (!area || typeof area.get !== "function") {
    return defaults;
  }

  try {
    const result = await area.get(keys);
    return result || defaults;
  } catch (error) {
    // Avoid noisy console spam when the service worker is not running.
    return defaults;
  }
}

function log(...args) {
  console.log("[Tab Group Extras]", ...args);
}

/* ------------------------------------------------------------------------- */
/* Color-coding helpers                                                      */
/* ------------------------------------------------------------------------- */

function toApiColor(color) {
  return color === "gray" ? "grey" : color;
}

function fromApiColor(apiColor) {
  if (!apiColor) {
    return null;
  }
  return apiColor === "grey" ? "gray" : apiColor;
}

function normalizeEntries(entries = []) {
  const seen = new Map();
  entries.forEach((entry) => {
    if (!entry) {
      return;
    }
    const rawKeyword = String(entry.keyword || "").trim();
    const color = String(entry.color || "").toLowerCase();
    if (!rawKeyword || !AVAILABLE_COLORS.has(color)) {
      return;
    }
    const mapping = {
      keyword: rawKeyword,
      keywordLower: rawKeyword.toLowerCase(),
      color
    };
    // Later entries overwrite earlier ones with the same keyword (case-insensitive).
    seen.set(mapping.keywordLower, mapping);
  });
  return Array.from(seen.values());
}

async function loadMappings() {
  const { keywordColors = [] } = await safeStorageGet("local", "keywordColors", {
    keywordColors: []
  });
  keywordMappings = normalizeEntries(keywordColors);
}

function findMatchForTitle(title) {
  if (!title) {
    return null;
  }
  const groupTitleLower = title.toLowerCase();
  for (const mapping of keywordMappings) {
    if (groupTitleLower.includes(mapping.keywordLower)) {
      return { keyword: mapping.keyword, color: mapping.color };
    }
  }
  return null;
}

async function applyColorToGroup(group) {
  if (!tabGroupsAvailable || !api.tabGroups || typeof api.tabGroups.update !== "function") {
    return {
      id: group && group.id,
      title: group && group.title,
      previousColor: null,
      matchedKeyword: null,
      colorApplied: null,
      status: "unsupported"
    };
  }

  const title = group.title || "";
  const match = findMatchForTitle(title);
  const previousColor = fromApiColor(group.color);

  if (!match) {
    return {
      id: group.id,
      title,
      previousColor,
      matchedKeyword: null,
      colorApplied: null,
      status: "no-match"
    };
  }

  const targetApiColor = toApiColor(match.color);
  const currentApiColor = group.color || null;

  if (currentApiColor === targetApiColor) {
    return {
      id: group.id,
      title,
      previousColor,
      matchedKeyword: match.keyword,
      colorApplied: match.color,
      status: "unchanged"
    };
  }

  try {
    log("Updating group", group.id, `"${title}"`, "to", targetApiColor);
    await api.tabGroups.update(group.id, { color: targetApiColor });
    return {
      id: group.id,
      title,
      previousColor,
      matchedKeyword: match.keyword,
      colorApplied: match.color,
      status: "updated"
    };
  } catch (error) {
    console.error(`Failed to update color for group ${group.id}`, error);
    return {
      id: group.id,
      title,
      previousColor,
      matchedKeyword: match.keyword,
      colorApplied: match.color,
      status: "error",
      error: error && (error.message || String(error))
    };
  }
}

async function refreshAllGroups({ collect = false } = {}) {
  const results = [];
  let totalGroups = 0;
  if (!tabGroupsAvailable || !api.tabGroups || typeof api.tabGroups.query !== "function") {
    if (collect) {
      return {
        results,
        totalGroups,
        matchedGroups: 0,
        timestamp: Date.now()
      };
    }
    return undefined;
  }
  try {
    log("Refreshing colors for all groups");
    const groups = await api.tabGroups.query({});
    totalGroups = groups.length;
    for (const group of groups) {
      const result = await applyColorToGroup(group);
      if (collect) {
        results.push(result);
      }
    }
  } catch (error) {
    tabGroupsAvailable = false;
    if (collect) {
      results.push({
        id: null,
        title: "",
        previousColor: null,
        matchedKeyword: null,
        colorApplied: null,
        status: "error",
        error: error && (error.message || String(error))
      });
    }
  }

  if (collect) {
    const matchedGroups = results.filter((item) => item && item.matchedKeyword).length;
    return {
      results,
      totalGroups,
      matchedGroups,
      timestamp: Date.now()
    };
  }

  return undefined;
}

/* ------------------------------------------------------------------------- */
/* Menu helpers                                                              */
/* ------------------------------------------------------------------------- */

async function setupActionMenu() {
  if (colorMenuRegistered) {
    return;
  }
  const menusApi = api.menus || api.contextMenus;
  if (!menusApi) {
    return;
  }

  await safeRemoveMenu(menusApi, COLOR_CONTEXT_MENU_ID);

  const created = await safeCreateMenu(menusApi, {
    id: COLOR_CONTEXT_MENU_ID,
    title: "Update tab group colors",
    contexts: ["action"]
  });
  if (created && !menuClickHandlerRegistered) {
    menusApi.onClicked.addListener((info) => {
      if (info.menuItemId === COLOR_CONTEXT_MENU_ID) {
        refreshAllGroups();
      }
    });
    menuClickHandlerRegistered = true;
  }
  colorMenuRegistered = created;
}

async function setupCopyContextMenu() {
  if (copyMenuRegistered) {
    return;
  }
  const menusApi = api.contextMenus || api.menus;
  if (!menusApi) {
    return;
  }

  await safeRemoveMenu(menusApi, COPY_CONTEXT_MENU_ID);

  const created = await safeCreateMenu(menusApi, {
    id: COPY_CONTEXT_MENU_ID,
    title: "Copy all tab group names",
    contexts: ["all"]
  });
  if (created && !copyMenuClickHandlerRegistered) {
    menusApi.onClicked.addListener((info) => {
      if (info.menuItemId === COPY_CONTEXT_MENU_ID) {
        copyGroupNamesAndNotify(info.tabId);
      }
    });
    copyMenuClickHandlerRegistered = true;
  }
  copyMenuRegistered = created;
}

/* ------------------------------------------------------------------------- */
/* Copy tab group names                                                      */
/* ------------------------------------------------------------------------- */

async function collectTabGroupNames() {
  if (api.tabGroups && typeof api.tabGroups.query === "function") {
    const groups = await api.tabGroups.query({});
    return Array.from(
      new Set(
        groups
          .map((group) => (group && typeof group.title === "string" ? group.title.trim() : ""))
          .filter((title) => title.length)
      )
    );
  }

  // Fallback for browsers exposing group information only via tabs.
  const tabs = await api.tabs.query({});
  const groupIds = new Set();

  for (const tab of tabs) {
    if (typeof tab.groupId === "number" && tab.groupId >= 0) {
      groupIds.add(tab.groupId);
    }
  }

  if (!groupIds.size || !api.tabGroups || typeof api.tabGroups.get !== "function") {
    return [];
  }

  const names = [];

  for (const groupId of groupIds) {
    try {
      const group = await api.tabGroups.get(groupId);
      if (group && typeof group.title === "string") {
        const title = group.title.trim();
        if (title.length && !names.includes(title)) {
          names.push(title);
        }
      }
    } catch (error) {
      // Ignore groups we cannot resolve.
      console.warn(`Unable to resolve tab group ${groupId}:`, error);
    }
  }

  return names;
}

async function resolveTargetTabId(fallbackTabId) {
  const isTabUsable = (tab) => {
    if (!tab || typeof tab.id !== "number") {
      return false;
    }
    const url = tab.url || "";
    return (
      url &&
      !url.startsWith("chrome://") &&
      !url.startsWith("edge://") &&
      !url.startsWith("about:")
    );
  };

  if (typeof fallbackTabId === "number") {
    try {
      const tab = await api.tabs.get(fallbackTabId);
      if (isTabUsable(tab)) {
        return tab.id;
      }
    } catch (error) {
      // ignore and fall through to another tab.
    }
  }

  const [activeTab] = await api.tabs.query({
    active: true,
    lastFocusedWindow: true
  });
  if (isTabUsable(activeTab)) {
    return activeTab.id;
  }

  const [firstGoodTab] = await api.tabs.query({
    windowId: activeTab && activeTab.windowId ? activeTab.windowId : api.windows.WINDOW_ID_CURRENT,
    status: "complete"
  });
  if (isTabUsable(firstGoodTab)) {
    return firstGoodTab.id;
  }

  const [anyGoodTab] = await api.tabs.query({ status: "complete" });
  if (isTabUsable(anyGoodTab)) {
    return anyGoodTab.id;
  }

  return null;
}

async function copyToClipboard(text, tabId) {
  const targetTabId = await resolveTargetTabId(tabId);
  if (!targetTabId) {
    throw new Error("No normal tab available for clipboard copy (avoid chrome:// or extension pages).");
  }
  if (!api.scripting || typeof api.scripting.executeScript !== "function") {
    throw new Error("Scripting API unavailable for clipboard copy.");
  }

  try {
    const [{ result } = {}] = await api.scripting.executeScript({
      target: { tabId: targetTabId },
      args: [text],
      func: (payload) => {
        const toCopy = payload && payload.endsWith("\n") ? payload : `${payload || ""}\n`;

        const copyWithExecCommand = () => {
          const textarea = document.createElement("textarea");
          textarea.value = toCopy;
          textarea.setAttribute("readonly", "");
          textarea.style.position = "absolute";
          textarea.style.left = "-9999px";
          document.body.appendChild(textarea);
          textarea.select();
          textarea.setSelectionRange(0, toCopy.length);
          const ok = document.execCommand("copy");
          document.body.removeChild(textarea);
          if (!ok) {
            throw new Error("execCommand failed");
          }
          return "execCommand";
        };

        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          return navigator.clipboard
            .writeText(toCopy)
            .then(() => "clipboard-api")
            .catch(() => copyWithExecCommand());
        }

        return copyWithExecCommand();
      }
    });

    if (!result) {
      throw new Error("Injected script returned no result.");
    }
  } catch (error) {
    throw new Error(
      error && error.message
        ? error.message
        : "Unable to copy to clipboard (script could not run)."
    );
  }
}

function notify(message, type = "basic") {
  if (!api.notifications || typeof api.notifications.create !== "function") {
    console.log("[Tab Group Extras]", message);
    return;
  }

  const options = {
    type,
    title: "Tab Group Extras",
    message
  };

  if (api.runtime && typeof api.runtime.getURL === "function") {
    options.iconUrl = api.runtime.getURL("icons/icon-128.png");
  }

  api.notifications.create(options);
}

async function copyGroupNamesAndNotify(targetTabId) {
  try {
    const names = await collectTabGroupNames();

    if (!names.length) {
      notify("No tab groups with titles were found.", "basic");
      return { success: false, message: "No tab groups found." };
    }

    const payload = names.join("\n");
    await copyToClipboard(payload, targetTabId);
    const suffix = names.length > 1 ? "s" : "";
    const message = `Copied ${names.length} tab group name${suffix}.`;
    notify(message, "basic");
    return { success: true, message, count: names.length };
  } catch (error) {
    const message =
      error && error.message ? error.message : "Failed to copy tab group names.";
    notify(message, "basic");
    return { success: false, message };
  }
}

/* ------------------------------------------------------------------------- */
/* Keyboard shortcuts: create/rename tab groups                              */
/* ------------------------------------------------------------------------- */

async function createGroupForActiveTab() {
  if (!tabGroupsAvailable || !api.tabGroups || !api.tabs.group) {
    console.warn("The tabGroups API is not available in this version of Firefox.");
    return;
  }

  log("[command] create-active-tab-group");

  const highlightedTabs = await api.tabs.query({
    currentWindow: true,
    highlighted: true
  });
  const [activeTab] = await api.tabs.query({
    active: true,
    currentWindow: true
  });

  const tabsToGroup =
    highlightedTabs.length > 0
      ? highlightedTabs
      : [activeTab].filter(Boolean);

  if (!tabsToGroup.length) {
    console.warn("No active tab found.");
    return;
  }

  const targetTab = activeTab || tabsToGroup[0];

  const tabIds = Array.from(
    new Set(
      tabsToGroup
        .map((tab) => tab.id)
        .filter((id) => typeof id === "number")
    )
  );

  if (!tabIds.length) {
    console.warn("Could not determine the tab IDs for the selection.");
    return;
  }

  try {
    // Remove each tab from existing groups before creating the new one.
    if (typeof api.tabs.ungroup === "function") {
      const groupedTabIds = tabsToGroup
        .filter((tab) => typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE)
        .map((tab) => tab.id);

      if (groupedTabIds.length) {
        await api.tabs.ungroup(groupedTabIds);
      }
    }

    const groupId = await api.tabs.group({
      tabIds,
      createProperties: {
        windowId: targetTab.windowId
      }
    });

    const newTitle = getBestTabTitle(targetTab);
    await api.tabGroups.update(groupId, {
      title: newTitle,
      color: "blue"
    });
    log("Group created from Alt+G", groupId, "→", newTitle);
  } catch (error) {
    console.error("Could not create the tab group:", error);
  }
}

function getBestTabTitle(tab) {
  const title = (tab && typeof tab.title === "string" ? tab.title.trim() : "") || "";
  if (title) {
    return title;
  }

  const url = (tab && typeof tab.url === "string" ? tab.url.trim() : "") || "";
  try {
    const parsed = new URL(url);
    if (parsed.hostname) {
      return parsed.hostname;
    }
  } catch (error) {
    // ignore invalid url
  }
  return "New group";
}

async function renameCurrentTabGroup() {
  if (!tabGroupsAvailable || !api.tabGroups || !api.tabGroups.update) {
    console.warn("The tabGroups API is not available in this version of Firefox.");
    return;
  }

  const [activeTab] = await api.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!activeTab) {
    console.warn("No active tab found to rename its group.");
    return;
  }

  const groupId = activeTab.groupId;

  if (typeof groupId !== "number" || groupId === TAB_GROUP_ID_NONE) {
    console.warn("The active tab is not in a group to rename.");
    return;
  }

  let currentTitle = activeTab.title || "";

  if (typeof api.tabGroups.get === "function") {
    try {
      const groupInfo = await api.tabGroups.get(groupId);
      if (!currentTitle && groupInfo && typeof groupInfo.title === "string") {
        currentTitle = groupInfo.title;
      }
    } catch (error) {
      console.warn("Could not retrieve the current group title.", error);
    }
  }

  const userInput = await openRenamePrompt({
    groupId,
    currentTitle
  });

  if (!userInput) {
    return;
  }

  try {
    await api.tabGroups.update(groupId, {
      title: userInput
    });
  } catch (error) {
    console.error("Could not rename the tab group:", error);
  }
}

const renameRequests = new Map();
const windowRequestMap = new Map();
let renameRequestCounter = 0;

async function openRenamePrompt({ groupId, currentTitle }) {
  const requestId = `rename-${Date.now()}-${renameRequestCounter++}`;

  const url = new URL(api.runtime.getURL("rename.html"));
  url.searchParams.set("requestId", requestId);
  url.searchParams.set("title", currentTitle || "");

  return new Promise((resolve) => {
    renameRequests.set(requestId, resolve);

    api.windows
      .create({
        url: url.toString(),
        type: "popup",
        width: 360,
        height: 200
      })
      .then((win) => {
        if (win && typeof win.id === "number") {
          windowRequestMap.set(win.id, requestId);
        }
      })
      .catch((error) => {
        console.error("Could not open the rename popup:", error);
        renameRequests.delete(requestId);
        resolve(null);
      });
  });
}

api.runtime.onMessage.addListener((message, sender) => {
  if (
    message &&
    message.type === "rename-current-tab-group-response" &&
    typeof message.requestId === "string"
  ) {
    const resolveRequest = renameRequests.get(message.requestId);
    if (!resolveRequest) {
      return;
    }

    renameRequests.delete(message.requestId);

    if (sender && sender.tab && typeof sender.tab.windowId === "number") {
      windowRequestMap.delete(sender.tab.windowId);
      api.windows
        .remove(sender.tab.windowId)
        .catch(() => {
          // Window may already be closed.
        });
    }

    const trimmedTitle = typeof message.title === "string" ? message.title.trim() : "";

    if (!trimmedTitle) {
      resolveRequest(null);
      return;
    }

    resolveRequest(trimmedTitle);
  }
});

api.windows.onRemoved.addListener((windowId) => {
  const requestId = windowRequestMap.get(windowId);
  if (!requestId) {
    return;
  }

  windowRequestMap.delete(windowId);
  const resolveRequest = renameRequests.get(requestId);
  if (!resolveRequest) {
    return;
  }

  renameRequests.delete(requestId);
  resolveRequest(null);
});

/* ------------------------------------------------------------------------- */
/* New tabs stay in the same group                                           */
/* ------------------------------------------------------------------------- */

function normalizePlacement(value) {
  return ["after", "first", "last"].includes(value) ? value : GROUPING_DEFAULTS.placementMode;
}

async function loadGroupingPrefs() {
  const stored = await safeStorageGet("sync", GROUPING_DEFAULTS, GROUPING_DEFAULTS);
  enableGroupTab = Boolean(stored.enableGroupTab);
  placementMode = normalizePlacement(stored.placementMode);
}

function safeStorageSet(areaName, payload) {
  const area = getStorageArea(areaName);
  if (!area || typeof area.set !== "function") {
    return Promise.resolve();
  }
  try {
    const maybePromise = area.set(payload);
    if (maybePromise && typeof maybePromise.then === "function") {
      return maybePromise.catch(() => {});
    }
  } catch (error) {
    // Ignore; best-effort write.
  }
  return Promise.resolve();
}

function handleSyncChanges(changes, areaName) {
  if (areaName !== "sync") {
    return;
  }
  if (changes.enableGroupTab) {
    enableGroupTab = Boolean(changes.enableGroupTab.newValue);
  }
  if (changes.placementMode) {
    placementMode = normalizePlacement(changes.placementMode.newValue);
  }
}

function refreshSnapshot() {
  api.tabs
    .query({ active: true, lastFocusedWindow: true })
    .then((tabs) => {
      if (tabs[0]) {
        lastActiveTab = tabs[0];
      }
    })
    .catch(() => {});
}

function trackActiveTab(tab) {
  if (!tab || typeof tab.windowId !== "number") {
    return;
  }
  const arr = activeHistory.get(tab.windowId) || [];
  if (arr[0] && arr[0].id !== tab.id) {
    arr.unshift(tab);
  } else {
    arr[0] = tab;
  }
  activeHistory.set(tab.windowId, arr.slice(0, 2));
  lastActiveTab = tab;
}

api.tabs.onActivated.addListener(({ tabId, windowId }) => {
  api.tabs
    .get(tabId)
    .then((tab) => trackActiveTab(tab))
    .catch(() => {});
});
api.windows.onFocusChanged.addListener(refreshSnapshot);

async function handleTabCreated(newTab) {
  if (!enableGroupTab) {
    return;
  }
  if (!tabGroupsAvailable || !api.tabGroups || typeof api.tabs.group !== "function") {
    return;
  }

  let source = lastActiveTab;

  if (newTab.active && source && source.id === newTab.id) {
    source = null;
  }

  if (!source) {
    const history = activeHistory.get(newTab.windowId) || [];
    source = newTab.active ? history[1] : history[0];
  }

  if (!source) {
    return;
  }

  await groupTabIntoExistingGroup(newTab, source);
}

async function groupTabIntoExistingGroup(newTab, source) {
  try {
    if (!source || source.groupId === TAB_GROUP_ID_NONE || newTab.windowId !== source.windowId) {
      return;
    }

    await api.tabs.group({ groupId: source.groupId, tabIds: [newTab.id] });

    let insertIndex = source.index + 1;
    let shouldMove = placementMode !== "last";

    if (placementMode === "first") {
      const groupTabs = await api.tabs.query({
        groupId: source.groupId,
        windowId: source.windowId
      });
      const otherIndexes = groupTabs
        .filter((tab) => tab.id !== newTab.id)
        .map((tab) => tab.index);
      insertIndex = otherIndexes.length ? Math.min(...otherIndexes) : 0;
    } else if (placementMode === "last") {
      shouldMove = false;
    }

    if (shouldMove) {
      const all = await api.tabs.query({ windowId: newTab.windowId });
      insertIndex = Math.max(0, Math.min(insertIndex, all.length));
      await api.tabs.move(newTab.id, { index: insertIndex });
    }
  } catch (error) {
    console.warn("Grouping error", error && error.message ? error.message : error);
  }
}

/* ------------------------------------------------------------------------- */
/* Initialization and listeners                                             */
/* ------------------------------------------------------------------------- */

function registerListeners() {
  if (listenersRegistered) {
    return;
  }
  listenersRegistered = true;

  if (api.tabGroups) {
    api.tabGroups.onCreated.addListener(applyColorToGroup);
    api.tabGroups.onUpdated.addListener(applyColorToGroup);
  }

  if (api.storage && api.storage.onChanged) {
    api.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && changes.keywordColors) {
        keywordMappings = normalizeEntries(changes.keywordColors.newValue || []);
        refreshAllGroups();
      }
      handleSyncChanges(changes, areaName);
    });
  }

  if (api.commands && api.commands.onCommand) {
    api.commands.onCommand.addListener((command) => {
      if (command === "create-active-tab-group") {
        createGroupForActiveTab();
      } else if (command === "rename-current-tab-group") {
        renameCurrentTabGroup();
      }
    });
  }

  if (api.tabs && api.tabs.onCreated) {
    api.tabs.onCreated.addListener(handleTabCreated);
  }

  if (api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((message) => {
      if (!message || !message.type) {
        return undefined;
      }
      if (message.type === "refresh-colors") {
        return refreshAllGroups({ collect: true });
      }
      if (message.type === "copy-tab-group-names") {
        return copyGroupNamesAndNotify();
      }
      return undefined;
    });
  }

  if (api.runtime && api.runtime.onInstalled) {
    api.runtime.onInstalled.addListener(() => {
      setupActionMenu();
      setupCopyContextMenu();
    });
  }
}

async function init() {
  // Register listeners immediately so messages are handled even while init awaits.
  registerListeners();

  if (!api.tabGroups) {
    console.warn("tabGroups API not available in this version of Firefox.");
  }

  await Promise.all([loadMappings(), loadGroupingPrefs()]);
  await refreshAllGroups();
  await setupActionMenu();
  await setupCopyContextMenu();

  refreshSnapshot();
  if (snapshotIntervalId) {
    clearInterval(snapshotIntervalId);
  }
  snapshotIntervalId = setInterval(refreshSnapshot, 5000);
}

init();
