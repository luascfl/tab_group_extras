const browserApi = window.browser || window.chrome;
const COLOR_OPTIONS = [
  "blue",
  "purple",
  "cyan",
  "orange",
  "yellow",
  "pink",
  "green",
  "gray",
  "red"
];
const GROUPING_DEFAULTS = { enableGroupTab: true, placementMode: "after" };

const rowsContainer = document.getElementById("rule-rows");
const addRuleButton = document.getElementById("add-rule");
const saveButton = document.getElementById("save-apply");
const debugConsole = document.getElementById("debug-console");
const enableGroupTabCheckbox = document.getElementById("enable-group-tab");
const placementCard = document.getElementById("placement-card");
const placementRadios = Array.from(document.querySelectorAll('input[name="placement"]'));
const copyNamesButton = document.getElementById("copy-names");
const utilitiesStatus = document.getElementById("utilities-status");

let rules = [];

function writeConsole(message) {
  const lines = Array.isArray(message) ? message : [message];
  if (debugConsole) {
    debugConsole.textContent = lines.join("\n");
    debugConsole.scrollTop = debugConsole.scrollHeight;
  }
}

function sanitizeRules(rawRules) {
  const seen = new Map();
  rawRules.forEach((rule) => {
    const keyword = (rule.keyword || "").trim();
    if (!keyword) {
      return;
    }
    const key = keyword.toLowerCase();
    const candidateColor = (rule.color || "").toLowerCase();
    const colorValue = COLOR_OPTIONS.includes(candidateColor) ? candidateColor : COLOR_OPTIONS[0];
    seen.set(key, { keyword, color: colorValue });
  });
  return Array.from(seen.values());
}

function ensureAtLeastOneRule() {
  if (!rules.length) {
    rules = [{ keyword: "", color: COLOR_OPTIONS[0] }];
  }
}

function renderRows({ focusIndex } = {}) {
  rowsContainer.textContent = "";
  ensureAtLeastOneRule();

  rules.forEach((rule, index) => {
    const row = document.createElement("div");
    row.className = "rule-row";

    const keywordInput = document.createElement("input");
    keywordInput.type = "text";
    keywordInput.placeholder = "Keyword";
    keywordInput.value = rule.keyword;
    keywordInput.className = "keyword-input";
    keywordInput.addEventListener("input", (event) => {
      rules[index].keyword = event.target.value;
    });

    const colorSelect = document.createElement("select");
    colorSelect.className = "color-select";
    COLOR_OPTIONS.forEach((colorName) => {
      const option = document.createElement("option");
      option.value = colorName;
      option.textContent = colorName.charAt(0).toUpperCase() + colorName.slice(1);
      colorSelect.appendChild(option);
    });
    const initialColor = COLOR_OPTIONS.includes(rule.color) ? rule.color : COLOR_OPTIONS[0];
    colorSelect.value = initialColor;
    rules[index].color = initialColor;
    colorSelect.addEventListener("change", (event) => {
      rules[index].color = event.target.value;
    });

    const removeButton = document.createElement("button");
    removeButton.className = "remove-button";
    removeButton.type = "button";
    removeButton.textContent = "Remove";
    removeButton.disabled = rules.length === 1;
    removeButton.addEventListener("click", () => {
      if (rules.length === 1) {
        rules[0] = { keyword: "", color: COLOR_OPTIONS[0] };
      } else {
        rules.splice(index, 1);
      }
      renderRows({ focusIndex: Math.max(0, index - 1) });
    });

    row.appendChild(keywordInput);
    row.appendChild(colorSelect);
    row.appendChild(removeButton);
    rowsContainer.appendChild(row);

    if (focusIndex === index) {
      setTimeout(() => keywordInput.focus(), 0);
    }
  });
}

async function loadRules() {
  try {
    const { keywordColors = [] } = await browserApi.storage.local.get("keywordColors");
    const prepared = Array.isArray(keywordColors)
      ? keywordColors.map((rule) => ({
          keyword: typeof rule.keyword === "string" ? rule.keyword : "",
          color: typeof rule.color === "string" ? rule.color.toLowerCase() : COLOR_OPTIONS[0]
        }))
      : [];
    rules = sanitizeRules(prepared);
  } catch (error) {
    rules = [{ keyword: "", color: COLOR_OPTIONS[0] }];
  }
  ensureAtLeastOneRule();
  renderRows();
}

async function persistRules() {
  const normalized = sanitizeRules(rules);
  if (browserApi.storage && browserApi.storage.local && typeof browserApi.storage.local.set === "function") {
    await browserApi.storage.local.set({ keywordColors: normalized });
  }
  rules = normalized.length ? normalized : [{ keyword: "", color: COLOR_OPTIONS[0] }];
  renderRows();
  return normalized;
}

