const recordsEmpty = document.querySelector("#records-empty");
const recordRows = document.querySelector("#record-rows");
const recordHeaders = document.querySelector("#record-headers");
const recordsViewPanel = document.querySelector("#records-view-panel");
const viewTabs = [...document.querySelectorAll(".records-view-tab")];
const historySortControls = document.querySelector("#history-sort-controls");
const historySortSelect = document.querySelector("#history-sort");
const recordsFilterActions = document.querySelector("#records-filter-actions");
const clearFiltersButton = document.querySelector("#clear-filters");
const filterMenu = document.querySelector("#column-filter-menu");
const filterMenuTitle = document.querySelector("#filter-menu-title");
const filterSearch = document.querySelector("#filter-search");
const filterOptionsElement = document.querySelector("#filter-options");
const selectVisibleButton = document.querySelector("#select-visible-values");
const clearVisibleButton = document.querySelector("#clear-visible-values");
const cancelFilterButton = document.querySelector("#cancel-filter");
const applyFilterButton = document.querySelector("#apply-filter");
let filterButtons = [];

const columnDefinitions = {
  date: {
    label: "Race date",
    key: (record) => record.date,
    value: (record) => record.dateLabel,
  },
  participant: {
    label: "Participant",
    key: (record) => record.racerId,
    value: (record) => record.name,
  },
  discipline: {
    label: "Discipline",
    key: (record) => record.discipline ?? "",
    value: (record) => record.discipline ?? "—",
  },
};

const activeFilters = new Map();
let records = [];
let currentView = "leaderboard";
let currentDiscipline = null;
let recordsLoaded = false;
let activeColumnId = null;
let activeFilterButton = null;
let draftSelectedValues = new Set();

function validateRecord(record, index) {
  if (
    !record
    || typeof record.date !== "string"
    || typeof record.dateLabel !== "string"
    || typeof record.racerId !== "string"
    || typeof record.name !== "string"
    || (record.discipline !== null && typeof record.discipline !== "string")
    || !Number.isFinite(record.durationSeconds)
    || record.durationSeconds <= 0
  ) {
    throw new Error(`Catalog record ${index + 1} has invalid or incomplete data.`);
  }
  return record;
}

function formatDuration(seconds) {
  const totalSeconds = Math.round(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;
  return [hours, minutes, remainingSeconds].map((part) => String(part).padStart(2, "0")).join(":");
}

function createCell(text, className = "") {
  const cell = document.createElement("td");
  cell.textContent = text;
  if (className) {
    cell.className = className;
  }
  return cell;
}

function createDisciplineCell(discipline) {
  const cell = document.createElement("td");
  const badge = document.createElement("span");
  badge.className = "record-discipline-badge";
  badge.textContent = discipline ?? "—";
  badge.setAttribute("aria-label", discipline ? `Discipline: ${discipline}` : "Discipline unavailable");
  if (discipline) {
    badge.dataset.discipline = discipline;
  }
  cell.append(badge);
  return cell;
}

function renderTableHeaders() {
  recordHeaders.replaceChildren();
  filterButtons = [];

  const columns = currentView === "history"
    ? [
      { label: "Participant", filterColumn: "participant" },
      { label: "Discipline", filterColumn: "discipline" },
      { label: "Completion time" },
      { label: "Race date", filterColumn: "date" },
    ]
    : [
      { label: "Rank" },
      { label: "Participant" },
      ...(currentDiscipline === null ? [{ label: "Discipline" }] : []),
      { label: "Completion time" },
      { label: "Race date" },
    ];

  for (const column of columns) {
    const header = document.createElement("th");
    header.scope = "col";
    if (column.filterColumn) {
      const button = document.createElement("button");
      button.className = "column-filter";
      button.type = "button";
      button.dataset.column = column.filterColumn;
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-controls", "column-filter-menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-pressed", String(activeFilters.has(column.filterColumn)));
      button.disabled = !recordsLoaded;
      button.textContent = column.label;
      button.addEventListener("click", () => openFilterMenu(button));
      filterButtons.push(button);
      header.append(button);
    } else {
      header.textContent = column.label;
    }
    recordHeaders.append(header);
  }
}

function selectView(tab) {
  closeFilterMenu();
  currentView = tab.dataset.view;
  currentDiscipline = tab.dataset.discipline ?? null;

  for (const viewTab of viewTabs) {
    const isSelected = viewTab === tab;
    viewTab.setAttribute("aria-selected", String(isSelected));
    viewTab.setAttribute("tabindex", isSelected ? "0" : "-1");
  }
  historySortControls.hidden = currentView !== "history";
  recordsViewPanel.setAttribute("aria-labelledby", tab.id);
  recordsViewPanel.setAttribute(
    "aria-label",
    currentView === "history" ? "Full historical race results" : `${currentDiscipline ?? "Overall"} leaderboard`,
  );
  renderTableHeaders();
  renderRecords();
}

for (const tab of viewTabs) {
  tab.addEventListener("click", () => selectView(tab));
  tab.addEventListener("keydown", (event) => {
    const selectedIndex = viewTabs.indexOf(tab);
    let nextIndex = null;
    if (event.key === "ArrowRight") {
      nextIndex = (selectedIndex + 1) % viewTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (selectedIndex - 1 + viewTabs.length) % viewTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = viewTabs.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      viewTabs[nextIndex].focus();
      selectView(viewTabs[nextIndex]);
    }
  });
}

function getColumnOptions(columnId) {
  const definition = columnDefinitions[columnId];
  const options = new Map();
  for (const record of records) {
    const key = definition.key(record);
    if (!options.has(key)) {
      options.set(key, definition.value(record));
    }
  }

  return [...options.entries()]
    .map(([key, value]) => ({ key, value }))
    .sort((left, right) => {
      const leftSortValue = columnId === "date" ? left.key : left.value;
      const rightSortValue = columnId === "date" ? right.key : right.value;
      return leftSortValue.localeCompare(rightSortValue, undefined, { numeric: true });
    });
}

function getVisibleFilterOptions() {
  const query = filterSearch.value.trim().toLocaleLowerCase();
  return getColumnOptions(activeColumnId).filter((option) => (
    option.value.toLocaleLowerCase().includes(query)
  ));
}

function renderFilterOptions() {
  filterOptionsElement.replaceChildren();
  for (const option of getVisibleFilterOptions()) {
    const label = document.createElement("label");
    label.className = "filter-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = draftSelectedValues.has(option.key);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        draftSelectedValues.add(option.key);
      } else {
        draftSelectedValues.delete(option.key);
      }
    });
    const value = document.createElement("span");
    value.textContent = option.value;
    label.append(checkbox, value);
    filterOptionsElement.append(label);
  }
}

