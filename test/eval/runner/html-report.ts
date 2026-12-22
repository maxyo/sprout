import fs from 'node:fs';
import path from 'node:path';
import type {EvalReport} from './report';

const REPORT_LOGO_SVG_BASE64 = fs.readFileSync(
    path.resolve(__dirname, '../../../logo.svg'),
).toString('base64');

const REPORT_STYLES = `
:root {
  color-scheme: dark;
  --bg: #030914;
  --bg-soft: #06121e;
  --surface: #091522;
  --surface-raised: #0d1c2b;
  --surface-muted: #07111c;
  --border: #1c3445;
  --border-strong: #2b5660;
  --text: #e9fbff;
  --muted: #8ca8b9;
  --accent: #47f0d1;
  --accent-strong: #22cfe4;
  --accent-soft: #0b3033;
  --passed: #65f3a5;
  --passed-soft: #0d3025;
  --failed: #ff718b;
  --failed-soft: #371725;
  --skipped: #ffc45e;
  --skipped-soft: #342811;
  --inconclusive: #a4b7c5;
  --inconclusive-soft: #192633;
  --shadow: 0 22px 65px rgba(0, 0, 0, 0.34);
  --shadow-accent: 0 18px 55px rgba(34, 207, 228, 0.12);
  --ease-out: cubic-bezier(0.22, 1, 0.36, 1);
  --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
}

* { box-sizing: border-box; }

html { min-height: 100%; background: var(--bg); }

body {
  position: relative;
  margin: 0;
  min-width: 320px;
  min-height: 100vh;
  overflow-x: hidden;
  background:
    radial-gradient(circle at 84% 5%, rgba(34, 207, 228, 0.16), transparent 32rem),
    radial-gradient(circle at 10% 32%, rgba(71, 240, 209, 0.09), transparent 29rem),
    linear-gradient(155deg, #030914 0%, #06111c 48%, #02070f 100%);
  color: var(--text);
  font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.45;
}

body::before {
  position: fixed;
  z-index: 0;
  inset: 0;
  pointer-events: none;
  content: "";
  background-image:
    linear-gradient(rgba(87, 223, 215, 0.025) 1px, transparent 1px),
    linear-gradient(90deg, rgba(87, 223, 215, 0.025) 1px, transparent 1px);
  background-size: 34px 34px;
  mask-image: radial-gradient(circle at 50% 28%, black 0%, transparent 76%);
}

body::after {
  position: fixed;
  z-index: 0;
  top: -16rem;
  right: -13rem;
  width: 34rem;
  height: 34rem;
  border-radius: 50%;
  pointer-events: none;
  content: "";
  background: radial-gradient(circle, rgba(52, 231, 202, 0.15), rgba(19, 123, 156, 0.04) 45%, transparent 68%);
  filter: blur(16px);
  animation: sprout-ambient 12s ease-in-out infinite alternate;
}

button, input, select { font: inherit; }
button, select { cursor: pointer; }

.shell {
  position: relative;
  z-index: 1;
  width: min(1480px, calc(100% - 32px));
  margin: 0 auto;
  padding: 32px 0 64px;
}

.hero {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 132px;
  gap: 24px;
  align-items: center;
  overflow: hidden;
  margin-bottom: 20px;
  padding: 27px 28px;
  border: 1px solid var(--border);
  border-radius: 24px;
  background:
    linear-gradient(120deg, rgba(12, 30, 43, 0.97), rgba(6, 16, 27, 0.9)),
    var(--surface);
  box-shadow: var(--shadow), inset 0 1px rgba(143, 255, 237, 0.05);
  animation: sprout-enter 520ms var(--ease-out) both;
}

.hero::before {
  position: absolute;
  top: -13rem;
  right: -6rem;
  width: 29rem;
  height: 29rem;
  border-radius: 50%;
  content: "";
  background: radial-gradient(circle, rgba(41, 227, 218, 0.18), rgba(32, 137, 173, 0.045) 48%, transparent 70%);
  pointer-events: none;
}

.hero::after {
  position: absolute;
  right: 145px;
  bottom: 0;
  left: 28px;
  height: 1px;
  content: "";
  background: linear-gradient(90deg, var(--accent), rgba(34, 207, 228, 0.12), transparent 86%);
  opacity: 0.62;
}

.hero-copy, .brand-lockup { position: relative; z-index: 1; }

.brand-lockup {
  display: grid;
  justify-items: center;
  gap: 10px;
}

.logo-medallion {
  position: relative;
  width: 112px;
  aspect-ratio: 1;
  border: 1px solid rgba(106, 255, 229, 0.34);
  border-radius: 28px;
  background: #020711;
  box-shadow:
    0 0 0 7px rgba(43, 230, 211, 0.035),
    0 0 42px rgba(47, 239, 218, 0.22),
    inset 0 0 25px rgba(25, 175, 194, 0.08);
  animation: sprout-logo-pulse 5.6s ease-in-out infinite;
}

.logo-medallion::before {
  position: absolute;
  inset: -7px;
  border: 1px solid rgba(71, 240, 209, 0.13);
  border-radius: 34px;
  content: "";
  animation: sprout-halo 5.6s ease-in-out infinite;
}

.brand-logo {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background-image: var(--brand-logo);
  background-position: center;
  background-repeat: no-repeat;
  background-size: cover;
}

.brand-lockup .status-badge {
  justify-content: center;
  min-width: 102px;
}

.eyebrow {
  margin-bottom: 7px;
  color: var(--accent);
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

h1, h2, h3, p { margin-top: 0; }
h1 {
  margin-bottom: 8px;
  font-size: clamp(30px, 4vw, 48px);
  line-height: 1.02;
  letter-spacing: -0.04em;
  text-wrap: balance;
}
h2 { margin-bottom: 14px; font-size: 20px; }
h3 { margin-bottom: 10px; font-size: 15px; }

.subtitle { max-width: 720px; margin: 0; color: var(--muted); }
.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 7px 18px;
  margin-top: 14px;
  color: var(--muted);
  font-size: 13px;
}
.meta-line code { color: #c7fff7; font-family: var(--mono); }

.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 8px 14px;
  border: 1px solid currentColor;
  border-radius: 999px;
  backdrop-filter: blur(10px);
  font-size: 12px;
  font-weight: 850;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.status-badge::before {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 12px currentColor;
  content: "";
}
.status-badge.passed { color: var(--passed); background: var(--passed-soft); }
.status-badge.failed { color: var(--failed); background: var(--failed-soft); }
.status-badge.skipped { color: var(--skipped); background: var(--skipped-soft); }
.status-badge.inconclusive { color: var(--inconclusive); background: var(--inconclusive-soft); }

.summary-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

.summary-card, .panel, .cell-card {
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--surface) 96%, transparent);
  box-shadow: var(--shadow);
}

.summary-card {
  position: relative;
  overflow: hidden;
  padding: 18px 19px;
  border-radius: 16px;
  transition:
    transform 180ms var(--ease-out),
    border-color 180ms ease,
    box-shadow 180ms ease;
  animation: sprout-enter 460ms var(--ease-out) both;
  animation-delay: 90ms;
}
.summary-card:nth-child(2) { animation-delay: 135ms; }
.summary-card:nth-child(3) { animation-delay: 180ms; }
.summary-card:nth-child(4) { animation-delay: 225ms; }
.summary-card::before {
  position: absolute;
  top: 0;
  right: 18px;
  left: 18px;
  height: 1px;
  content: "";
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  opacity: 0.54;
}
.summary-card:hover {
  transform: translateY(-3px);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-accent);
}
.summary-card.passed::before { background: linear-gradient(90deg, transparent, var(--passed), transparent); }
.summary-card.failed::before { background: linear-gradient(90deg, transparent, var(--failed), transparent); }
.summary-card.skipped::before { background: linear-gradient(90deg, transparent, var(--skipped), transparent); }
.summary-card .label { color: var(--muted); font-size: 12px; font-weight: 700; text-transform: uppercase; }
.summary-card .value { display: block; margin-top: 3px; font-size: 29px; font-weight: 820; letter-spacing: -0.04em; }
.summary-card.failed .value { color: var(--failed); }
.summary-card.passed .value { color: var(--passed); }
.summary-card.skipped .value { color: var(--skipped); }

.status-track {
  display: flex;
  min-height: 9px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--inconclusive-soft);
  margin-bottom: 20px;
  box-shadow: 0 0 24px rgba(53, 226, 207, 0.08);
  animation: sprout-enter 420ms var(--ease-out) 250ms both;
}
.status-track span {
  min-width: 0;
  transform-origin: left center;
  animation: sprout-track-grow 720ms var(--ease-out) 360ms both;
}
.status-track .passed { background: var(--passed); }
.status-track .failed { background: var(--failed); }
.status-track .skipped { background: var(--skipped); }

.panel {
  margin-bottom: 18px;
  padding: 18px;
  border-radius: 18px;
}

.toolbar-panel {
  background:
    linear-gradient(110deg, rgba(11, 28, 40, 0.96), rgba(7, 17, 28, 0.97)),
    var(--surface);
  animation: sprout-enter 480ms var(--ease-out) 210ms both;
}

.toolbar {
  display: grid;
  grid-template-columns: minmax(220px, 1fr) repeat(2, minmax(145px, 190px)) auto;
  gap: 10px;
  align-items: center;
}

.control {
  width: 100%;
  height: 40px;
  border: 1px solid var(--border);
  border-radius: 10px;
  outline: none;
  background: var(--surface-muted);
  color: var(--text);
  padding: 0 12px;
  transition: border-color 160ms ease, box-shadow 160ms ease, background 160ms ease;
}
.control:hover {
  border-color: var(--border-strong);
  background: var(--surface);
}
.control:focus-visible {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(71, 240, 209, 0.14), 0 0 24px rgba(34, 207, 228, 0.08);
}

.toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  white-space: nowrap;
  color: var(--muted);
  font-size: 13px;
  font-weight: 650;
}
.toggle input { width: 15px; height: 15px; accent-color: var(--accent); }

.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 12px;
}
.filter-chip {
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted);
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 700;
  transition:
    transform 150ms var(--ease-out),
    border-color 150ms ease,
    color 150ms ease,
    background 150ms ease,
    box-shadow 150ms ease;
}
.filter-chip:hover {
  transform: translateY(-1px);
  border-color: var(--border-strong);
  color: var(--text);
}
.filter-chip.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  box-shadow: 0 0 0 2px rgba(71, 240, 209, 0.07), 0 0 20px rgba(34, 207, 228, 0.09);
}

.results-heading {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: baseline;
  margin: 28px 0 10px;
  animation: sprout-enter 420ms var(--ease-out) 245ms both;
}
.results-heading h2 { margin: 0; }
.results-count { color: var(--muted); font-size: 13px; transition: opacity 120ms ease; }

.cell-header, .cell-row {
  display: grid;
  grid-template-columns: 88px minmax(210px, 1.35fr) minmax(150px, 0.9fr) 92px 160px 105px 160px 22px;
  gap: 12px;
  align-items: center;
}
.cell-header {
  padding: 0 18px 8px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}

.cell-list { display: grid; gap: 10px; }
.cell-card {
  position: relative;
  overflow: hidden;
  border-radius: 14px;
  transition:
    transform 180ms var(--ease-out),
    border-color 180ms ease,
    box-shadow 180ms ease;
  animation: sprout-cell-enter 460ms var(--ease-out) both;
  animation-delay: var(--row-delay, 260ms);
}
.cell-card::before {
  position: absolute;
  z-index: 2;
  top: 0;
  bottom: 0;
  left: 0;
  width: 3px;
  content: "";
  background: var(--inconclusive);
  box-shadow: 0 0 14px currentColor;
}
.cell-card[data-status="passed"]::before { background: var(--passed); }
.cell-card[data-status="failed"]::before { background: var(--failed); }
.cell-card[data-status="skipped"]::before { background: var(--skipped); }
.cell-card:hover {
  transform: translateY(-2px);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-accent);
}
.cell-card[open] {
  transform: none;
  border-color: color-mix(in srgb, var(--accent) 52%, var(--border));
  box-shadow: 0 20px 58px rgba(0, 0, 0, 0.3), 0 0 34px rgba(34, 207, 228, 0.07);
}
.cell-card.hidden { display: none; }
.cell-card > summary {
  list-style: none;
  cursor: pointer;
  outline: none;
}
.cell-card > summary:focus-visible,
.nested-details > summary:focus-visible,
.filter-chip:focus-visible {
  border-radius: 10px;
  box-shadow: inset 0 0 0 2px var(--accent), 0 0 0 3px rgba(71, 240, 209, 0.1);
}
.cell-card > summary::-webkit-details-marker { display: none; }
.cell-row {
  min-height: 68px;
  padding: 12px 18px 12px 20px;
  transition: background 160ms ease;
}
.cell-row:hover { background: color-mix(in srgb, var(--surface-raised) 76%, transparent); }
.cell-row .primary { overflow: hidden; }
.cell-row .case-name {
  overflow: hidden;
  color: var(--text);
  font-weight: 760;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cell-row .case-description {
  overflow: hidden;
  margin-top: 2px;
  color: var(--muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.subject { font-size: 13px; }
.subject .kind { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; }
.provider { font-family: var(--mono); font-size: 12px; }
.metric { color: var(--muted); font-size: 12px; }
.metric strong { display: block; color: var(--text); font-size: 13px; }
.chevron { color: var(--accent); font-size: 18px; transition: transform 190ms var(--ease-out); }
.cell-card[open] .chevron { transform: rotate(90deg); }

.pass-bar {
  position: relative;
  height: 7px;
  margin-top: 5px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--inconclusive-soft);
}
.pass-bar .fill {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--accent-strong), var(--passed));
  transform-origin: left center;
  animation: sprout-track-grow 680ms var(--ease-out) 420ms both;
}
.pass-bar .threshold {
  position: absolute;
  top: -2px;
  bottom: -2px;
  width: 2px;
  background: var(--text);
  opacity: 0.65;
}

.cell-detail {
  border-top: 1px solid var(--border);
  background:
    radial-gradient(circle at 96% 0%, rgba(41, 220, 207, 0.055), transparent 22rem),
    var(--surface-muted);
  padding: 18px;
}
.cell-card[open] .cell-detail { animation: sprout-detail-reveal 220ms var(--ease-out) both; }
.detail-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.detail-section {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface) 96%, transparent);
  padding: 14px;
}
.detail-section.full { grid-column: 1 / -1; }
.muted { color: var(--muted); }
.small { font-size: 12px; }
.mono { font-family: var(--mono); overflow-wrap: anywhere; }

.tag-list { display: flex; flex-wrap: wrap; gap: 6px; }
.tag {
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 700;
}

.nested-details {
  margin-top: 9px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  transition: border-color 160ms ease, background 160ms ease;
}
.nested-details[open] { border-color: var(--border-strong); background: var(--surface-raised); }
.nested-details > summary {
  cursor: pointer;
  padding: 10px 12px;
  outline: none;
  font-size: 13px;
  font-weight: 720;
}
.nested-details > .nested-body { border-top: 1px solid var(--border); padding: 12px; }
.nested-details[open] > .nested-body { animation: sprout-detail-reveal 180ms var(--ease-out) both; }

.kv-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.kv {
  min-width: 0;
  border-radius: 8px;
  background: var(--surface-muted);
  padding: 8px 9px;
}
.kv .label { color: var(--muted); font-size: 10px; font-weight: 750; text-transform: uppercase; }
.kv .value { display: block; overflow-wrap: anywhere; font-size: 12px; font-weight: 670; }

.callout {
  margin: 9px 0;
  border-left: 4px solid var(--inconclusive);
  border-radius: 7px;
  background: var(--inconclusive-soft);
  padding: 10px 12px;
}
.callout.failed { border-color: var(--failed); background: var(--failed-soft); color: var(--failed); }
.callout.skipped { border-color: var(--skipped); background: var(--skipped-soft); color: var(--skipped); }
.callout strong { display: block; margin-bottom: 3px; }

.checks { display: grid; gap: 6px; }
.check-row {
  display: grid;
  grid-template-columns: 70px minmax(130px, 0.55fr) minmax(0, 1fr);
  gap: 9px;
  align-items: start;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 9px;
  font-size: 12px;
}
.check-row.check-pass .check-status { color: var(--passed); }
.check-row.check-fail { border-color: color-mix(in srgb, var(--failed) 45%, var(--border)); background: var(--failed-soft); }
.check-row.check-fail .check-status { color: var(--failed); }
.hide-passed-checks .check-row.check-pass { display: none; }

.section-intro {
  max-width: 920px;
  margin-bottom: 12px;
  color: var(--muted);
  font-size: 13px;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 9px;
}

.field-card {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-muted);
  padding: 10px;
}

.field-card > .field-label,
.field-row > .field-label {
  display: block;
  margin-bottom: 5px;
  color: var(--muted);
  font-size: 10px;
  font-weight: 790;
  letter-spacing: 0.055em;
  text-transform: uppercase;
}

.field-value {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--text);
  font-size: 12px;
}

.field-value.mono-value {
  color: #c9fff7;
  font-family: var(--mono);
  font-size: 11px;
}

.field-value.long-text { white-space: pre-wrap; }
.field-value.not-reported {
  color: var(--muted);
  font-style: italic;
}

.structured-object,
.structured-array {
  display: grid;
  gap: 7px;
}

.field-row {
  min-width: 0;
  border-left: 2px solid rgba(71, 240, 209, 0.14);
  padding: 5px 0 5px 10px;
}

.structured-array > .array-item {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface-raised) 72%, transparent);
  padding: 9px 10px;
}

.array-index {
  display: inline-flex;
  min-width: 22px;
  justify-content: center;
  margin: 0 7px 6px 0;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  padding: 2px 6px;
  font: 700 10px/1.35 var(--mono);
}

.empty-value {
  color: var(--muted);
  font-size: 12px;
  font-style: italic;
}

.subsection-heading {
  margin: 15px 0 8px;
  color: var(--text);
  font-size: 12px;
  font-weight: 780;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.step-list,
.telemetry-list,
.check-spec-list {
  display: grid;
  gap: 9px;
}

.step-card,
.telemetry-card,
.check-spec {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface-muted);
  padding: 11px;
}

.step-heading,
.telemetry-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
  margin-bottom: 9px;
}

.step-heading strong,
.telemetry-heading strong { font-size: 13px; }

.prompt-block,
.error-preview {
  border-left: 3px solid var(--accent);
  border-radius: 7px;
  background: rgba(6, 20, 29, 0.78);
  padding: 10px 11px;
  color: #dffcf7;
  font-size: 12px;
  white-space: pre-wrap;
}

.check-spec {
  display: grid;
  grid-template-columns: minmax(120px, 0.3fr) minmax(0, 1fr);
  gap: 9px;
  align-items: start;
}

.check-spec-kind {
  color: var(--accent);
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 720;
}

.token-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  margin-top: 9px;
}

.token-strip .kv { border: 1px solid rgba(71, 240, 209, 0.08); }

.fingerprint-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 7px;
  margin-top: 9px;
}

.fingerprint {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
  padding: 8px 9px;
}

.fingerprint strong {
  display: block;
  margin-bottom: 3px;
  color: var(--muted);
  font-size: 10px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.fingerprint code {
  display: block;
  overflow-wrap: anywhere;
  color: #c9fff7;
  font: 10px/1.45 var(--mono);
}

.error-preview {
  border-color: var(--failed);
  background: rgba(55, 23, 37, 0.62);
  color: #ffd8df;
}

.raw-note {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: 11px;
}

pre {
  max-height: 460px;
  margin: 7px 0 0;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-muted);
  color: var(--text);
  padding: 11px;
  font: 11px/1.5 var(--mono);
  tab-size: 2;
  white-space: pre-wrap;
  word-break: break-word;
}

.empty-state {
  display: grid;
  justify-items: center;
  gap: 12px;
  border: 1px solid var(--border);
  border-radius: 18px;
  padding: 46px 20px;
  background: radial-gradient(circle at 50% 10%, rgba(71, 240, 209, 0.08), transparent 18rem), var(--surface);
  text-align: center;
  color: var(--muted);
  animation: sprout-enter 420ms var(--ease-out) both;
}
.empty-state .logo-medallion {
  width: 86px;
  border-radius: 23px;
}
.empty-state strong { color: var(--text); font-size: 16px; }

.loading-state, .fatal-state {
  display: grid;
  min-height: min(620px, calc(100vh - 64px));
  place-items: center;
}

.loading-card, .fatal-card {
  display: grid;
  width: min(520px, 100%);
  justify-items: center;
  gap: 16px;
  padding: 36px;
  border: 1px solid var(--border);
  border-radius: 24px;
  background:
    radial-gradient(circle at 50% 0%, rgba(71, 240, 209, 0.1), transparent 19rem),
    var(--surface);
  box-shadow: var(--shadow);
  text-align: center;
  animation: sprout-enter 420ms var(--ease-out) both;
}

.loading-card p, .fatal-card p { margin: 0; color: var(--muted); }
.loading-card .logo-medallion, .fatal-card .logo-medallion { width: 96px; border-radius: 25px; }

.skeleton {
  width: min(310px, 100%);
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--inconclusive-soft);
}
.skeleton::after {
  display: block;
  width: 44%;
  height: 100%;
  content: "";
  background: linear-gradient(90deg, transparent, rgba(71, 240, 209, 0.42), transparent);
  animation: sprout-skeleton 1.35s ease-in-out infinite;
}
.skeleton.short { width: min(210px, 72%); }

.fatal-card { border-color: color-mix(in srgb, var(--failed) 45%, var(--border)); }
.fatal-card pre { width: 100%; text-align: left; }

.noscript-note {
  display: block;
  margin-top: 16px;
  color: var(--failed);
  text-align: center;
}

.footer {
  margin-top: 28px;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}

@keyframes sprout-ambient {
  from { transform: translate3d(0, 0, 0) scale(0.98); opacity: 0.72; }
  to { transform: translate3d(-2rem, 1.5rem, 0) scale(1.05); opacity: 1; }
}

@keyframes sprout-enter {
  from { transform: translateY(9px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

@keyframes sprout-logo-pulse {
  0%, 100% { box-shadow: 0 0 0 7px rgba(43, 230, 211, 0.035), 0 0 36px rgba(47, 239, 218, 0.17), inset 0 0 25px rgba(25, 175, 194, 0.08); }
  50% { box-shadow: 0 0 0 8px rgba(43, 230, 211, 0.055), 0 0 50px rgba(47, 239, 218, 0.28), inset 0 0 29px rgba(25, 175, 194, 0.12); }
}

@keyframes sprout-halo {
  0%, 100% { transform: scale(0.98); opacity: 0.45; }
  50% { transform: scale(1.035); opacity: 0.9; }
}

@keyframes sprout-track-grow {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}

@keyframes sprout-cell-enter {
  from { transform: translateY(8px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

@keyframes sprout-detail-reveal {
  from { transform: translateY(-4px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

@keyframes sprout-skeleton {
  from { transform: translateX(-120%); }
  to { transform: translateX(330%); }
}

@media (max-width: 1050px) {
  .cell-header { display: none; }
  .cell-row {
    grid-template-columns: 88px minmax(180px, 1fr) 130px 80px 140px 22px;
  }
  .cell-row .latency, .cell-row .tokens { display: none; }
}

@media (max-width: 760px) {
  .shell { width: min(100% - 20px, 1480px); padding-top: 20px; }
  .hero { grid-template-columns: 1fr; gap: 12px; }
  .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .toolbar { grid-template-columns: 1fr; }
  .cell-row {
    grid-template-columns: 80px minmax(0, 1fr) 22px;
    gap: 9px;
    padding: 12px;
  }
  .cell-row .subject, .cell-row .provider, .cell-row .pass-rate,
  .cell-row .latency, .cell-row .tokens { display: none; }
  .detail-grid { grid-template-columns: 1fr; }
  .detail-section.full { grid-column: auto; }
  .kv-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .check-row { grid-template-columns: 65px 1fr; }
  .check-detail { grid-column: 1 / -1; }
  .check-spec { grid-template-columns: 1fr; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    scroll-behavior: auto !important;
    animation-duration: 0.001ms !important;
    animation-delay: 0ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}

@media print {
  :root {
    --bg: #fff;
    --surface: #fff;
    --surface-raised: #fff;
    --surface-muted: #f7f8fa;
    --border: #cdd5dd;
    --text: #111827;
    --muted: #4b5563;
    --accent: #087f73;
  }
  body { background: #fff; }
  body::before, body::after, .hero::before { display: none; }
  .shell { width: 100%; padding: 0; }
  .toolbar-panel, .footer { display: none; }
  .summary-card, .panel, .cell-card { box-shadow: none; break-inside: avoid; }
}
`;