function formatRefreshResponse(response) {
  if (!response) {
    return ["No response received from the background process."];
  }
  const { results = [], totalGroups = 0, matchedGroups = 0, timestamp } = response;
  const lines = [];
  const timeString = timestamp ? new Date(timestamp).toLocaleString() : new Date().toLocaleString();
  lines.push(`Update: ${timeString}`);
  lines.push(`Groups found: ${totalGroups} | Groups with matches: ${matchedGroups}`);

  if (!results.length) {
    lines.push("No tab groups available right now.");
    return lines;
  }

  results.forEach((result) => {
    const title = result.title ? result.title : "(untitled)";
    const status = result.status || "unknown";
    let detail = `[${status}] ${title}`;
    if (result.matchedKeyword) {
      detail += ` ← "${result.matchedKeyword}" → ${result.colorApplied}`;
    }
    if (result.previousColor) {
      detail += ` | previous color: ${result.previousColor}`;
    }
    if (result.error) {
      detail += ` | error: ${result.error}`;
    }
    lines.push(detail);
  });

  return lines;
}

addRuleButton.addEventListener("click", () => {
  rules.push({ keyword: "", color: COLOR_OPTIONS[0] });
  renderRows({ focusIndex: rules.length - 1 });
});

async function saveAndApply() {
  writeConsole(["Saving rules and applying colors..."]);
  try {
    await persistRules();
    if (!browserApi.runtime || typeof browserApi.runtime.sendMessage !== "function") {
      writeConsole([
        "Rules saved.",
        "Unable to apply colors automatically (runtime messaging unavailable)."
      ]);
      return;
    }
    const response = await browserApi.runtime.sendMessage({ type: "refresh-colors" });
    writeConsole(formatRefreshResponse(response));
  } catch (error) {
    writeConsole(["Failed to save rules or apply colors.", String(error)]);
  }
}

saveButton.addEventListener("click", () => {
  saveAndApply();
});

function normalizePlacement(value) {
  return ["after", "first", "last"].includes(value)
    ? value
    : GROUPING_DEFAULTS.placementMode;
}

function togglePlacementCard(enabled) {
  if (placementCard) {
    placementCard.classList.toggle("disabled", !enabled);
  }
  placementRadios.forEach((radio) => {
    radio.disabled = !enabled;
  });
}

async function loadGroupingPrefs() {
  if (!browserApi.storage) {
    return;
  }
  const storageArea = browserApi.storage.sync || browserApi.storage.local;
  const stored = await storageArea.get(GROUPING_DEFAULTS).catch(() => GROUPING_DEFAULTS);
  const enabled = typeof stored.enableGroupTab === "boolean"
    ? stored.enableGroupTab
    : GROUPING_DEFAULTS.enableGroupTab;
  const placement = normalizePlacement(stored.placementMode);

  enableGroupTabCheckbox.checked = enabled;
  togglePlacementCard(enabled);
  placementRadios.forEach((radio) => {
    radio.checked = radio.value === placement;
  });
}

async function persistGroupingPrefs(diff) {
  if (!browserApi.storage) {
    return;
  }
  const storageArea = browserApi.storage.sync || browserApi.storage.local;
  await storageArea.set(diff).catch(() => {});
}

enableGroupTabCheckbox.addEventListener("change", async () => {
  const enabled = enableGroupTabCheckbox.checked;
  togglePlacementCard(enabled);
  try {
    await persistGroupingPrefs({ enableGroupTab: enabled });
  } catch (error) {
    console.error("Failed to save enableGroupTab preference", error);
  }
});

placementRadios.forEach((radio) =>
  radio.addEventListener("change", async () => {
    if (!radio.checked) {
      return;
    }
    try {
      await persistGroupingPrefs({ placementMode: radio.value });
    } catch (error) {
      // ignore
    }
  })
);

async function copyTabGroupNames() {
  if (!browserApi.runtime || typeof browserApi.runtime.sendMessage !== "function") {
    utilitiesStatus.textContent = "Extension messaging is unavailable.";
    return;
  }

  utilitiesStatus.textContent = "Copying tab group names...";
  try {
    const result = await browserApi.runtime.sendMessage({ type: "copy-tab-group-names" });
    utilitiesStatus.textContent = (result && result.message) || "Done.";
  } catch (error) {
    utilitiesStatus.textContent = "Failed to copy tab group names.";
  }
}

copyNamesButton.addEventListener("click", () => {
  copyTabGroupNames();
});

writeConsole([
  "Ready to apply group colors.",
  "Configure the rules below and use the button to save and update."
]);

loadRules().catch(() => {
  rules = [{ keyword: "", color: COLOR_OPTIONS[0] }];
  renderRows();
  writeConsole(["Failed to load saved rules."]);
});

loadGroupingPrefs().catch(() => {
  enableGroupTabCheckbox.checked = GROUPING_DEFAULTS.enableGroupTab;
  togglePlacementCard(GROUPING_DEFAULTS.enableGroupTab);
});
