/**
 * Antigravity-inspired adaptive light/dark CSS for `dsh-codex-link`.
 * All classes are strictly namespaced with `cl-` to never collide with DSH or other plugins.
 * @module dsh-codex-link/client/styles
 */

export const CODEX_LINK_STYLES = `
@keyframes cl-spin-kf {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.cl-spin { animation: cl-spin-kf 0.9s linear infinite; }

/* Header Badge */
.cl-badge-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.06));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
.cl-badge-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  border-color: rgba(37, 99, 235, 0.45);
}
.cl-badge-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}
.cl-dot-ready { background: #10b981; box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.2); }
.cl-dot-warn { background: #f59e0b; box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.22); }
.cl-dot-error { background: #ef4444; box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.22); }
.cl-badge-sep { opacity: 0.35; }
.cl-badge-quota { font-variant-numeric: tabular-nums; font-size: 11.5px; color: var(--dsw-alias-label-secondary, inherit); }
@media (max-width: 720px) {
  .cl-badge-quota, .cl-badge-sep { display: none; }
}

/* Modal overlay (launched from Header Badge) */
.cl-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.48);
  backdrop-filter: blur(4px);
}
.cl-modal-panel {
  width: min(820px, 100%);
  max-height: min(88vh, 860px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24));
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}
.cl-modal-body {
  overflow-y: auto;
  padding: 18px 20px 22px;
}
@media (max-width: 640px) {
  .cl-modal-backdrop { padding: 0; }
  .cl-modal-panel { width: 100%; height: 100%; max-height: 100%; border-radius: 0; }
}

/* Shared 4-tab console */
.cl-console {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  max-width: 780px;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
}
.cl-console * { box-sizing: border-box; }

.cl-header-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
}
.cl-header-left {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
}
.cl-brand-name { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.cl-version-tag {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-secondary, inherit);
}

.cl-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
}
.cl-pill-green { background: rgba(16, 185, 129, 0.14); color: #059669; }
.cl-pill-amber { background: rgba(245, 158, 11, 0.16); color: #d97706; }
.cl-pill-red { background: rgba(239, 68, 68, 0.15); color: #dc2626; }
.cl-pill-blue { background: rgba(37, 99, 235, 0.13); color: #2563eb; }
.cl-pill-violet { background: rgba(124, 58, 237, 0.13); color: #7c3aed; }
.cl-pill-neutral { background: rgba(127, 127, 127, 0.13); color: var(--dsw-alias-label-secondary, inherit); }

/* 4-tab bar */
.cl-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.18));
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
}
.cl-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 8px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
}
.cl-tab-btn:hover:not(.cl-tab-active) {
  background: rgba(127, 127, 127, 0.08);
  color: var(--dsw-alias-label-primary, inherit);
}
.cl-tab-active {
  background: #2563eb;
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(37, 99, 235, 0.28);
}
.cl-tab-count {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.18);
}
.cl-tab-active .cl-tab-count {
  background: rgba(255, 255, 255, 0.22);
  color: #ffffff;
}

/* Cards & rows */
.cl-card {
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.03));
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cl-card-active {
  border-color: rgba(37, 99, 235, 0.55);
  box-shadow: 0 0 0 1px rgba(37, 99, 235, 0.14);
}
.cl-card-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.cl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16));
}
.cl-row:first-of-type { border-top: none; padding-top: 0; }
.cl-row-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cl-row-label { font-size: 13px; font-weight: 500; }
.cl-row-desc { font-size: 11.5px; color: var(--dsw-alias-label-secondary, #6b7280); }

/* Buttons & segmented controls */
.cl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.cl-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
}
.cl-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.cl-btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
.cl-btn-primary:hover:not(:disabled) { background: #1d4ed8; }
.cl-btn-danger {
  color: #dc2626;
  border-color: rgba(239, 68, 68, 0.35);
}
.cl-btn-danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.1);
}
.cl-btn-sm {
  height: 26px;
  padding: 0 9px;
  font-size: 11.5px;
  border-radius: 7px;
}
.cl-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  cursor: pointer;
}
.cl-mini-btn:hover:not(:disabled) {
  background: rgba(127, 127, 127, 0.12);
  color: var(--dsw-alias-label-primary, inherit);
}
.cl-mini-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.cl-subtabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.1));
}
.cl-subtab-btn {
  border: none;
  border-radius: 7px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 500;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  cursor: pointer;
}
.cl-subtab-on {
  background: var(--dsw-alias-bg-base, #ffffff);
  color: #2563eb;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
}
.cl-device-box {
  border-radius: 10px;
  border: 1px dashed rgba(37, 99, 235, 0.45);
  background: rgba(37, 99, 235, 0.06);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cl-device-code {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: #2563eb;
  padding: 6px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, #ffffff);
  border: 1px solid rgba(37, 99, 235, 0.25);
}
.cl-account-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.cl-card-disabled {
  opacity: 0.68;
}
.cl-proc-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cl-proc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16));
  background: var(--dsw-alias-bg-base, rgba(127, 127, 127, 0.03));
  font-size: 12px;
}
.cl-badge-alias {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11.5px;
}
@media (max-width: 720px) {
  .cl-badge-alias { display: none; }
}
.cl-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  cursor: pointer;
}
.cl-icon-btn:hover { background: rgba(127, 127, 127, 0.14); color: var(--dsw-alias-label-primary, inherit); }

.cl-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12));
  flex-shrink: 0;
}
.cl-seg-btn {
  border: none;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  cursor: pointer;
  white-space: nowrap;
}
.cl-seg-btn.cl-seg-on {
  background: #2563eb;
  color: #ffffff;
  box-shadow: 0 1px 4px rgba(37, 99, 235, 0.25);
}

/* Quota bars */
.cl-quota-well {
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16));
  background: var(--dsw-alias-bg-base, rgba(127, 127, 127, 0.03));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cl-quota-row {
  display: grid;
  grid-template-columns: 76px minmax(100px, 1fr) 54px auto;
  align-items: center;
  gap: 10px;
}
.cl-quota-label { font-size: 12.5px; font-weight: 500; color: #2563eb; }
.cl-bar-track {
  height: 7px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.18);
  overflow: hidden;
}
.cl-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 260ms ease;
}
.cl-bar-green { background: linear-gradient(90deg, #10b981, #22c55e); }
.cl-bar-amber { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
.cl-bar-red { background: linear-gradient(90deg, #ef4444, #f87171); }
.cl-pct-tag {
  text-align: center;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 2px 6px;
  border-radius: 6px;
}
.cl-reset-text {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #6b7280);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

/* Model selection and context limits */
.cl-model-title { flex-wrap: wrap; }
.cl-windows { container-type: inline-size; min-width: 0; }
.cl-windows table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.cl-windows th, .cl-windows td { padding: 6px 3px; text-align: right; white-space: nowrap; }
.cl-windows th:first-child { text-align: left; }
.cl-windows thead { color: var(--dsw-alias-label-secondary, #6b7280); font-size: 11.5px; }
.cl-windows tbody tr { border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.15)); }
.cl-window-target { font-weight: 700; color: var(--dsw-alias-label-primary, inherit); }
@container (max-width: 590px) {
  .cl-windows table, .cl-windows tbody { display: block; }
  .cl-windows thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .cl-windows tbody tr { display: grid; grid-template-columns: repeat(auto-fit, minmax(68px, 1fr)); padding: 5px 0; }
  .cl-windows tbody th { grid-column: 1 / -1; }
  .cl-windows tbody td { text-align: left; }
  .cl-windows td::before { content: attr(data-label); display: block; font-size: 10.5px; font-weight: 400; opacity: .76; }
}
.cl-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all 120ms ease;
}
.cl-chip-on {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
.cl-windows .cl-chip { max-width: 190px; white-space: normal; overflow-wrap: anywhere; }

/* Inputs */
.cl-input, .cl-select, .cl-textarea {
  width: 100%;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 12.5px;
  padding: 6px 10px;
  outline: none;
}
.cl-input:focus, .cl-select:focus, .cl-textarea:focus {
  border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.16);
}
.cl-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
.cl-field { display: flex; flex-direction: column; gap: 4px; }
.cl-field-label { font-size: 12px; font-weight: 500; }
.cl-field-hint { font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); }
.cl-inline-form { display: flex; align-items: center; gap: 8px; min-width: 240px; }

.cl-banner {
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.45;
}
.cl-banner-warn { background: rgba(245, 158, 11, 0.14); color: #b45309; border: 1px solid rgba(245, 158, 11, 0.28); }
.cl-banner-error { background: rgba(239, 68, 68, 0.12); color: #b91c1c; border: 1px solid rgba(239, 68, 68, 0.26); }
.cl-banner-info { background: rgba(37, 99, 235, 0.09); color: var(--dsw-alias-label-primary, inherit); border: 1px solid rgba(37, 99, 235, 0.2); }

/* ToolView (codex_tool) */
.cl-tv-card {
  margin: 4px 0;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  overflow: hidden;
  font-size: 12.5px;
}
.cl-tv-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 11px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  text-align: left;
  cursor: pointer;
  font-size: 12.5px;
}
.cl-tv-header:hover { background: rgba(127, 127, 127, 0.07); }
.cl-tv-kind-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: rgba(37, 99, 235, 0.11);
  color: #2563eb;
  flex-shrink: 0;
}
.cl-tv-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.cl-tv-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; }
.cl-tv-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #6b7280);
}
.cl-tv-add { color: #16a34a; font-weight: 600; }
.cl-tv-del { color: #dc2626; font-weight: 600; }
.cl-tv-body {
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.18));
  padding: 10px 12px;
  background: var(--dsw-alias-bg-base, rgba(0, 0, 0, 0.02));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cl-tv-pre {
  margin: 0;
  padding: 9px 11px;
  border-radius: 8px;
  background: rgba(127, 127, 127, 0.09);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
}
.cl-diff-file {
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  overflow: hidden;
}
.cl-diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
  background: rgba(127, 127, 127, 0.08);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
}
.cl-diff-link {
  border: none;
  background: transparent;
  color: #2563eb;
  cursor: pointer;
  padding: 0;
  font: inherit;
  text-decoration: underline;
}
.cl-diff-lines {
  margin: 0;
  padding: 6px 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  max-height: 300px;
  overflow: auto;
}
.cl-diff-line { padding: 0 10px; white-space: pre-wrap; word-break: break-all; }
.cl-diff-plus { background: rgba(22, 163, 74, 0.14); color: #15803d; }
.cl-diff-minus { background: rgba(220, 38, 38, 0.13); color: #b91c1c; }
.cl-diff-hunk { background: rgba(37, 99, 235, 0.1); color: #2563eb; }
`
