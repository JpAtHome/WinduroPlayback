const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const recordsScript = fs.readFileSync(path.join(__dirname, "..", "records.js"), "utf8");
const recordsHtml = fs.readFileSync(path.join(__dirname, "..", "records.html"), "utf8");

class MockElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.value = "";
    this.hidden = false;
    this.disabled = false;
    this.className = "";
    this.textContent = "";
    this.offsetWidth = 300;
    this.offsetHeight = 300;
  }

  append(...children) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }

  addEventListener(type, callback) {
    (this.listeners[type] ??= []).push(callback);
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  contains(target) {
    return this === target || this.children.some((child) => child.contains(target));
  }

  closest(selector) {
    return selector === ".column-filter"
      && (this.className === "column-filter" || this.parent?.closest(selector))
      ? this
      : null;
  }

  getBoundingClientRect() {
    return { left: 20, top: 20, bottom: 45 };
  }

  focus() {}

  fire(type, event = {}) {
    for (const callback of this.listeners[type] ?? []) {
      callback({ target: this, key: "", preventDefault() {}, ...event });
    }
  }
}

const sampleRecords = [
  { date: "2025-01-02", dateLabel: "01-02-2025", racerId: "Alice", name: "Alice", discipline: "Windsurf", durationSeconds: 100.1 },
  { date: "2024-02-01", dateLabel: "02-01-2024", racerId: "Bob", name: "Bob", discipline: "Windsurf", durationSeconds: 100.4 },
  { date: "2024-03-01", dateLabel: "03-01-2024", racerId: "Charlie", name: "Charlie", discipline: "Windsurf", durationSeconds: 120 },
  { date: "2024-01-01", dateLabel: "01-01-2024", racerId: "Alice", name: "Alice", discipline: "Windsurf", durationSeconds: 140 },
  { date: "2024-04-01", dateLabel: "04-01-2024", racerId: "Alice", name: "Alice", discipline: "Windfoil", durationSeconds: 155 },
  { date: "2024-05-01", dateLabel: "05-01-2024", racerId: "Bob", name: "Bob", discipline: "Windfoil", durationSeconds: 160 },
];

