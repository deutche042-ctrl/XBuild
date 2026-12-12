import fs from "node:fs";

const [mapPath, lineText, columnText] = process.argv.slice(2);
const line = Number(lineText);
const column = Number(columnText);
if (!mapPath || !Number.isInteger(line) || !Number.isInteger(column)) {
  throw new Error("usage: node scripts/trace-minified.mjs <map> <line> <column>");
}

const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
const sourceRoot = map.sourceRoot ?? "";
const sources = (map.sources ?? []).map((source) => sourceRoot ? `${sourceRoot.replace(/\/$/, "")}/${source}` : source);

const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function decodeVlq(text) {
  const values = [];
  let value = 0;
  let shift = 0;
  for (const char of text) {
    const digit = chars.indexOf(char);
    if (digit < 0) throw new Error(`bad VLQ character: ${char}`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    const negative = value & 1;
    const magnitude = value >>> 1;
    values.push(negative ? -magnitude : magnitude);
    value = 0;
    shift = 0;
  }
  return values;
}

let sourceIndex = 0;
let originalLine = 0;
let originalColumn = 0;
let nameIndex = 0;
const lines = map.mappings.split(";");
let found = null;
for (let generatedLine = 0; generatedLine < lines.length; generatedLine += 1) {
  let generatedColumn = 0;
  for (const segmentText of lines[generatedLine] ? lines[generatedLine].split(",") : []) {
    if (!segmentText) continue;
    const values = decodeVlq(segmentText);
    generatedColumn += values[0] ?? 0;
    if (values.length >= 4) {
      sourceIndex += values[1];
      originalLine += values[2];
      originalColumn += values[3];
      if (values.length >= 5) nameIndex += values[4];
    }
    if (generatedLine + 1 === line && generatedColumn <= column) {
      found = {
        generatedColumn,
        source: sources[sourceIndex] ?? "(unknown)",
        originalLine: originalLine + 1,
        originalColumn,
        name: map.names?.[nameIndex] ?? null,
      };
    }
  }
}

if (!found) throw new Error(`no mapping for ${line}:${column}`);
console.log(JSON.stringify(found, null, 2));

const sourcePath = found.source.replace(/^webpack:\/\//, "").replace(/^file:\/\//, "");
try {
  const text = fs.readFileSync(sourcePath, "utf8").split("\n");
  const start = Math.max(0, found.originalLine - 4);
  const end = Math.min(text.length, found.originalLine + 3);
  for (let index = start; index < end; index += 1) {
    console.log(`${String(index + 1).padStart(5)}: ${text[index]}`);
  }
} catch {
  // The map is still useful when the source file is not in the run directory.
}
