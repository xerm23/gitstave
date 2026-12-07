// The History subheader: one row of section segments above the section's
// content. Each section is its own value of `app.view` (`history` is
// Commits), so every existing check of the view keeps its meaning; the main
// header's History tab is active for all of them. Drawn outside `gch-area`, so
// the graph's chrome offsets are unchanged.

import { h_flex, v_flex } from "gpui-base";
import { segmentTabs } from "./chrome.js";

export const HISTORY_SECTIONS = ["branches", "remotes", "stashes", "history", "reflog"];
export const SECTION_H = 30;

const LABEL = { branches: "Branches", remotes: "Remotes", stashes: "Stashes", history: "Commits", reflog: "Reflog" };

export function isHistorySection(view) {
  return HISTORY_SECTIONS.includes(view);
}

// Counts shown on the segments: Stashes once its stack is loaded, Branches
// and Remotes once their list is loaded (`app.sectionCount`). Commits shows
// none; the toolbar below already counts commits. Reflog shows none either.
function count(app, section) {
  if (section === "stashes") return app.stashes?.loaded ? (app.stashes.list?.length ?? 0) : null;
  if (section === "history" || section === "reflog") return null;
  return app.sectionCount?.(section) ?? null;
}

// Plain text tabs split by dividers, no frame and no rule below: the toolbar
// or the section's own content draws the one line under it.
export function historySubheader(app, t) {
  const compact = Boolean(app.narrow);
  const items = HISTORY_SECTIONS.map((section) => ({
    id: `gc-section-${section}`, label: LABEL[section], active: app.view === section,
    count: count(app, section), onClick: (cx) => app.setView(section, cx),
  }));
  return h_flex().id("gc-sections").h(SECTION_H).flex_none().px(compact ? 4 : 9).items_center()
    .child(segmentTabs(items, t, { compact }));
}

// Wraps a section's content under the subheader.
export function withSubheader(app, t, content) {
  return v_flex().flex_1().min_h(0).child(historySubheader(app, t)).child(content);
}