async function loadRecordsPage(fetchRecords = async () => ({ ok: true, json: async () => ({ records: sampleRecords }) })) {
  const ids = [
    "records-empty",
    "record-rows",
    "record-headers",
    "records-view-panel",
    "history-sort-controls",
    "history-sort",
    "records-filter-actions",
    "clear-filters",
    "column-filter-menu",
    "filter-menu-title",
    "filter-search",
    "filter-options",
    "select-visible-values",
    "clear-visible-values",
    "cancel-filter",
    "apply-filter",
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new MockElement()]));
  elements["history-sort-controls"].hidden = true;
  elements["history-sort"].value = "duration";
  const viewTabs = [
    { id: "records-tab-history", view: "history" },
    { id: "records-tab-overall", view: "leaderboard" },
    ...["Windsurf", "Windfoil", "Wingfoil", "Parawing", "Formula"].map((discipline) => ({
      id: `records-tab-${discipline.toLowerCase()}`,
      view: "leaderboard",
      discipline,
    })),
  ].map((details) => {
    const tab = new MockElement("button");
    tab.id = details.id;
    tab.dataset.view = details.view;
    if (details.discipline) {
      tab.dataset.discipline = details.discipline;
    }
    return tab;
  });
  const document = {
    querySelector: (selector) => elements[selector.slice(1)],
    querySelectorAll: (selector) => selector === ".records-view-tab" ? viewTabs : [],
    createElement: (tagName) => new MockElement(tagName),
    addEventListener() {},
  };
  const window = {
    location: { href: "https://example.test/records.html" },
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener() {},
  };
  vm.runInNewContext(recordsScript, {
    document,
    window,
    fetch: fetchRecords,
    URL,
    console: { error() {} },
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { elements, viewTabs };
}

function filterButton(elements, columnId) {
  return elements["record-headers"].children
    .flatMap((header) => header.children)
    .find((child) => child.className === "column-filter" && child.dataset.column === columnId);
}

function setFilterValue(elements, columnId, value, checked) {
  filterButton(elements, columnId).fire("click");
  const option = elements["filter-options"].children
    .find((label) => label.children[1].textContent === value);
  option.children[0].checked = checked;
  option.children[0].fire("change");
  elements["apply-filter"].fire("click");
}

test("Full History preserves all results and combines participant, discipline, and date filters", async () => {
  const { elements, viewTabs } = await loadRecordsPage();
  viewTabs[0].fire("click");
  assert.equal(viewTabs.length, 7);
  assert.equal(elements["record-rows"].children.length, 6);
  const historyDisciplineBadge = elements["record-rows"].children[0].children[1].children[0];
  assert.equal(historyDisciplineBadge.className, "record-discipline-badge");
  assert.equal(historyDisciplineBadge.dataset.discipline, "Windsurf");
  assert.deepEqual(
    elements["record-headers"].children.map((header) => header.children[0]?.textContent ?? header.textContent),
    ["Participant", "Discipline", "Completion time", "Race date"],
  );
  assert.ok(filterButton(elements, "participant"));
  assert.ok(filterButton(elements, "discipline"));
  assert.ok(filterButton(elements, "date"));
  assert.equal(filterButton(elements, "duration"), undefined);
  assert.equal(elements["records-filter-actions"].hidden, true);

  setFilterValue(elements, "discipline", "Windsurf", false);
  assert.equal(elements["record-rows"].children.length, 2);
  assert.equal(elements["records-filter-actions"].hidden, false);
  setFilterValue(elements, "participant", "Alice", false);
  assert.equal(elements["record-rows"].children.length, 1);
  setFilterValue(elements, "date", "05-01-2024", false);
  assert.equal(elements["record-rows"].children.length, 0);
  assert.equal(elements["records-empty"].hidden, false);
  elements["clear-filters"].fire("click");
  assert.equal(elements["record-rows"].children.length, 6);
  assert.equal(elements["records-filter-actions"].hidden, true);
});

test("Full History sort control is view-specific and sorts by selected column", async () => {
  const { elements, viewTabs } = await loadRecordsPage();
  assert.equal(elements["history-sort-controls"].hidden, true);

  viewTabs[0].fire("click");
  assert.equal(elements["history-sort-controls"].hidden, false);
  assert.equal(elements["history-sort"].disabled, false);
  assert.equal(elements["record-rows"].children[0].children[2].textContent, "00:01:40");

  elements["history-sort"].value = "participant";
  elements["history-sort"].fire("change");
  assert.deepEqual(
    elements["record-rows"].children.map((row) => row.children[0].textContent),
    ["Alice", "Alice", "Alice", "Bob", "Bob", "Charlie"],
  );

  elements["history-sort"].value = "discipline";
  elements["history-sort"].fire("change");
  assert.deepEqual(
    elements["record-rows"].children.map((row) => row.children[1].children[0].textContent),
    ["Windfoil", "Windfoil", "Windsurf", "Windsurf", "Windsurf", "Windsurf"],
  );

  elements["history-sort"].value = "date";
  elements["history-sort"].fire("change");
  assert.deepEqual(
    elements["record-rows"].children.map((row) => row.children[3].children[0].textContent),
    ["01-02-2025", "05-01-2024", "04-01-2024", "03-01-2024", "02-01-2024", "01-01-2024"],
  );

  viewTabs[1].fire("click");
  assert.equal(elements["history-sort-controls"].hidden, true);
});

test("Overall ranks each participant's fastest result across all disciplines", async () => {
  const { elements, viewTabs } = await loadRecordsPage();
  viewTabs[1].fire("click");

  const rows = elements["record-rows"].children;
  assert.deepEqual(
    elements["record-headers"].children.map((header) => header.children[0]?.textContent ?? header.textContent),
    ["Rank", "Participant", "Discipline", "Completion time", "Race date"],
  );
  assert.deepEqual(rows.map((row) => row.children[0].textContent), ["1", "1", "3"]);
  assert.deepEqual(rows.map((row) => row.children[1].textContent), ["Alice", "Bob", "Charlie"]);
  assert.deepEqual(rows.map((row) => row.children[2].children[0].textContent), ["Windsurf", "Windsurf", "Windsurf"]);
  assert.ok(rows.every((row) => row.children[2].children[0].className === "record-discipline-badge"));
  assert.equal(rows[0].children[4].children[0].href, "https://example.test/index.html?date=2025-01-02");
  assert.equal(filterButton(elements, "participant"), undefined);
  assert.equal(elements["records-filter-actions"].hidden, true);
});

test("discipline tabs show each participant's fastest time with competition ranks and no filters", async () => {
  const { elements, viewTabs } = await loadRecordsPage();
  viewTabs[2].fire("click");

  const rows = elements["record-rows"].children;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.children[0].textContent), ["1", "1", "3"]);
  assert.deepEqual(rows.map((row) => row.children[1].textContent), ["Alice", "Bob", "Charlie"]);
  assert.equal(rows[0].children[3].children[0].href, "https://example.test/index.html?date=2025-01-02");
  assert.equal(filterButton(elements, "participant"), undefined);
  assert.equal(elements["records-filter-actions"].hidden, true);

  viewTabs[3].fire("click");
  assert.deepEqual(
    elements["record-rows"].children.map((row) => row.children[0].textContent),
    ["1", "2"],
  );
  assert.equal(elements["record-rows"].children[0].children[3].children[0].href, "https://example.test/index.html?date=2024-04-01");

  viewTabs[1].fire("click");
  assert.equal(elements["records-filter-actions"].hidden, true);
});

test("supported disciplines with no finished results show an empty leaderboard", async () => {
  const { elements, viewTabs } = await loadRecordsPage();
  viewTabs[5].fire("click");

  assert.equal(elements["record-rows"].children.length, 0);
  assert.equal(elements["records-empty"].hidden, false);
  assert.match(elements["records-empty"].textContent, /Parawing/);
  assert.equal(elements["records-filter-actions"].hidden, true);
});

test("Full History is on a separate row above leaderboard view buttons", () => {
  const historyRow = recordsHtml.indexOf('role="tablist" aria-label="History"');
  const leaderboardLabel = recordsHtml.indexOf('<p class="records-view-label">Leaderboards</p>');
  const leaderboardRow = recordsHtml.indexOf('role="tablist" aria-label="Leaderboards"');
  assert.ok(historyRow >= 0);
  assert.ok(leaderboardLabel > historyRow);
  assert.ok(leaderboardRow > leaderboardLabel);
  assert.match(recordsHtml.slice(historyRow, leaderboardRow), />Full History<\/button>/);
  assert.doesNotMatch(recordsHtml, /records-description/);
});

test("records load failures remain visible to the user", async () => {
  const { elements } = await loadRecordsPage(async () => {
    throw new Error("network unavailable");
  });

  assert.equal(elements["records-empty"].hidden, false);
  assert.match(elements["records-empty"].textContent, /Unable to load records: network unavailable/);
});
