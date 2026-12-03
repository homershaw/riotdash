#!/usr/bin/env node
'use strict';
// Turns raw well history (one reading per line: time,tag,value) into plunger cycle records (docs/cycles.md) for import.
//
//   node tools/hist-to-cycles.js <folder or .csv files…> --well "Well 1" [--out cycles.csv] [--tz -07:00]
//        [--valve BPCV] [--flow FlowCurrent] [--casing Casing] [--line Line] [--min-shut 5] [--min-flow 1] [--max-gap 60]
//
// A cycle: the valve opens (valve tag above 1 %, or flow above 0.2) after being shut for at least --min-shut minutes,
// flows, then shuts again for at least --min-shut minutes. A throttling valve that touches 0 briefly while flowing
// doesn't end the cycle. Cycles that span a gap in the data longer than --max-gap minutes are dropped.
// Gas is the flow rate (taken as E3m3/d) integrated over the flow period. The history has no plunger sensor, so arrival is "none".
// Times without an offset are read with --tz (default: as UTC).
//
// Also reads wide exports (one row per sample: Time or Date Time, Casing Press (kPa), Flow Rate (e3m3/d), …). Columns are matched by
// name (units in brackets ignored): flow = "Flow Rate", casing = "Casing…", line = "Line…", tubing = "Tubing…", or the
// names given with --flow etc. A row where every value is 0 is taken as the RTU being down: a gap, not a shut-in.
// Dates may be M/D/YYYY h:mm. Report lines above the header row are skipped.

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const well = opt('well'), out = opt('out'), tz = opt('tz', 'Z');
const flowOn = Number(opt('flow-on', 0.2));
const T = { valve: opt('valve', 'BPCV'), flow: opt('flow', 'FlowCurrent'), casing: opt('casing', 'Casing'), line: opt('line', 'Line'), tubing: opt('tubing', 'Tubing') };
const minShut = Number(opt('min-shut', 5)) * 60, maxGap = Number(opt('max-gap', 60)) * 60, minFlow = Number(opt('min-flow', 1)) * 60;
if (!well || !args.length) { console.error('usage: node tools/hist-to-cycles.js <folder or files…> --well "<name>" [--out cycles.csv] [--tz -07:00]'); process.exit(1); }

let files = [];
for (const a of args) { const st = fs.statSync(a); if (st.isDirectory()) files.push(...fs.readdirSync(a).filter((f) => /\.csv$/i.test(f)).map((f) => path.join(a, f))); else files.push(a); }
files.sort();

