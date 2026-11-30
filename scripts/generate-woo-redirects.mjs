#!/usr/bin/env node
// Generates the legacy WooCommerce -> new storefront redirect table used by middleware.ts.
//
// Usage:
//   node scripts/generate-woo-redirects.mjs --db <dir with products.json, categories.json,
//        subcategories.json, brands.json> [--out app/redirects/woo-redirects.json]
//        [--report <review.json>] <woo-export.csv> [<older-export.csv> ...]
//
// List the newest export first. Plain Node, no dependencies. Output is deterministic
// (sorted keys, no timestamps) so re-running on the same inputs gives a byte-identical file.
//
// How old product URLs are reconstructed:
//   WooCommerce product URLs were /product/<post_name>/. post_name is minted from the title
//   when the product is first published and is NOT changed on later renames. The exports do
//   not carry post_name, so we emit every plausible slug per old product:
//     1. Meta: _wp_desired_post_slug, where present (direct evidence of the real slug).
//     2. sanitize_title() of every name the product carried in any export.
//     3. sanitize_title() of the name with trailing size tokens stripped ("... 500 Gms").
//        Evidence: every _wp_desired_post_slug in the exports is weightless
//        (e.g. ID 222 "Bewell Dal Papad 200 Gms" -> bewell-dal-papad, ID 946 -> bewell-dal-papad-2).
//   When several old products share a base slug, WordPress gives the lowest post ID the base
//   and later ones -2, -3 ... (consistent with all four -2 cases in the exports). We do the same.
//
// How old products are matched to new ones (new URL /products/<mongo id>):
//   exact  : names equal after lowercasing and dropping everything but a-z0-9.
//   fuzzy  : equal after also stripping trailing size tokens, and only if exactly one new
//            product (name) has that stripped key.
//   search : otherwise /products?search=<phrase>. The backend search is a case-insensitive
//            substring regex on the product name, so the phrase is the longest run of the old
//            name's words that hits at least one current product name; else /products.

import fs from "node:fs";
import path from "node:path";

// ---------- args ----------
const args = process.argv.slice(2);
const opt = { out: "app/redirects/woo-redirects.json", report: null, db: null, csvs: [] };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--db") opt.db = args[++i];
  else if (a === "--out") opt.out = args[++i];
  else if (a === "--report") opt.report = args[++i];
  else opt.csvs.push(a);
}
if (!opt.db || opt.csvs.length === 0) {
  console.error("usage: generate-woo-redirects.mjs --db <dir> [--out file] [--report file] <csv...>");
  process.exit(2);
}

// ---------- CSV (RFC 4180) ----------
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, j) => [h, r[j] ?? ""])));
}

// ---------- text helpers ----------
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
const stripAccents = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

