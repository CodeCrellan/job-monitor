#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const root = process.argv[2] === "--root" ? process.argv[3] : undefined;
const baseline = root ? resolve(root, "design/admin-ui/v1") : directory;
const sourcePath = resolve(baseline, "admin-ui.op");
const manifestPath = resolve(baseline, "manifest.json");
const exportsPath = resolve(baseline, "exports");
const states = new Map([["n4", "login"], ["n18", "configuration"], ["n50", "stale-conflict"], ["n74", "history-restore"]]);
const allowedKeys = {
  frame: new Set(["children", "cornerRadius", "fill", "height", "id", "name", "stroke", "type", "width", "x", "y"]),
  rectangle: new Set(["children", "cornerRadius", "fill", "height", "id", "name", "stroke", "type", "width", "x", "y"]),
  text: new Set(["content", "fill", "fontFamily", "fontSize", "fontWeight", "height", "id", "name", "textAlign", "type", "width", "x", "y"]),
};

function fail(message) { throw new Error(`Unsupported OpenPencil content: ${message}`); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function number(node, key) { if (typeof node[key] !== "number" || !Number.isFinite(node[key])) fail(`${node.id}.${key} must be a finite number`); }
function color(paint, description) {
  if (!paint || paint.type !== "solid" || typeof paint.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(paint.color)) fail(`${description} must be a six-digit solid color`);
  return paint.color;
}
function fill(node) {
  if (!Array.isArray(node.fill) || node.fill.length !== 1) fail(`${node.id}.fill must contain exactly one paint`);
  return color(node.fill[0], `${node.id}.fill[0]`);
}
function stroke(node) {
  if (node.stroke === undefined) return "";
  if (!node.stroke || typeof node.stroke.thickness !== "number" || !Number.isFinite(node.stroke.thickness)) fail(`${node.id}.stroke must have a finite thickness`);
  if (!Array.isArray(node.stroke.fill) || node.stroke.fill.length !== 1) fail(`${node.id}.stroke.fill must contain exactly one paint`);
  return ` stroke="${color(node.stroke.fill[0], `${node.id}.stroke.fill[0]`)}" stroke-width="${node.stroke.thickness}"`;
}
function validate(node) {
  if (!node || typeof node !== "object" || !allowedKeys[node.type]) fail(`node ${node?.id ?? "without id"} has unsupported type ${node?.type ?? "missing"}`);
  for (const key of Object.keys(node)) if (!allowedKeys[node.type].has(key)) fail(`${node.id}.${key} is not supported`);
  for (const key of ["id", "name"]) if (typeof node[key] !== "string" || node[key].length === 0) fail(`${node.id}.${key} must be a non-empty string`);
  for (const key of ["x", "y", "width", "height"]) number(node, key);
  if (node.width < 0 || node.height < 0) fail(`${node.id} has negative geometry`);
  fill(node);
  if (node.type === "text") {
    for (const key of ["content", "fontFamily"]) if (typeof node[key] !== "string") fail(`${node.id}.${key} must be a string`);
    for (const key of ["fontSize", "fontWeight"]) number(node, key);
    if (node.textAlign !== undefined && node.textAlign !== "center") fail(`${node.id}.textAlign must be center when present`);
    return;
  }
  if (node.cornerRadius !== undefined) number(node, "cornerRadius");
  stroke(node);
  if (!Array.isArray(node.children)) fail(`${node.id}.children must be an array`);
  node.children.forEach(validate);
}
function escapeXml(value) { return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" })[character]); }
function render(node, artboard = false) {
  const attributes = `data-openpencil-id="${escapeXml(node.id)}" data-openpencil-name="${escapeXml(node.name)}"`;
  const translate = artboard ? "" : ` transform="translate(${node.x} ${node.y})"`;
  if (node.type === "text") {
    const centered = node.textAlign === "center";
    return `<g ${attributes}${translate}><text x="${centered ? node.width / 2 : 0}" y="0" fill="${fill(node)}" font-family="${escapeXml(node.fontFamily)}" font-size="${node.fontSize}" font-weight="${node.fontWeight}" dominant-baseline="hanging"${centered ? " text-anchor=\"middle\"" : ""}>${escapeXml(node.content)}</text></g>`;
  }
  return `<g ${attributes}${translate}><rect x="0" y="0" width="${node.width}" height="${node.height}" rx="${node.cornerRadius ?? 0}" fill="${fill(node)}"${stroke(node)} />${node.children.slice().reverse().map((child) => render(child)).join("")}</g>`;
}

const source = await readFile(sourcePath, "utf8");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest?.source?.sha256 !== sha256(source)) fail("source checksum does not match manifest");
if (!Array.isArray(manifest.artboards) || manifest.artboards.length !== 4) fail("manifest must map four artboards");
const document = JSON.parse(source);
if (document.version !== "0.8.0" || !Array.isArray(document.children)) fail("document must be OpenPencil JSON version 0.8.0 with children");
const indexed = new Map();
function index(node) { if (indexed.has(node.id)) fail(`duplicate node id ${node.id}`); indexed.set(node.id, node); (node.children ?? []).forEach(index); }
document.children.forEach(index);
const generated = manifest.artboards.map((artboard) => {
  const state = states.get(artboard.id);
  const node = indexed.get(artboard.id);
  if (!state || !node || node.type !== "frame" || typeof artboard.file !== "string" || typeof artboard.sha256 !== "string") fail(`invalid artboard mapping ${artboard.id ?? "missing"}`);
  validate(node);
  const svg = ["<?xml version=\"1.0\" encoding=\"UTF-8\"?>", `<svg xmlns="http://www.w3.org/2000/svg" width="${node.width}" height="${node.height}" viewBox="0 0 ${node.width} ${node.height}" role="img" aria-labelledby="title-${node.id}" data-baseline-version="1.0.0-draft" data-export-method="derived-op-v1">`, `<title id="title-${node.id}">${escapeXml(state)} — ${escapeXml(node.name)}</title>`, render(node, true), "</svg>", ""].join("\n");
  if (sha256(svg) !== artboard.sha256) fail(`generated checksum does not match manifest: ${artboard.file}`);
  return { ...artboard, state, svg };
});
const existing = new Set();
for (const artifact of generated) {
  try {
    const evidence = await readFile(resolve(exportsPath, artifact.file), "utf8");
    if (sha256(evidence) !== artifact.sha256) fail(`Existing export checksum mismatch: ${artifact.file}`);
    existing.add(artifact.file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
await mkdir(exportsPath, { recursive: true });
for (const artifact of generated) {
  if (!existing.has(artifact.file)) await writeFile(resolve(exportsPath, artifact.file), artifact.svg, "utf8");
  process.stdout.write(`${artifact.state}\t${artifact.id}\t${artifact.file}\t${artifact.sha256}\n`);
}
