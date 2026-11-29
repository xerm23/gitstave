// The changes reader returns a unified patch as text; History returns rows
// already. This turns the former into the same row shape the drawers draw.
export function parseDiffRows(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first < 0) return [];
  let oldLine = 0, newLine = 0;
  const rows = [];
  for (const line of lines.slice(first)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "@", text: line });
      continue;
    }
    const kind = line[0];
    if (kind === "-") rows.push({ kind: "-", number: oldLine++, text: line.slice(1) || " " });
    else if (kind === "+") rows.push({ kind: "+", number: newLine++, text: line.slice(1) || " " });
    else if (kind === " ") { oldLine++; rows.push({ kind: " ", number: newLine++, text: line.slice(1) || " " }); }
    else rows.push({ kind: "", text: line });
  }
  return rows;
}

export function diffWidth(rows) {
  let longest = 0;
  for (const row of rows ?? []) longest = Math.max(longest, String(row.text ?? "").length);
  return Math.max(360, Math.min(4000, 92 + Math.ceil(longest * 6.2)));
}