const toTs = (s) => {
  s = s.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);   // M/D/YYYY h:mm[:ss]
  if (us) s = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}T${us[4].padStart(2, '0')}:${us[5]}:${us[6] || '00'}`; if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s += tz; return Date.parse(s) / 1000; };

// Running state
const last = {};                 // tag -> last value
let flowing = false, openTs = null, lastFlowTs = null, lastTs = null, gapInCycle = false;
let gas = 0, flowRate = 0, flowRateTs = null, lineMax = -Infinity, atOpen = null, prevEnd = null;
const cycles = [];
let rows = 0, outOfOrder = 0, blips = 0;

function isFlowing() { return (Number(last[T.valve]) > 1) || (Number(last[T.flow]) > flowOn); }

function closeCycle(endTs) {
  // gas: integrate the flow rate up to the close
  // the rate in force since the last flow reading, up to the close (readings after the close are not this cycle's)
  if (flowRateTs !== null && endTs > flowRateTs) gas += flowRate * (endTs - flowRateTs) / 86400;
  const c = {
    closeTs: prevEnd ? prevEnd.endTs : null, openTs, endTs,
    casingOpen: atOpen.casing, lineOpen: atOpen.line, tubingOpen: atOpen.tubing,
    casingEnd: last[T.casing], lineEnd: last[T.line], tubingEnd: last[T.tubing], lineMax: Number.isFinite(lineMax) ? lineMax : undefined,
    gas: Math.round(gas * 1000) / 1000,
  };
  // a blip of the valve with no gas (under --min-flow) is not a cycle: the shut-in carries on
  if (endTs - openTs < minFlow && gas < 0.001 && prevEnd) { blips++; return; }
  const ok = prevEnd && !gapInCycle && !prevEnd.gapAfter && c.openTs - c.closeTs >= minShut;
  if (ok) cycles.push(c);
  prevEnd = { endTs, gapAfter: false };
}

function onReading(ts, tag, v) {
  if (lastTs !== null && ts < lastTs - 1) { outOfOrder++; return; }
  if (lastTs !== null && ts - lastTs > maxGap) { gapInCycle = flowing; if (prevEnd && !flowing) prevEnd.gapAfter = true; }
  lastTs = ts;
  // gas integration uses the rate in force until this reading
  if (tag === T.flow) { if (flowing && flowRateTs !== null) gas += flowRate * (ts - flowRateTs) / 86400; flowRate = Math.max(0, v); flowRateTs = ts; }
  last[tag] = v;
  if (flowing && tag === T.line) lineMax = Math.max(lineMax, v);
  const f = isFlowing();
  if (f) {
    if (!flowing) {
      // re-opened: a brief dip doesn't end the cycle
      if (openTs !== null && lastFlowTs !== null && ts - lastFlowTs < minShut && !gapInCycle) { flowing = true; }
      else {
        if (openTs !== null && lastFlowTs !== null) closeCycle(lastFlowTs);
        flowing = true; openTs = ts; gas = 0; flowRateTs = ts; flowRate = Math.max(0, Number(last[T.flow]) || 0); lineMax = Number(last[T.line]) || -Infinity; gapInCycle = false;
        atOpen = { casing: last[T.casing], line: last[T.line], tubing: last[T.tubing] };
      }
    }
    lastFlowTs = ts;
  } else if (flowing) {
    flowing = false;   // may resume within --min-shut
  }
}

const userSet = new Set(['valve', 'flow', 'casing', 'line', 'tubing'].filter((k) => process.argv.includes('--' + k)));
function readFile(f) {
  const text = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  let lines = text.split(/\r?\n/);
  // wide export: the header is the first row starting with Time / Date Time (report lines above it are skipped)
  const hi = lines.slice(0, 20).findIndex((l) => /^(date ?)?time\s*,/i.test(l) && l.split(',').length > 3);
  if (hi >= 0) { lines = lines.slice(hi); return readWide(lines, lines[0].split(',').map((h) => h.trim())); }
  for (const line of lines) {
    if (!line) continue;
    const i = line.indexOf(','), j = line.indexOf(',', i + 1);
    if (i < 0 || j < 0) continue;
    const ts = toTs(line.slice(0, i)), v = Number(line.slice(j + 1));
    if (!Number.isFinite(ts) || !Number.isFinite(v)) continue;
    rows++;
    onReading(ts, line.slice(i + 1, j).trim(), v);
  }
}

function readWide(lines, head) {
  const names = head.map((h) => h.replace(/\s*\([^)]*\)\s*$/, '').trim());
  const find = (re) => names.find((n) => re.test(n));
  // map this export's columns onto the converter's tags, unless named on the command line
  const auto = { flow: find(/^flow ?rate/i), casing: find(/^casing/i), line: find(/^line/i), tubing: find(/^tubing/i), valve: find(/valve|bpcv/i) };
  for (const [k, v] of Object.entries(auto)) if (!userSet.has(k) && v) T[k] = v;
  if (!userSet.has('valve') && !auto.valve) T.valve = '\u0000none';
  if (!names.includes(T.flow) && !names.includes(T.valve)) { console.error(`No flow or valve column found. Columns: ${names.join(', ')}`); process.exit(1); }
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const c = line.split(',');
    const ts = toTs(c[0]);
    if (!Number.isFinite(ts)) continue;
    const vals = c.slice(1).map(Number);
    if (vals.every((x) => x === 0)) { downRows++; continue; }   // RTU down: leave a gap
    if (lastTs !== null && ts === lastTs) continue;             // repeated timestamp
    rows++;
    // feed the casing, line and tubing first, so a cycle opening on this row sees this row's pressures
    const order = names.map((n, i) => i).filter((i) => i > 0).sort((a, b) => (names[a] === T.flow || names[a] === T.valve) - (names[b] === T.flow || names[b] === T.valve));
    for (const i of order) if (Number.isFinite(vals[i - 1])) onReading(ts, names[i], vals[i - 1]);
  }
}
let downRows = 0;

for (const f of files) readFile(f);
if (flowing === false && openTs !== null && lastFlowTs !== null && lastTs - lastFlowTs >= minShut) closeCycle(lastFlowTs);

const iso = (t) => new Date(t * 1000).toISOString().slice(0, 19) + 'Z';
const r1 = (x) => (x === undefined || x === null || !Number.isFinite(Number(x)) ? '' : Math.round(Number(x) * 10) / 10);
const head = ['well', 'closeTs', 'openTs', 'endTs', 'shutInMin', 'flowMin', 'arrival', 'casingOpen', 'tubingOpen', 'lineOpen', 'casingEnd', 'tubingEnd', 'lineEnd', 'lineMax', 'gas', 'flowAvg', 'end'];
const q = (s) => (/[",\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
const lines = [head.join(',')];
for (const c of cycles) {
  const flowMin = (c.endTs - c.openTs) / 60;
  lines.push([q(well), iso(c.closeTs), iso(c.openTs), iso(c.endTs), r1((c.openTs - c.closeTs) / 60), r1(flowMin), 'none',
    r1(c.casingOpen), r1(c.tubingOpen), r1(c.lineOpen), r1(c.casingEnd), r1(c.tubingEnd), r1(c.lineEnd), r1(c.lineMax), c.gas, flowMin > 0 ? r1(c.gas / flowMin * 1440) : '', 'valve'].join(','));
}
if (out) fs.writeFileSync(out, lines.join('\n') + '\n'); else process.stdout.write(lines.join('\n') + '\n');

const days = cycles.length ? (cycles[cycles.length - 1].openTs - cycles[0].openTs) / 86400 : 0;
const med = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
console.error(`${well}: ${files.length} files, ${rows} readings${outOfOrder ? `, ${outOfOrder} out of order skipped` : ''}${downRows ? `, ${downRows} all-zero rows (RTU down) left as gaps` : ''}${blips ? `, ${blips} valve blips under ${minFlow / 60} min ignored` : ''} → ${cycles.length} cycles over ${days.toFixed(0)} days`
  + (cycles.length ? ` (${(cycles.length / Math.max(days, 1)).toFixed(1)}/day, median shut-in ${r1(med(cycles.map((c) => (c.openTs - c.closeTs) / 60)))} min, median flow ${r1(med(cycles.map((c) => (c.endTs - c.openTs) / 60)))} min, gas ${r1(cycles.reduce((a, c) => a + c.gas, 0) / Math.max(days, 1))} E3m3/d)` : ''));