const REPORT_SCRIPT = `
(function () {
  "use strict";

  var NOT_REPORTED = "Not reported";
  var app = document.getElementById("app");
  var report = null;
  var caseDefinitions = [];
  var caseById = new Map();
  var activeStatus = "all";
  var renderedCards = [];

  function decodeReport() {
    var dataNode = document.getElementById("eval-report-data");
    if (!dataNode) throw new Error("Embedded eval report data is missing.");
    var bytes = Uint8Array.from(atob((dataNode.textContent || "").trim()), function (char) {
      return char.charCodeAt(0);
    });
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }

  function append(parent) {
    for (var index = 1; index < arguments.length; index += 1) {
      var child = arguments[index];
      if (child) parent.appendChild(child);
    }
    return parent;
  }

  function logoMedallion() {
    var medallion = node("div", "logo-medallion");
    var logo = node("span", "brand-logo");
    logo.setAttribute("aria-hidden", "true");
    medallion.appendChild(logo);
    return medallion;
  }

  function formatNumber(value) {
    return typeof value === "number" && Number.isFinite(value)
      ? new Intl.NumberFormat("en-US").format(value)
      : NOT_REPORTED;
  }

  function formatPercent(value) {
    return typeof value === "number" && Number.isFinite(value)
      ? Math.round(value * 100) + "%"
      : NOT_REPORTED;
  }

  function formatDuration(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return NOT_REPORTED;
    if (value < 1000) return Math.round(value) + " ms";
    if (value < 60000) return (value / 1000).toFixed(value < 10000 ? 1 : 0) + " s";
    return (value / 60000).toFixed(1) + " min";
  }

  function formatDate(value) {
    var date = new Date(value);
    return Number.isNaN(date.getTime()) ? NOT_REPORTED : date.toLocaleString();
  }

  function pretty(value) {
    if (value === undefined) return NOT_REPORTED;
    try {
      return JSON.stringify(value, null, 2);
    } catch (error) {
      return String(value);
    }
  }

  function humanize(value) {
    return String(value)
      .replace(/[_-]+/g, " ")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/^./, function (character) { return character.toUpperCase(); });
  }

  function isMonoField(name, value) {
    var key = String(name || "").toLowerCase();
    var text = String(value || "");
    return key.includes("hash")
      || key.includes("digest")
      || key.endsWith("id")
      || key.includes("path")
      || key.includes("revision")
      || /^sha256:/u.test(text);
  }

  function primitiveValue(value, fieldName) {
    if (value === null || value === undefined) {
      return node("span", "field-value not-reported", NOT_REPORTED);
    }
    if (typeof value === "boolean") {
      return node("span", "field-value", value ? "Yes" : "No");
    }
    var text = String(value);
    var className = "field-value";
    if (isMonoField(fieldName, value)) className += " mono-value";
    if (text.includes("\\n") || text.length > 120) className += " long-text";
    return node("span", className, text);
  }

  function structuredValue(value, fieldName, depth) {
    var level = depth || 0;
    if (value === null || value === undefined || typeof value !== "object") {
      return primitiveValue(value, fieldName);
    }
    if (Array.isArray(value)) {
      if (value.length === 0) return node("span", "empty-value", "Empty list");
      var list = node("div", "structured-array");
      value.forEach(function (item, index) {
        var card = node("div", "array-item");
        card.appendChild(node("span", "array-index", String(index + 1)));
        card.appendChild(structuredValue(item, fieldName, level + 1));
        list.appendChild(card);
      });
      return list;
    }
    var entries = Object.entries(value);
    if (entries.length === 0) return node("span", "empty-value", "Empty object");
    var object = node("div", "structured-object");
    entries.forEach(function (entry) {
      var row = node("div", "field-row");
      append(
        row,
        node("span", "field-label", humanize(entry[0])),
        structuredValue(entry[1], entry[0], level + 1)
      );
      object.appendChild(row);
    });
    return object;
  }

  function fieldCard(label, value, fieldName) {
    var card = node("div", "field-card");
    append(
      card,
      node("span", "field-label", label),
      structuredValue(value, fieldName || label, 0)
    );
    return card;
  }

  function fieldGrid(entries) {
    var grid = node("div", "field-grid");
    entries.forEach(function (entry) {
      grid.appendChild(fieldCard(entry[0], entry[1], entry[2]));
    });
    return grid;
  }

  function nestedSection(title, content, open) {
    var details = node("details", "nested-details");
    details.open = Boolean(open);
    append(
      details,
      node("summary", "", title),
      append(node("div", "nested-body"), content)
    );
    return details;
  }

  function clampPercent(value) {
    var numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(100, numeric * 100));
  }

  function statusClass(status) {
    return status === "passed" || status === "failed" || status === "skipped"
      ? status
      : "inconclusive";
  }

  function statusBadge(status, label) {
    return node("span", "status-badge " + statusClass(status), label || status);
  }

  function overallStatus() {
    var totals = report.totals || {};
    var cells = Number(totals.cells) || 0;
    var failed = Number(totals.failed) || 0;
    var passed = Number(totals.passed) || 0;
    if (cells === 0 || (failed === 0 && passed === 0)) {
      return {status: "inconclusive", label: "Inconclusive"};
    }
    return failed > 0
      ? {status: "failed", label: "Failed"}
      : {status: "passed", label: "Passed"};
  }

  function metadataItem(label, value, useCode) {
    var item = node("span");
    append(item, node("strong", "", label + ": "));
    append(item, node(useCode ? "code" : "span", "", value));
    return item;
  }

  function summaryCard(label, value, className) {
    var card = node("div", "summary-card " + (className || ""));
    append(card, node("span", "label", label), node("span", "value", value));
    return card;
  }

  function renderHeader() {
    var hero = node("header", "hero");
    var copy = node("div", "hero-copy");
    var status = overallStatus();
    append(
      copy,
      node("div", "eyebrow", "Sprout eval report"),
      node("h1", "", "Evaluation run"),
      node("p", "subtitle", "Standalone results for one immutable eval execution.")
    );
    var meta = node("div", "meta-line");
    var started = new Date(report.startedAt).getTime();
    var finished = new Date(report.finishedAt).getTime();
    var elapsed = Number.isFinite(started) && Number.isFinite(finished)
      ? Math.max(0, finished - started)
      : null;
    append(
      meta,
      metadataItem("Started", formatDate(report.startedAt), false),
      metadataItem("Duration", formatDuration(elapsed), false),
      metadataItem("Commit", report.gitCommit ? String(report.gitCommit).slice(0, 12) : NOT_REPORTED, true),
      metadataItem("Runtime", report.runtimeMode || NOT_REPORTED, false),
      metadataItem("Schema", "v" + String(report.schemaVersion), false)
    );
    copy.appendChild(meta);
    var brand = node("div", "brand-lockup");
    append(brand, logoMedallion(), statusBadge(status.status, status.label));
    append(hero, copy, brand);
    app.appendChild(hero);

    var totals = report.totals || {};
    var grid = node("section", "summary-grid");
    append(
      grid,
      summaryCard("Cells", formatNumber(totals.cells)),
      summaryCard("Passed", formatNumber(totals.passed), "passed"),
      summaryCard("Failed", formatNumber(totals.failed), "failed"),
      summaryCard("Skipped", formatNumber(totals.skipped), "skipped")
    );
    app.appendChild(grid);

    var track = node("div", "status-track");
    var total = Math.max(1, Number(totals.cells) || 0);
    ["passed", "failed", "skipped"].forEach(function (key) {
      var segment = node("span", key);
      segment.style.width = Math.max(0, (Number(totals[key]) || 0) / total * 100) + "%";
      segment.title = key + ": " + String(Number(totals[key]) || 0);
      track.appendChild(segment);
    });
    app.appendChild(track);
  }

  function option(value, label) {
    var item = node("option", "", label);
    item.value = value;
    return item;
  }

  function renderFilters() {
    var panel = node("section", "panel toolbar-panel");
    var toolbar = node("div", "toolbar");
    var search = node("input", "control");
    search.type = "search";
    search.placeholder = "Search cases, subjects, errors, checks…";
    search.setAttribute("aria-label", "Search report");

    var provider = node("select", "control");
    provider.setAttribute("aria-label", "Filter by provider");
    provider.appendChild(option("all", "All providers"));
    Array.from(new Set((report.cells || []).map(function (cell) {
      return String(cell.provider);
    }))).sort().forEach(function (value) {
      provider.appendChild(option(value, value));
    });

    var subjectKind = node("select", "control");
    subjectKind.setAttribute("aria-label", "Filter by subject kind");
    append(
      subjectKind,
      option("all", "All subjects"),
      option("agent", "Agents"),
      option("workflow", "Workflows")
    );

    var checkToggle = node("label", "toggle");
    var checkInput = node("input");
    checkInput.type = "checkbox";
    append(checkToggle, checkInput, node("span", "", "Failed checks only"));
    append(toolbar, search, provider, subjectKind, checkToggle);
    panel.appendChild(toolbar);

    var chips = node("div", "filter-chips");
    ["all", "failed", "passed", "skipped"].forEach(function (status) {
      var chip = node("button", "filter-chip" + (status === "all" ? " active" : ""), status);
      chip.type = "button";
      chip.dataset.status = status;
      chip.addEventListener("click", function () {
        activeStatus = status;
        Array.from(chips.querySelectorAll(".filter-chip")).forEach(function (candidate) {
          candidate.classList.toggle("active", candidate === chip);
        });
        applyFilters();
      });
      chips.appendChild(chip);
    });
    panel.appendChild(chips);
    app.appendChild(panel);

    search.addEventListener("input", applyFilters);
    provider.addEventListener("change", applyFilters);
    subjectKind.addEventListener("change", applyFilters);
    checkInput.addEventListener("change", function () {
      document.body.classList.toggle("hide-passed-checks", checkInput.checked);
    });

    return {
      search: search,
      provider: provider,
      subjectKind: subjectKind,
    };
  }

  function renderEnvironment() {
    var details = node("details", "panel");
    var summary = node("summary", "", "Environment & provenance");
    summary.style.cursor = "pointer";
    summary.style.fontWeight = "750";
    var body = node("div", "nested-body");
    body.appendChild(fieldGrid([
      ["Application image", report.image, "image"],
      ["Application image ID", report.imageId, "imageId"],
      ["Worker image", report.workerImage, "workerImage"],
      ["Worker image ID", report.workerImageId, "workerImageId"],
      ["Node.js", report.nodeVersion, "nodeVersion"],
      ["Git commit", report.gitCommit, "gitCommit"],
      ["Requested runtime", report.runtimeMode, "runtimeMode"],
      ["Report schema", "v" + String(report.schemaVersion), "schemaVersion"],
    ]));
    body.appendChild(node("div", "subsection-heading", "Active filters"));
    body.appendChild(structuredValue(report.filters || {}, "filters", 0));
    append(details, summary, body);
    app.appendChild(details);
  }

  function jsonBlock(value) {
    return node("pre", "", pretty(value));
  }

  function metricBlock(label, value) {
    var block = node("div", "kv");
    append(block, node("span", "label", label), node("span", "value", value));
    return block;
  }

  function tokenSummary(tokens) {
    if (!tokens) return NOT_REPORTED;
    if (tokens.input === null && tokens.cachedInput === null && tokens.output === null) {
      return NOT_REPORTED;
    }
    return [
      formatNumber(tokens.input),
      formatNumber(tokens.cachedInput),
      formatNumber(tokens.output),
    ].join(" / ");
  }

  function tokenCaption(tokens, trials) {
    if (tokens && (tokens.input !== null || tokens.cachedInput !== null || tokens.output !== null)) {
      return "input / cached / output";
    }
    var items = Array.isArray(trials) ? trials : [];
    return items.length > 0 && items.every(function (trial) {
      return Boolean(trial.error) || trial.workflowOutcome && trial.workflowOutcome.status !== "completed";
    })
      ? "run failed before usage"
      : "provider did not report usage";
  }

  function renderPassRate(cell) {
    var container = node("div", "pass-rate metric");
    var value = cell.passRate === null || cell.passRate === undefined
      ? NOT_REPORTED
      : formatPercent(cell.passRate) + " / " + formatPercent(cell.passThreshold);
    container.appendChild(node("strong", "", value));
    var bar = node("div", "pass-bar");
    var fill = node("div", "fill");
    fill.style.width = clampPercent(cell.passRate) + "%";
    var threshold = node("span", "threshold");
    threshold.style.left = "calc(" + clampPercent(cell.passThreshold) + "% - 1px)";
    append(bar, fill, threshold);
    container.appendChild(bar);
    return container;
  }

  function caseSearchText(cell, definition) {
    return pretty({cell: cell, definition: definition}).toLowerCase();
  }

  function createCellCard(cell) {
    var definition = caseById.get(cell.caseId) || null;
    var details = node("details", "cell-card");
    details.dataset.status = String(cell.status || "");
    details.dataset.provider = String(cell.provider || "");
    details.dataset.subjectKind = String(cell.subject && cell.subject.kind || "");
    details.dataset.search = caseSearchText(cell, definition);

    var summary = node("summary", "cell-row");
    append(
      summary,
      statusBadge(cell.status, cell.status),
      append(
        node("div", "primary"),
        node("div", "case-name", cell.caseId),
        node("div", "case-description", definition && definition.description
          ? definition.description
          : "No case description recorded")
      ),
      append(
        node("div", "subject"),
        node("span", "kind", cell.subject && cell.subject.kind || NOT_REPORTED),
        node("span", "", cell.subject && cell.subject.name || NOT_REPORTED)
      ),
      node("div", "provider", cell.provider || NOT_REPORTED),
      renderPassRate(cell),
      append(
        node("div", "latency metric"),
        node("strong", "", cell.latencyMs ? formatDuration(cell.latencyMs.p50) : NOT_REPORTED),
        node("span", "", "p50")
      ),
      append(
        node("div", "tokens metric"),
        node("strong", "", tokenSummary(cell.tokens)),
        node("span", "", tokenCaption(cell.tokens, cell.trials))
      ),
      node("div", "chevron", "›")
    );
    details.appendChild(summary);

    var detail = node("div", "cell-detail");
    detail.dataset.rendered = "false";
    details.appendChild(detail);
    details.addEventListener("toggle", function () {
      if (details.open && detail.dataset.rendered !== "true") {
        renderCellDetails(detail, cell, definition);
        detail.dataset.rendered = "true";
      }
    });
    return details;
  }

  function section(title, full) {
    var container = node("section", "detail-section" + (full ? " full" : ""));
    container.appendChild(node("h3", "", title));
    return container;
  }

  function renderCheckSpec(check, index) {
    var row = node("div", "check-spec");
    var details = Object.fromEntries(Object.entries(check || {}).filter(function (entry) {
      return entry[0] !== "kind";
    }));
    append(
      row,
      node(
        "div",
        "check-spec-kind",
        String(index + 1) + ". " + String(check && check.kind || "unknown check")
      ),
      structuredValue(details, "check", 0)
    );
    return row;
  }

  function renderCheckSpecs(checks) {
    var items = Array.isArray(checks) ? checks : [];
    if (items.length === 0) return node("p", "empty-value", "No expected checks.");
    var list = node("div", "check-spec-list");
    items.forEach(function (check, index) {
      list.appendChild(renderCheckSpec(check, index));
    });
    return list;
  }

  function renderDefinitionStep(step, index) {
    var card = node("article", "step-card");
    var heading = node("div", "step-heading");
    append(
      heading,
      node("strong", "", "Step " + String(index + 1)),
      node(
        "span",
        "tag",
        String(Array.isArray(step && step.checks) ? step.checks.length : 0) + " checks"
      )
    );
    append(card, heading, node("div", "prompt-block", step && step.prompt || NOT_REPORTED));
    if (step && step.approvals) {
      card.appendChild(node("div", "subsection-heading", "Approval script"));
      card.appendChild(structuredValue(step.approvals, "approvals", 0));
    }
    card.appendChild(node("div", "subsection-heading", "Expected checks"));
    card.appendChild(renderCheckSpecs(step && step.checks));
    return card;
  }

  function renderCaseDefinition(definition) {
    var container = section("Case definition", true);
    if (!definition) {
      container.appendChild(node("p", "muted", "No case definition was recorded."));
      return container;
    }
    container.appendChild(node("p", "section-intro", definition.description || "No description."));
    var tags = node("div", "tag-list");
    (definition.suites || []).forEach(function (suite) {
      tags.appendChild(node("span", "tag", suite));
    });
    if (tags.childNodes.length > 0) container.appendChild(tags);

    var matrix = definition.matrix || {};
    var subject = definition.type === "workflow"
      ? definition.workflow && definition.workflow.name
      : Array.isArray(matrix.agents) ? matrix.agents.join(", ") : NOT_REPORTED;
    container.appendChild(node("div", "subsection-heading", "Run contract"));
    container.appendChild(fieldGrid([
      ["Case ID", definition.id, "id"],
      ["Kind", definition.type, "type"],
      ["Subject", subject, "subject"],
      ["Providers", Array.isArray(matrix.providers) ? matrix.providers.join(", ") : NOT_REPORTED, "providers"],
      ["Trials", definition.trials, "trials"],
      ["Pass threshold", formatPercent(definition.passThreshold), "passThreshold"],
      ["Timeout", formatDuration(definition.timeoutMs), "timeoutMs"],
    ]));

    if (definition.vars && Object.keys(definition.vars).length > 0) {
      container.appendChild(node("div", "subsection-heading", "Template variables"));
      container.appendChild(structuredValue(definition.vars, "vars", 0));
    }

    if (definition.type === "agent") {
      container.appendChild(node("div", "subsection-heading", "Prompts & assertions"));
      var steps = node("div", "step-list");
      (definition.steps || []).forEach(function (step, index) {
        steps.appendChild(renderDefinitionStep(step, index));
      });
      if (steps.childNodes.length === 0) {
        steps.appendChild(node("p", "empty-value", "No agent steps."));
      }
      container.appendChild(steps);
    } else {
      container.appendChild(node("div", "subsection-heading", "Workflow inputs"));
      container.appendChild(structuredValue(definition.inputs || {}, "inputs", 0));
      container.appendChild(node("div", "subsection-heading", "Expected checks"));
      container.appendChild(renderCheckSpecs(definition.checks));
    }
    return container;
  }

  function renderProvenance(cell) {
    var container = section("Subject provenance", false);
    var provenance = cell.provenance || {};
    container.appendChild(fieldGrid([
      ["Source path", provenance.sourcePath, "sourcePath"],
      ["Source hash", provenance.configHash, "configHash"],
      ["Catalog snapshot", provenance.catalogSnapshotId, "catalogSnapshotId"],
      ["Catalog hash", provenance.catalogSnapshotHash, "catalogSnapshotHash"],
      ["Workflow graph", provenance.workflowGraphHash, "workflowGraphHash"],
    ]));
    return container;
  }

  function renderCellSummary(cell) {
    var container = section("Cell summary", false);
    var grid = node("div", "kv-grid");
    append(
      grid,
      metricBlock("Status", cell.status || NOT_REPORTED),
      metricBlock("Provider", cell.provider || NOT_REPORTED),
      metricBlock("Trials", formatNumber((cell.trials || []).length)),
      metricBlock("Pass rate", formatPercent(cell.passRate)),
      metricBlock("Threshold", formatPercent(cell.passThreshold)),
      metricBlock("Latency mean", cell.latencyMs ? formatDuration(cell.latencyMs.mean) : NOT_REPORTED),
      metricBlock("Latency max", cell.latencyMs ? formatDuration(cell.latencyMs.max) : NOT_REPORTED),
      metricBlock("Tokens I/C/O", tokenSummary(cell.tokens))
    );
    container.appendChild(grid);
    if (cell.skipReason) {
      var skipped = node("div", "callout skipped");
      append(skipped, node("strong", "", "Skipped"), node("span", "", cell.skipReason));
      container.appendChild(skipped);
    }
    return container;
  }

  function renderCheck(check) {
    var row = node("div", "check-row " + (check.ok ? "check-pass" : "check-fail"));
    var status = node("strong", "check-status", check.ok ? "Passed" : "Failed");
    var kind = node("span", "mono", "step " + String(check.step) + " · " + String(check.label || check.kind));
    var details = node("div", "check-detail");
    details.appendChild(node("div", "", check.detail || check.judgeReason || (check.ok ? "Check passed." : "Check failed.")));
    if (check.judgeProvider || check.judgeRunId !== undefined || check.judgeTokens) {
      details.appendChild(node(
        "div",
        "muted small",
        "Judge: " + String(check.judgeProvider || NOT_REPORTED)
          + " · run " + String(check.judgeRunId ?? NOT_REPORTED)
          + " · runtime " + String(check.judgeRequestedRuntimeMode || NOT_REPORTED)
          + " → " + String(check.judgeActualRuntimeMode || NOT_REPORTED)
          + " · tokens " + tokenSummary(check.judgeTokens)
      ));
    }
    append(row, status, kind, details);
    return row;
  }

  function cleanDiagnosticText(value) {
    return String(value || "")
      .replace(/<style\\b[^>]*>[\\s\\S]*?<\\/style>/giu, " ")
      .replace(/<script\\b[^>]*>[\\s\\S]*?<\\/script>/giu, " ")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\\\\[nrt]/gu, " ")
      .replace(/&(?:nbsp|#160);/giu, " ")
      .replace(/&amp;/giu, "&")
      .replace(/\\s+/gu, " ")
      .trim();
  }

  function diagnosticMessage(value) {
    if (!value || typeof value !== "object") return null;
    if (typeof value.result === "string" && (value.is_error || value.type === "result")) {
      return value.result;
    }
    if (typeof value.message === "string") return value.message;
    if (value.message && Array.isArray(value.message.content)) {
      var textContent = value.message.content.find(function (item) {
        return item && item.type === "text" && typeof item.text === "string";
      });
      if (textContent) return textContent.text;
    }
    if (value.error && typeof value.error.message === "string") return value.error.message;
    return null;
  }

  function summarizeRunnerError(error) {
    var raw = String(error || "");
    var unwrapped = raw;
    var payloadStart = raw.indexOf("{");
    if (payloadStart >= 0) {
      try {
        var payload = JSON.parse(raw.slice(payloadStart));
        if (payload && typeof payload.result === "string") unwrapped = payload.result;
      } catch (ignored) {
      }
    }
    var lines = unwrapped.split("\\n");
    var heading = cleanDiagnosticText(lines[0]);
    var structured = [];
    var plain = [];
    lines.forEach(function (line) {
      var candidate = line.replace(/^(?:stdout|stderr):\\s*/u, "").trim();
      if (!candidate) return;
      try {
        var message = diagnosticMessage(JSON.parse(candidate));
        if (message) structured.push(cleanDiagnosticText(message));
      } catch (ignored) {
        if (/(?:failed|error|forbidden|unauthori[sz]ed|timed out|request not allowed)/iu.test(candidate)) {
          plain.push(cleanDiagnosticText(candidate));
        }
      }
    });
    var salient = structured.find(function (item) {
      return /(?:authenticate|request not allowed|forbidden|unauthori[sz]ed|timed out)/iu.test(item);
    }) || structured[structured.length - 1] || plain[plain.length - 1] || "";
    var summary = heading;
    if (salient && salient !== heading) summary += " — " + salient;
    return summary.length > 700 ? summary.slice(0, 697) + "…" : summary;
  }

  function renderRunnerError(error) {
    var value = String(error || "");
    var preview = summarizeRunnerError(value);
    var container = node("div", "callout failed");
    append(
      container,
      node("strong", "", "Runner error"),
      node("div", "error-preview", preview || "The runner failed without an error message.")
    );
    if (value.length > preview.length || value.includes("\\n")) {
      container.appendChild(nestedSection(
        "Full runner log (" + formatNumber(value.length) + " characters)",
        jsonBlock(value),
        false
      ));
    }
    return container;
  }

  function renderExecutionInput(input) {
    var content = node("div");
    if (!input) {
      content.appendChild(node("p", "empty-value", "Execution input was not recorded."));
      return nestedSection("Exact execution input", content, false);
    }
    if (input.kind === "agent") {
      content.appendChild(fieldGrid([
        ["Kind", "Direct agent", "kind"],
        ["Agent", input.agentName, "agentName"],
        ["Requested runtime", input.requestedRuntimeMode, "requestedRuntimeMode"],
        ["Steps", Array.isArray(input.steps) ? input.steps.length : 0, "steps"],
      ]));
      var steps = node("div", "step-list");
      (input.steps || []).forEach(function (step, index) {
        var card = node("article", "step-card");
        var heading = node("div", "step-heading");
        append(
          heading,
          node("strong", "", "Step " + String(index + 1)),
          node("span", "tag", "Actual runtime: " + String(step.actualRuntimeMode || NOT_REPORTED))
        );
        append(card, heading, node("div", "prompt-block", step.prompt || NOT_REPORTED));
        if (step.approvals) {
          card.appendChild(node("div", "subsection-heading", "Approvals"));
          card.appendChild(structuredValue(step.approvals, "approvals", 0));
        }
        steps.appendChild(card);
      });
      if (steps.childNodes.length > 0) {
        content.appendChild(node("div", "subsection-heading", "Rendered prompts"));
        content.appendChild(steps);
      }
    } else {
      var inputs = input.inputs || {};
      content.appendChild(fieldGrid([
        ["Kind", "Workflow", "kind"],
        ["Workflow", input.workflowName, "workflowName"],
        ["Requested runtime", input.requestedRuntimeMode, "requestedRuntimeMode"],
        ["Top-level inputs", Object.keys(inputs).length, "inputs"],
      ]));
      content.appendChild(node("div", "subsection-heading", "Rendered inputs"));
      content.appendChild(structuredValue(inputs, "inputs", 0));
    }
    return nestedSection("Exact execution input", content, false);
  }

  function renderOutput(output) {
    var content = node("div");
    if (output === null || output === undefined) {
      content.appendChild(node("p", "empty-value", "No output was reported."));
    } else {
      content.appendChild(structuredValue(output, "output", 0));
    }
    return nestedSection("Output", content, false);
  }

  function renderWorkflowMetadata(workflow) {
    var content = node("div");
    if (!workflow) {
      content.appendChild(node("p", "empty-value", "No workflow metadata was reported."));
    } else {
      content.appendChild(fieldGrid([
        ["Workflow", workflow.name, "name"],
        ["Config ID", workflow.configId, "configId"],
        ["Catalog snapshot", workflow.catalogSnapshotId, "catalogSnapshotId"],
        ["Catalog hash", workflow.catalogSnapshotHash, "catalogSnapshotHash"],
        ["Graph hash", workflow.workflowGraphHash, "workflowGraphHash"],
      ]));
    }
    return nestedSection("Workflow metadata", content, false);
  }

  function renderFingerprint(label, fingerprint) {
    var card = node("div", "fingerprint");
    card.appendChild(node("strong", "", label));
    if (!fingerprint) {
      card.appendChild(node("span", "empty-value", NOT_REPORTED));
      return card;
    }
    if (fingerprint.source) card.appendChild(node("code", "", "source: " + fingerprint.source));
    card.appendChild(node("code", "", "chars: " + formatNumber(fingerprint.charCount)));
    card.appendChild(node("code", "", fingerprint.sha256 || NOT_REPORTED));
    return card;
  }

  function renderAgentRun(run, index) {
    var card = node("article", "telemetry-card");
    var heading = node("div", "telemetry-heading");
    append(
      heading,
      node("strong", "", String(run.agent || "Agent run") + " · #" + String(run.runId ?? index + 1)),
      node("span", "tag", run.workflowNodeId || "direct")
    );
    card.appendChild(heading);
    card.appendChild(fieldGrid([
      ["Run ID", run.runId, "runId"],
      ["Workflow node", run.workflowNodeId, "workflowNodeId"],
      ["Requested runtime", run.requestedRuntimeMode, "requestedRuntimeMode"],
      ["Actual runtime", run.actualRuntimeMode, "actualRuntimeMode"],
      ["Cache status", run.cachedInputStatus, "cachedInputStatus"],
      ["Cache source", run.cachedInputSource, "cachedInputSource"],
    ]));
    if (run.failure) {
      var failure = node("div", "callout failed");
      append(
        failure,
        node("strong", "", "Agent failure"),
        node("span", "", String(run.failure.code || "agent_run_failed") + " · " + String(run.failure.message || "Agent run failed."))
      );
      card.appendChild(failure);
    }
    var tokens = node("div", "token-strip");
    append(
      tokens,
      metricBlock("Input tokens", formatNumber(run.inputTokens)),
      metricBlock("Cached tokens", formatNumber(run.cachedInputTokens)),
      metricBlock("Output tokens", formatNumber(run.outputTokens))
    );
    card.appendChild(tokens);
    if (run.promptMetadata) {
      var metadata = run.promptMetadata;
      card.appendChild(node("div", "subsection-heading", "Prompt fingerprints"));
      var fingerprints = node("div", "fingerprint-grid");
      append(
        fingerprints,
        renderFingerprint("System prompt", metadata.systemPrompt),
        renderFingerprint("Response contract", metadata.responseContract),
        renderFingerprint("Compiled instructions", metadata.compiledInstructions)
      );
      card.appendChild(fingerprints);
      card.appendChild(node(
        "p",
        "raw-note",
        "Metadata schema " + String(metadata.schemaVersion ?? NOT_REPORTED)
          + " · app revision " + String(metadata.appRevision ?? NOT_REPORTED)
      ));
    }
    return card;
  }

  function renderAgentRuns(agentRuns) {
    var content = node("div");
    var items = Array.isArray(agentRuns) ? agentRuns : [];
    if (items.length === 0) {
      content.appendChild(node("p", "empty-value", "No agent-run telemetry was reported."));
    } else {
      var list = node("div", "telemetry-list");
      items.forEach(function (run, index) {
        list.appendChild(renderAgentRun(run, index));
      });
      content.appendChild(list);
    }
    return nestedSection(
      "Agent runs & prompt fingerprints (" + String(items.length) + ")",
      content,
      false
    );
  }

  function renderWorkflowEvidence(evidence) {
    if (!evidence) return null;
    var content = node("div");
    content.appendChild(fieldGrid([
      ["Root run", evidence.rootRunId, "rootRunId"],
      ["Complete", evidence.complete, "complete"],
      ["Truncated", evidence.truncated, "truncated"],
      ["Missing evidence", evidence.missing, "missing"],
    ]));
    [
      ["Actual model invocations", evidence.agents, "agents"],
      ["Immutable model decisions", evidence.modelDecisions, "modelDecisions"],
      ["Workflow runs", evidence.runs, "runs"],
      ["Saved memory", evidence.memory, "memory"],
      ["Step evidence", evidence.steps, "steps"],
      ["Workspaces", evidence.workspaces, "workspaces"],
    ].forEach(function (entry) {
      var count = Array.isArray(entry[1]) ? " (" + String(entry[1].length) + ")" : "";
      content.appendChild(nestedSection(
        entry[0] + count,
        structuredValue(entry[1], entry[2], 0),
        false
      ));
    });
    return nestedSection("Workflow evidence", content, false);
  }

  function renderTrial(trial, index) {
    var details = node("details", "nested-details");
    if (!trial.ok) details.open = true;
    var title = "Trial " + String(index + 1) + " · " + (trial.ok ? "passed" : "failed")
      + " · " + formatDuration(trial.latencyMs);
    details.appendChild(node("summary", "", title));
    var body = node("div", "nested-body");
    var metrics = node("div", "kv-grid");
    var currentAgentCount = trial.workflowEvidence && Array.isArray(trial.workflowEvidence.agents)
      ? trial.workflowEvidence.agents.length
      : Array.isArray(trial.agentRuns) ? trial.agentRuns.length : null;
    var prelude = trial.workflowPrelude;
    var previousAgentCount = prelude && prelude.evidence && Array.isArray(prelude.evidence.agents)
      ? prelude.evidence.agents.length
      : prelude && Array.isArray(prelude.agentRuns) ? prelude.agentRuns.length : 0;
    append(
      metrics,
      metricBlock("Latency", formatDuration(trial.latencyMs)),
      metricBlock("Run IDs", Array.isArray(trial.runIds) && trial.runIds.length
        ? trial.runIds.join(", ")
        : NOT_REPORTED),
      metricBlock("Workflow run", trial.workflowRunId || NOT_REPORTED),
      metricBlock("Continuation", trial.continuationId || NOT_REPORTED),
      metricBlock("Input tokens", formatNumber(trial.tokens && trial.tokens.input)),
      metricBlock("Cached tokens", formatNumber(trial.tokens && trial.tokens.cachedInput)),
      metricBlock("Output tokens", formatNumber(trial.tokens && trial.tokens.output)),
      metricBlock("Agent runs", formatNumber(currentAgentCount === null
        ? previousAgentCount || null : currentAgentCount + previousAgentCount))
    );
    body.appendChild(metrics);

    if (trial.error) body.appendChild(renderRunnerError(trial.error));
    if (trial.workflowOutcome) {
      var outcomeClass = trial.workflowOutcome.status === "completed" ? "" : " failed";
      var outcome = node("div", "callout" + outcomeClass);
      append(
        outcome,
        node("strong", "", "Workflow outcome: " + String(trial.workflowOutcome.status)),
        node("span", "", trial.workflowOutcome.error
          ? [
              trial.workflowOutcome.error.code,
              trial.workflowOutcome.error.category,
              trial.workflowOutcome.error.message,
            ].filter(Boolean).join(" · ")
          : "Terminal workflow completed.")
      );
      body.appendChild(outcome);
    }
    if (trial.agentRunsTruncated) {
      var warning = node("div", "callout skipped");
      append(
        warning,
        node("strong", "", "Agent telemetry truncated"),
        node("span", "", "The report contains only a bounded subset of workflow agent runs.")
      );
      body.appendChild(warning);
    }

    body.appendChild(renderExecutionInput(trial.executionInput));

    var checks = node("details", "nested-details");
    var checksBody = node("div", "nested-body checks");
    var checkItems = Array.isArray(trial.checks) ? trial.checks : [];
    if (checkItems.length === 0) {
      checksBody.appendChild(node("p", "muted", "No checks were recorded."));
    } else {
      checkItems.forEach(function (check) {
        checksBody.appendChild(renderCheck(check));
      });
    }
    append(checks, node("summary", "", "Checks (" + String(checkItems.length) + ")"), checksBody);
    body.appendChild(checks);

    append(
      body,
      renderOutput(trial.output),
      renderWorkflowMetadata(trial.workflow),
      trial.transportDiagnostics ? nestedSection(
        "Provider transport diagnostics (physical attempts)",
        structuredValue(trial.transportDiagnostics, "transportDiagnostics", 0),
        false
      ) : null,
      trial.memorySeedReceipt ? nestedSection(
        "Memory fixture receipt (seeded before workflow)",
        structuredValue(trial.memorySeedReceipt, "memorySeedReceipt", 0),
        false
      ) : null,
      trial.workflowPrelude ? nestedSection(
        "Previous workflow run (same isolated trial)",
        structuredValue(trial.workflowPrelude, "workflowPrelude", 0),
        false
      ) : null,
      trial.gitlabDiscussionsReceipt ? nestedSection(
        "Discussion fixture append after the previous workflow",
        structuredValue(trial.gitlabDiscussionsReceipt, "gitlabDiscussionsReceipt", 0),
        false
      ) : null,
      trial.workflowCheckpoint ? nestedSection(
        "Observed waiting checkpoint and cleanup",
        structuredValue(trial.workflowCheckpoint, "workflowCheckpoint", 0),
        false
      ) : null,
      trial.workflowDiagnostics ? nestedSection(
        "Workflow failure diagnostics (" + String(trial.workflowDiagnostics.phase) + ")",
        structuredValue(trial.workflowDiagnostics, "workflowDiagnostics", 0),
        false
      ) : null,
      renderWorkflowEvidence(trial.workflowEvidence),
      !trial.workflowEvidence || (Array.isArray(trial.agentRuns) && trial.agentRuns.length > 0)
        ? renderAgentRuns(trial.agentRuns) : null
    );
    details.appendChild(body);
    return details;
  }

  function renderCellDetails(target, cell, definition) {
    var grid = node("div", "detail-grid");
    append(grid, renderCellSummary(cell), renderProvenance(cell), renderCaseDefinition(definition));
    var trials = section("Trials", true);
    var trialItems = Array.isArray(cell.trials) ? cell.trials : [];
    if (trialItems.length === 0) {
      trials.appendChild(node("p", "muted", "No trials were executed."));
    } else {
      trialItems.forEach(function (trial, index) {
        trials.appendChild(renderTrial(trial, index));
      });
    }
    grid.appendChild(trials);
    target.appendChild(grid);
  }

  var controls;
  var resultsCount;

  function applyFilters() {
    if (!controls) return;
    var query = controls.search.value.trim().toLowerCase();
    var provider = controls.provider.value;
    var subjectKind = controls.subjectKind.value;
    var visible = 0;
    renderedCards.forEach(function (card) {
      var matches = (activeStatus === "all" || card.dataset.status === activeStatus)
        && (provider === "all" || card.dataset.provider === provider)
        && (subjectKind === "all" || card.dataset.subjectKind === subjectKind)
        && (!query || (card.dataset.search || "").includes(query));
      card.classList.toggle("hidden", !matches);
      if (matches) visible += 1;
    });
    resultsCount.textContent = String(visible) + " of " + String(renderedCards.length) + " cells";
  }

  function renderCells() {
    var heading = node("div", "results-heading");
    append(heading, node("h2", "", "Cells"), resultsCount = node("div", "results-count"));
    app.appendChild(heading);
    var cells = Array.isArray(report.cells) ? report.cells.slice() : [];
    var rank = {failed: 0, passed: 1, skipped: 2};
    cells.sort(function (left, right) {
      var statusDelta = (rank[left.status] ?? 3) - (rank[right.status] ?? 3);
      if (statusDelta !== 0) return statusDelta;
      var caseDelta = String(left.caseId).localeCompare(String(right.caseId));
      return caseDelta !== 0
        ? caseDelta
        : String(left.provider).localeCompare(String(right.provider));
    });

    if (cells.length === 0) {
      var empty = node("div", "empty-state");
      append(
        empty,
        logoMedallion(),
        node("strong", "", "No eval cells were recorded"),
        node("span", "", "This run is inconclusive.")
      );
      app.appendChild(empty);
      resultsCount.textContent = "0 cells";
      return;
    }

    var header = node("div", "cell-header");
    ["Status", "Case", "Subject", "Provider", "Pass rate", "Latency", "Tokens", ""]
      .forEach(function (label) {
        header.appendChild(node("span", "", label));
      });
    app.appendChild(header);
    var list = node("section", "cell-list");
    cells.forEach(function (cell, index) {
      var card = createCellCard(cell);
      card.style.setProperty("--row-delay", String(260 + Math.min(index, 12) * 34) + "ms");
      renderedCards.push(card);
      list.appendChild(card);
    });
    app.appendChild(list);
    applyFilters();
  }

  function renderRawReport() {
    var details = node("details", "panel");
    var summary = node("summary", "", "Diagnostic raw report");
    summary.style.cursor = "pointer";
    summary.style.fontWeight = "750";
    var body = node("div", "nested-body");
    var rendered = false;
    details.addEventListener("toggle", function () {
      if (details.open && !rendered) {
        body.appendChild(jsonBlock(report));
        rendered = true;
      }
    });
    append(details, summary, body);
    app.appendChild(details);
  }

  function renderFatal(error) {
    app.replaceChildren();
    var state = node("section", "fatal-state");
    var card = node("div", "fatal-card");
    append(
      card,
      logoMedallion(),
      statusBadge("failed", "Render failed"),
      node("h1", "", "Could not open this eval report"),
      node("p", "", "The embedded payload could not be decoded or rendered."),
      node("pre", "", error instanceof Error ? error.message : String(error))
    );
    state.appendChild(card);
    app.appendChild(state);
  }

  try {
    report = decodeReport();
    caseDefinitions = Array.isArray(report.caseDefinitions) ? report.caseDefinitions : [];
    caseById = new Map(caseDefinitions.map(function (definition) {
      return [definition.id, definition];
    }));
    app.replaceChildren();
    renderHeader();
    controls = renderFilters();
    renderEnvironment();
    renderCells();
    renderRawReport();
    app.appendChild(node(
      "footer",
      "footer",
      "Generated locally by Sprout · Treat eval inputs and model outputs as sensitive."
    ));
  } catch (error) {
    renderFatal(error);
  }
}());
`;

export function renderEvalReportHtml(report: EvalReport): string {
    const payload = Buffer.from(JSON.stringify(report), 'utf8').toString('base64');
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
  <title>Sprout eval report</title>
  <style>:root { --brand-logo: url("data:image/svg+xml;base64,${REPORT_LOGO_SVG_BASE64}"); }
${REPORT_STYLES}</style>
</head>
<body>
  <main id="app" class="shell">
    <section class="loading-state" aria-live="polite">
      <div class="loading-card">
        <div class="logo-medallion"><span class="brand-logo" aria-hidden="true"></span></div>
        <strong>Rendering local eval report…</strong>
        <p>Reading the embedded run data.</p>
        <span class="skeleton"></span>
        <span class="skeleton short"></span>
      </div>
    </section>
    <noscript class="noscript-note">This standalone report requires JavaScript to render its embedded data.</noscript>
  </main>
  <script id="eval-report-data" type="application/octet-stream">${payload}</script>
  <script>${REPORT_SCRIPT}</script>
</body>
</html>
`;
}