// WordPress sanitize_title() in 'save' context (remove_accents + sanitize_title_with_dashes).
// Non-ASCII characters that survive remove_accents would be %-encoded by WordPress; we drop
// them (none of the store's names rely on them after accent stripping).
function wpSlug(title) {
  let t = stripAccents(title.replace(/<[^>]*>/g, "")).toLowerCase();
  t = t.replace(/ |–|—/g, "-");
  t = t.replace(/&nbsp;|&#160;|&ndash;|&#8211;|&mdash;|&#8212;/g, "-");
  t = t.replace(/\//g, "-");
  t = t.replace(/×/g, "x");
  t = t.replace(/&.+?;/g, "");
  t = t.replace(/\./g, "-");
  t = t.replace(/[^a-z0-9 _\s-]/g, "");
  t = t.replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return t;
}
// The simpler rule from the brief: any run of non-alphanumerics -> "-" (apostrophes dropped).
function simpleSlug(title) {
  return stripAccents(decodeEntities(title)).toLowerCase()
    .replace(/['"‘’“”&]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
const norm = (s) => stripAccents(decodeEntities(s)).toLowerCase().replace(/[^a-z0-9]/g, "");

const UNIT = "(?:g|gm|gms|gram|grams|grm|kg|kgs|kilo|ml|l|lt|ltr|ltrs|litre|litres|liter|liters|pcs|pc|pieces|piece|nos|no|n|pack|packs|tabs|tablets|capsules|caps|slices|units|oz)";
const SIZE_RES = [
  new RegExp(`[\\s,:(\\-–—]*\\b\\d+(?:[.,]\\d+)?\\s*${UNIT}\\b\\.?\\s*\\)?\\s*$`, "i"),
  /[\s,:(\-–—]*\b(?:pack\s+of\s+\d+|\d+\s*x\s*\d+\s*[a-z]*|x\s*\d+)\s*\)?\s*$/i,
  /[\s,:\-–—]+$/,
];
function stripSize(name) {
  let s = decodeEntities(name).trim();
  for (let guard = 0; guard < 6; guard++) {
    const before = s;
    for (const re of SIZE_RES) s = s.replace(re, "").trim();
    if (s === before) break;
  }
  return s.split(/\s+/).filter(Boolean).length >= 2 ? s : decodeEntities(name).trim();
}

// ---------- load new catalogue ----------
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(opt.db, f), "utf8"));
const oid = (v) => (v && typeof v === "object" ? v.$oid : v) || null;
const newProducts = readJson("products.json")
  .filter((p) => (p.status ?? "published") === "published")
  .map((p) => ({ id: oid(p._id), name: p.name, brand: oid(p.brand) }))
  .sort((a, b) => (a.id < b.id ? -1 : 1));
const categories = readJson("categories.json").map((c) => ({ id: oid(c._id), name: c.name }));
const subcategories = readJson("subcategories.json").map((s) => ({ id: oid(s._id), name: s.name, cat: oid(s.category) }));
const brands = readJson("brands.json").map((b) => ({ id: oid(b._id), name: b.name }));
const lowerNames = newProducts.map((p) => p.name.toLowerCase());

// exact groups (identical normalised names = duplicate listings; lowest/oldest id is canonical)
const exactGroups = new Map();
for (const p of newProducts) {
  const k = norm(p.name);
  if (!exactGroups.has(k)) exactGroups.set(k, []);
  exactGroups.get(k).push(p);
}
const fuzzyGroups = new Map(); // stripped key -> Set of exact keys
for (const k of exactGroups.keys()) {
  const p = exactGroups.get(k)[0];
  const fk = norm(stripSize(p.name));
  if (!fuzzyGroups.has(fk)) fuzzyGroups.set(fk, new Set());
  fuzzyGroups.get(fk).add(k);
}
const duplicateListings = [...exactGroups.values()].filter((g) => g.length > 1)
  .map((g) => g.map((p) => ({ id: p.id, name: p.name })));

// ---------- search phrase that actually returns results ----------
const STOP = new Set(["gluten", "free", "with", "and", "the", "of", "for", "in", "only", "delivery", "within",
  "delhi", "ncr", "across", "all", "over", "india", "pack", "organic", "eggless", "ready", "to", "eat", "new",
  "mix", "flavour", "flavor", "plain", "small", "large", "big", "mini", "fresh", "best"]);
const isUnitTok = (t) => /^\d+([.,]\d+)?[a-z]*$/.test(t) || new RegExp(`^${UNIT}$`, "i").test(t);
function searchHits(q) { let n = 0; for (const s of lowerNames) if (s.includes(q)) n++; return n; }
// Longest phrase wins; at equal length the most specific (fewest hits, then leftmost) wins.
// A phrase must start and end on a real word (not a number, unit or filler word).
const realTok = (t) => t.length >= 2 && !STOP.has(t) && !isUnitTok(t);
function bestSearch(names) {
  for (const name of names) {
    const toks = stripAccents(decodeEntities(name)).toLowerCase()
      .replace(/['‘’`]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
    for (let len = Math.min(toks.length, 8); len >= 1; len--) {
      let best = null;
      for (let i = 0; i + len <= toks.length; i++) {
        const g = toks.slice(i, i + len);
        if (!realTok(g[0]) || !realTok(g[len - 1])) continue;
        if (len === 1 && g[0].length < 4) continue;
        const q = g.join(" ");
        const h = searchHits(q);
        if (h > 0 && (!best || h < best.h)) best = { q, h };
      }
      if (best) return best.q;
    }
  }
  return null;
}
const searchDest = (q) => (q ? `/products?search=${encodeURIComponent(q)}` : "/products");

// ---------- load old exports ----------
const old = new Map(); // key -> { id:number|null, names:[...], desired:[...], cats:Set, brands:Set }
const nameToKey = new Map();
let exportRows = 0, firstFileRows = 0, skippedVariations = 0;
opt.csvs.forEach((file, fileIdx) => {
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  if (fileIdx === 0) firstFileRows = rows.length;
  exportRows += rows.length;
  for (const r of rows) {
    if ((r.Type || "").toLowerCase() === "variation") { skippedVariations++; continue; }
    const name = (r.Name || "").trim();
    if (!name) continue;
    let key = r.ID ? `id:${r.ID}` : nameToKey.get(norm(name)) || `name:${norm(name)}`;
    if (!old.has(key)) old.set(key, { id: r.ID ? +r.ID : null, names: [], desired: [], cats: new Set(), brands: new Set() });
    const o = old.get(key);
    if (!o.names.includes(name)) o.names.push(name); // newest export first (argument order)
    const d = (r["Meta: _wp_desired_post_slug"] || "").trim();
    if (d && !o.desired.includes(d)) o.desired.push(d);
    for (const c of (r.Categories || "").split(",")) if (c.trim()) o.cats.add(c.trim());
    for (const b of (r.Brands || "").split(",")) if (b.trim()) o.brands.add(b.trim());
    if (!nameToKey.has(norm(name))) nameToKey.set(norm(name), key);
  }
});

// ---------- match each old product ----------
const matches = { exact: [], fuzzy: [], search: [] };
for (const [key, o] of old) {
  let dest = null, kind = null, via = null, target = null;
  for (const n of o.names) {
    const g = exactGroups.get(norm(n));
    if (g) { dest = `/products/${g[0].id}`; kind = "exact"; via = n; target = g[0]; break; }
  }
  if (!dest) for (const n of o.names) {
    const set = fuzzyGroups.get(norm(stripSize(n)));
    if (set && set.size === 1) {
      const g = exactGroups.get([...set][0]);
      dest = `/products/${g[0].id}`; kind = "fuzzy"; via = n; target = g[0]; break;
    }
  }
  if (!dest) { const q = bestSearch(o.names); dest = searchDest(q); kind = "search"; via = o.names[0]; target = q; }
  o.dest = dest; o.kind = kind;
  matches[kind].push({ wooId: o.id, oldName: via, newId: target && target.id, newName: target && target.name, search: kind === "search" ? target : undefined, dest });
}

// ---------- slugs ----------
// Claims: slug -> [{ prio, base, owner }]. prio 0 = recorded desired slug, 1 = full name, 2 = weightless.
const sortedOld = [...old.values()].sort((a, b) => (a.id ?? 1e12) - (b.id ?? 1e12));
const baseOwners = new Map(); // `${prio}|${base}` -> ordered list of old products
function claimBase(prio, base, o) {
  if (!base) return;
  const k = `${prio}|${base}`;
  if (!baseOwners.has(k)) baseOwners.set(k, []);
  const list = baseOwners.get(k);
  if (!list.includes(o)) list.push(o);
}
for (const o of sortedOld) {
  for (const n of o.names) {
    claimBase(1, wpSlug(n), o); claimBase(1, simpleSlug(n), o);
    const s = stripSize(n);
    if (s !== decodeEntities(n).trim()) { claimBase(2, wpSlug(s), o); claimBase(2, simpleSlug(s), o); }
  }
}
const slugMap = new Map(); // slug -> { dest, prio }
const setSlug = (slug, dest, prio) => {
  const cur = slugMap.get(slug);
  if (!cur || prio < cur.prio) slugMap.set(slug, { dest, prio });
};
for (const o of sortedOld) for (const d of o.desired) setSlug(d.toLowerCase(), o.dest, 0);
const suffixed = [];
for (const [k, list] of [...baseOwners].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
  const [prio, base] = [+k.split("|")[0], k.slice(k.indexOf("|") + 1)];
  list.forEach((o, i) => {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    setSlug(slug, o.dest, prio + (i === 0 ? 0 : 0.5));
    if (i > 0) suffixed.push(slug);
  });
}
const products = Object.fromEntries([...slugMap].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([s, v]) => [s, v.dest]));

// ---------- categories ----------
const catByNorm = new Map(categories.map((c) => [norm(c.name), c]));
const pathMap = new Map(); const leafSeen = new Map();
const allCatStrings = new Set(); for (const o of old.values()) for (const c of o.cats) allCatStrings.add(c);
for (const cs of allCatStrings) {
  const parts = cs.split(">").map((x) => decodeEntities(x).trim()).filter(Boolean);
  const cat = catByNorm.get(norm(parts[0]));
  let dest = cat ? `/products?category=${cat.id}` : "/products";
  for (let i = 0; i < parts.length; i++) {
    if (i === 1 && cat) {
      const sub = subcategories.find((s) => s.cat === cat.id && norm(s.name) === norm(parts[1]));
      if (sub) dest = `/products?sub_category=${sub.id}`;
    }
    const key = parts.slice(0, i + 1).map(wpSlug).join("/");
    if (!pathMap.has(key)) pathMap.set(key, dest);
    const leaf = wpSlug(parts[i]);
    if (!leafSeen.has(leaf)) leafSeen.set(leaf, new Set());
    leafSeen.get(leaf).add(dest);
  }
}
const leaves = {};
for (const [leaf, set] of [...leafSeen].sort()) if (set.size === 1) leaves[leaf] = [...set][0];
const catPaths = Object.fromEntries([...pathMap].sort((a, b) => (a[0] < b[0] ? -1 : 1)));

// ---------- brands ----------
const brandCounts = new Map(); for (const p of newProducts) brandCounts.set(p.brand, (brandCounts.get(p.brand) || 0) + 1);
const brandNames = new Set(brands.map((b) => b.name));
for (const o of old.values()) for (const b of o.brands) brandNames.add(b);
// Brand pages: a name search is used only when it returns exactly that brand's products (this
// also covers duplicate brand records such as BeWell/Bewell). Otherwise the brand filter
// (?brands=<id>, the form the home page's TopBrands uses) with the record holding most products.
// Brands with no current products go to /products: a name search there gives false hits
// (e.g. "organ" matches every "Organic ..." product, "spring" matches spring rolls).
const brandMap = new Map();
const hitSet = (q) => newProducts.filter((p) => p.name.toLowerCase().includes(q)).map((p) => p.id).sort().join(",");
for (const bn of [...brandNames].sort()) {
  const recs = brands.filter((b) => norm(b.name) === norm(bn) && brandCounts.get(b.id))
    .sort((a, b) => brandCounts.get(b.id) - brandCounts.get(a.id) || (a.id < b.id ? -1 : 1));
  let dest = "/products";
  if (recs.length) {
    const want = newProducts.filter((p) => recs.some((r) => r.id === p.brand)).map((p) => p.id).sort().join(",");
    const lower = stripAccents(bn).toLowerCase().trim();
    const cands = [lower, lower.replace(/[^a-z0-9]+/g, " ").trim(), lower.replace(/[^a-z0-9]/g, "")];
    const term = cands.find((c) => c && /^[a-z0-9 .]+$/.test(c) && hitSet(c) === want);
    dest = term ? searchDest(term) : `/products?brands=${recs[0].id}`;
  }
  for (const s of [wpSlug(bn), simpleSlug(bn)]) if (s && !brandMap.has(s)) brandMap.set(s, dest);
}
const brandOut = Object.fromEntries([...brandMap].sort((a, b) => (a[0] < b[0] ? -1 : 1)));

// ---------- write ----------
const out = { products, categories: { paths: catPaths, leaves }, brands: brandOut };
fs.mkdirSync(path.dirname(opt.out), { recursive: true });
fs.writeFileSync(opt.out, JSON.stringify(out, null, 0) + "\n");

const uniqueOldSlugs = Object.keys(products).length;
const summary = {
  exportRowsAllFiles: exportRows,
  newestExportRows: firstFileRows,
  skippedVariations,
  oldProducts: old.size,
  exact: matches.exact.length,
  fuzzy: matches.fuzzy.length,
  search: matches.search.length,
  searchToAllProducts: matches.search.filter((m) => !m.search).length,
  uniqueOldSlugs,
  slugsFromDesiredPostSlug: [...slugMap.values()].filter((v) => v.prio === 0).length,
  suffixedSlugs: suffixed.length,
  categoryPaths: Object.keys(catPaths).length,
  categoryLeaves: Object.keys(leaves).length,
  brandSlugs: Object.keys(brandOut).length,
  duplicateNewListings: duplicateListings.length,
  outBytes: fs.statSync(opt.out).size,
};
console.log(JSON.stringify(summary, null, 2));
if (opt.report) {
  fs.writeFileSync(opt.report, JSON.stringify({ summary, duplicateListings, fuzzy: matches.fuzzy, search: matches.search, exact: matches.exact }, null, 1));
  console.log("review file:", opt.report);
}