function positionFilterMenu() {
  const buttonRect = activeFilterButton.getBoundingClientRect();
  const margin = 12;
  filterMenu.style.left = `${Math.max(
    margin,
    Math.min(buttonRect.left, window.innerWidth - filterMenu.offsetWidth - margin),
  )}px`;

  const belowTop = buttonRect.bottom + 5;
  const aboveTop = buttonRect.top - filterMenu.offsetHeight - 5;
  filterMenu.style.top = `${
    belowTop + filterMenu.offsetHeight > window.innerHeight - margin
      ? Math.max(margin, aboveTop)
      : belowTop
  }px`;
}

function closeFilterMenu(restoreFocus = false) {
  if (!activeFilterButton) {
    return;
  }
  const button = activeFilterButton;
  button.setAttribute("aria-expanded", "false");
  filterMenu.hidden = true;
  activeColumnId = null;
  activeFilterButton = null;
  filterSearch.value = "";
  if (restoreFocus) {
    button.focus();
  }
}

function openFilterMenu(button) {
  if (activeFilterButton === button) {
    closeFilterMenu(true);
    return;
  }
  closeFilterMenu();

  activeFilterButton = button;
  activeColumnId = button.dataset.column;
  const options = getColumnOptions(activeColumnId);
  draftSelectedValues = new Set(
    activeFilters.get(activeColumnId) ?? options.map((option) => option.key),
  );
  filterMenuTitle.textContent = `Filter by ${columnDefinitions[activeColumnId].label}`;
  filterSearch.value = "";
  renderFilterOptions();
  filterMenu.hidden = false;
  button.setAttribute("aria-expanded", "true");
  positionFilterMenu();
  filterSearch.focus();
}

function applyCurrentFilter() {
  const allValues = getColumnOptions(activeColumnId).map((option) => option.key);
  if (draftSelectedValues.size === allValues.length) {
    activeFilters.delete(activeColumnId);
  } else {
    activeFilters.set(activeColumnId, new Set(draftSelectedValues));
  }
  closeFilterMenu();
  renderRecords();
}

function updateFilterControls() {
  for (const button of filterButtons) {
    const isFiltered = activeFilters.has(button.dataset.column);
    button.setAttribute("aria-pressed", String(isFiltered));
  }
  recordsFilterActions.hidden = currentView !== "history" || activeFilters.size === 0;
  clearFiltersButton.disabled = activeFilters.size === 0;
}

function getLeaderboard(discipline = null) {
  const fastestByParticipant = new Map();
  for (const record of records) {
    if (discipline !== null && record.discipline !== discipline) {
      continue;
    }

    const currentBest = fastestByParticipant.get(record.racerId);
    if (
      !currentBest
      || record.durationSeconds < currentBest.durationSeconds
      || (record.durationSeconds === currentBest.durationSeconds && record.date > currentBest.date)
    ) {
      fastestByParticipant.set(record.racerId, record);
    }
  }

  const rankedRecords = [...fastestByParticipant.values()].sort((left, right) => (
    Math.round(left.durationSeconds) - Math.round(right.durationSeconds)
      || left.name.localeCompare(right.name)
      || left.racerId.localeCompare(right.racerId)
  ));
  let rank = 0;
  let previousDisplayedTime = null;
  return rankedRecords.map((record, index) => {
    const displayedTime = Math.round(record.durationSeconds);
    if (displayedTime !== previousDisplayedTime) {
      rank = index + 1;
      previousDisplayedTime = displayedTime;
    }
    return { record, rank };
  });
}

function renderRecords() {
  const visibleRows = currentView === "history"
    ? records.filter((record) => {
      for (const [columnId, selectedValues] of activeFilters) {
        if (!selectedValues.has(columnDefinitions[columnId].key(record))) {
          return false;
        }
      }
      return true;
    }).sort((left, right) => {
      switch (historySortSelect.value) {
        case "participant":
          return left.name.localeCompare(right.name);
        case "discipline":
          return (left.discipline ?? "—").localeCompare(right.discipline ?? "—");
        case "date":
          return right.date.localeCompare(left.date);
        default:
          return left.durationSeconds - right.durationSeconds;
      }
    }).map((record) => ({ record, rank: null }))
    : getLeaderboard(currentDiscipline);

  recordRows.replaceChildren();
  for (const { record, rank } of visibleRows) {
    const row = document.createElement("tr");
    const dateCell = document.createElement("td");
    const playbackLink = document.createElement("a");
    const playbackUrl = new URL("./index.html", window.location.href);
    playbackUrl.searchParams.set("date", record.date);
    playbackLink.href = playbackUrl.href;
    playbackLink.textContent = record.dateLabel;
    playbackLink.className = "record-date-link";
    playbackLink.setAttribute("aria-label", `Play race from ${record.dateLabel}`);
    dateCell.append(playbackLink);

    if (rank !== null) {
      row.append(createCell(String(rank), "record-rank"));
    }
    row.append(createCell(record.name));
    if (currentView === "history" || currentDiscipline === null) {
      row.append(createDisciplineCell(record.discipline));
    }
    row.append(createCell(formatDuration(record.durationSeconds), "record-time"), dateCell);
    recordRows.append(row);
  }

  recordsEmpty.hidden = visibleRows.length > 0;
  recordsEmpty.textContent = currentView === "history"
    ? "No finished records match the selected filters."
    : `No finished ${currentDiscipline ? `${currentDiscipline} ` : ""}records yet.`;
  updateFilterControls();
}

filterSearch.addEventListener("input", renderFilterOptions);
historySortSelect.addEventListener("change", renderRecords);
selectVisibleButton.addEventListener("click", () => {
  for (const option of getVisibleFilterOptions()) {
    draftSelectedValues.add(option.key);
  }
  renderFilterOptions();
});
clearVisibleButton.addEventListener("click", () => {
  for (const option of getVisibleFilterOptions()) {
    draftSelectedValues.delete(option.key);
  }
  renderFilterOptions();
});
cancelFilterButton.addEventListener("click", () => closeFilterMenu(true));
applyFilterButton.addEventListener("click", applyCurrentFilter);
clearFiltersButton.addEventListener("click", () => {
  activeFilters.clear();
  renderRecords();
});

document.addEventListener("pointerdown", (event) => {
  if (
    activeFilterButton
    && !filterMenu.contains(event.target)
    && !event.target.closest(".column-filter")
  ) {
    closeFilterMenu();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeFilterMenu(true);
  }
});
window.addEventListener("resize", () => closeFilterMenu());
window.addEventListener("scroll", (event) => {
  if (!filterMenu.contains(event.target)) {
    closeFilterMenu();
  }
}, true);

async function loadRecords() {
  try {
    const response = await fetch("./generated/catalog.json");
    if (!response.ok) {
      throw new Error(`Catalog request failed (${response.status}).`);
    }

    const catalog = await response.json();
    if (!Array.isArray(catalog.records)) {
      throw new Error("The generated catalog does not contain historical records.");
    }
    records = catalog.records.map(validateRecord);
    recordsLoaded = true;
    historySortSelect.disabled = records.length === 0;
    for (const tab of viewTabs) {
      tab.disabled = records.length === 0;
    }
    renderTableHeaders();
    renderRecords();
  } catch (error) {
    console.error("Could not load historical records:", error);
    recordsEmpty.textContent = `Unable to load records: ${error.message}`;
    recordsEmpty.hidden = false;
    historySortSelect.disabled = true;
    recordRows.replaceChildren();
    for (const tab of viewTabs) {
      tab.disabled = true;
    }
    renderTableHeaders();
    recordsFilterActions.hidden = true;
  }
}

renderTableHeaders();
loadRecords();
