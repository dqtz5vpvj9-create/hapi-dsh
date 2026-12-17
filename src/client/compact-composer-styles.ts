/** One layout owner for the HHPI composer. The native editor and slots remain mounted. */
export const compactComposerStyles = String.raw`
/* Official activity/usage pills remain mounted and available in More details.
   Only this exact HHPI composer removes their persistent footer reading. */
[data-composer-card]:has([data-hhpi-composer-controls]) + [data-composer-dock] :is([data-composer-stat="activity"],[data-composer-stat="usage"]) {display:none!important}
/* Hidden readings must not leave the native reserved statistics row behind. */
.hapi-pane [data-composer-card]:has([data-hhpi-composer-controls]) + [data-composer-dock] {min-height:0!important;padding-top:0!important}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) {
 display:grid!important;grid-template-columns:44px minmax(0,1fr) var(--hapi-composer-activity-width,0px) 44px;grid-template-rows:auto minmax(44px,auto) 44px;
 align-items:end;gap:0!important;padding:4px!important;border-radius:12px!important;min-width:0;max-width:100%;box-sizing:border-box;
}
/* A missing voice/activity seat must not reserve a blank button-width beside
   the draft. Stop + Send still receive two independent native button seats. */
.hapi-pane [data-composer-card]:has(.hapi-compact-attach):is(:has(.hapi-voice-seat),:has([class*="_activity"] button),:has(button[class*="_primary"]+button[class*="_primary"])) {--hapi-composer-activity-width:44px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is([class*="_row"],[class*="_tools"],[class*="_trailing"],[class*="_standardControls"],[data-slot="conversation.input.left"],[data-slot="conversation.input.right"],[data-slot="conversation.input.attachments"]) {
 display:contents!important;container-type:normal!important;
}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is([class*="_tools"][hidden],[class*="_standardControls"][hidden]) {display:none!important}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is([class*="_add"],[class*="_modes"]) {display:none!important}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-input-scroll] {grid-column:2;grid-row:2;min-width:0;max-height:96px;margin:0;align-self:center}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-composer-input] {box-sizing:border-box;min-height:44px!important;padding:10px 4px!important;font-size:16px!important;line-height:24px!important}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-composer-placeholder] {inset:10px 4px auto!important;font-size:16px!important;line-height:24px!important;white-space:nowrap!important}
.hapi-pane [data-composer-card][data-hapi-composer-expanded] [data-input-scroll] {max-height:min(320px,45dvh)}
.hapi-compact-attach {grid-column:1;grid-row:2;display:grid;place-items:center;width:44px;height:44px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.hapi-compact-attach:hover {background:var(--dsw-alias-interactive-bg-hover)}
.hapi-compact-attach:disabled {opacity:.45;cursor:default}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-voice-seat {grid-column:3;grid-row:2;min-width:0}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-voice-trigger {width:44px;height:44px;min-height:44px;padding:0;justify-content:center}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-voice-trigger span {display:none}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [class*="_activity"] {grid-column:3;grid-row:2}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [class*="_activityExpanded"] {grid-column:1 / 4}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) button[class*="_primary"] {grid-column:4;grid-row:2;align-self:end;width:44px;height:44px;min-width:44px;min-height:44px;margin:0;transform:none!important;padding:8px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) button[class*="_primary"]:disabled:not([data-sending]) {background:var(--dsw-alias-bg-layer-2,#eef2f1);color:var(--dsw-alias-label-secondary,#65717b);opacity:.5;cursor:default}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) button[class*="_primary"]:has(+button[class*="_primary"]) {grid-column:3;background:transparent;color:var(--dsw-alias-label-primary)}
.hapi-pane [data-composer-card]:has(button[class*="_primary"]+button[class*="_primary"]) .hapi-voice-seat {visibility:hidden}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-source-controls {
 grid-column:1 / -1;grid-row:3;display:flex!important;flex-wrap:nowrap!important;gap:0!important;align-items:center!important;justify-content:flex-start!important;
 margin:0!important;width:100%;min-width:0;height:44px;border-top:1px solid var(--dsw-alias-border-l1);
}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-picker-anchor {flex:0 0 auto;max-width:none}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-hapi-composer-picker="model"] {flex:1 1 106px;width:auto;max-width:220px;min-width:106px;margin-inline-end:auto}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-picker-capsule {padding:0 4px;gap:2px;height:44px;min-height:44px;font-size:12px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-model-trigger {width:100%;min-width:0;justify-content:flex-start;text-align:left}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-effort-trigger {min-width:44px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-permission-trigger {width:68px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-permission-trigger>svg:first-child {width:14px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is([data-picker-label],[data-picker-effort]) {display:block!important;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-model-trigger [data-picker-label] {flex:1 1 auto}
.hapi-picker-utility,.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-picker-overflow {display:inline-flex;flex:0 0 44px;width:44px;min-width:44px;height:44px;align-items:center;justify-content:center;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);padding:0;cursor:pointer;font:inherit}
.hapi-picker-utility:hover {background:var(--dsw-alias-interactive-bg-hover)}
.hapi-picker-utility:disabled {opacity:.45;cursor:default}
.hapi-picker-utility[aria-pressed=true] {color:var(--hapi-accent)}
.hapi-composer-inline-steer {flex:none;height:28px;padding:0 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--hapi-palette-accent,#359b6c) 40%,transparent);background:color-mix(in srgb,var(--hapi-palette-accent,#359b6c) 12%,transparent);color:var(--hapi-palette-accent,#359b6c);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer}
.hapi-composer-inline-steer:hover {background:color-mix(in srgb,var(--hapi-palette-accent,#359b6c) 20%,transparent)}
.hapi-composer-inline-steer:focus-visible {outline:2px solid var(--hapi-palette-accent,#359b6c);outline-offset:2px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-plan-trigger {flex:none;height:28px;min-height:28px;padding:0 6px;border-radius:999px}
.hapi-source-controls [data-slot="hapi.source.model-actions"] {display:contents}
.hapi-source-controls .hhpi-handoff-trigger {flex:none;min-width:44px;gap:4px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-source-controls:has(.hhpi-handoff-trigger) [data-hapi-composer-picker="model"] {flex:0 1 auto;margin-inline-end:0;min-width:44px}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hhpi-handoff-trigger {margin-inline-end:auto;gap:4px;padding-inline:8px}
@container hapi-pane (max-width:520px) {
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hhpi-handoff-trigger {padding-inline:2px}
 .hhpi-handoff-trigger svg {display:none}
}
.hapi-model-group,.hapi-tool-group {display:contents}
@container hapi-pane (max-width:620px) {
 /* Let whole groups wrap when the current set of session tools will not fit. */
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) {grid-template-rows:auto minmax(44px,auto) auto}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-source-controls {height:auto;min-height:44px;flex-wrap:wrap!important}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is(.hapi-model-group,.hapi-tool-group) {display:flex;align-items:center;max-width:100%;min-width:0}
 .hapi-model-group {flex:1 1 116px}
 .hapi-model-group:has(.hhpi-handoff-trigger) {flex-basis:156px}
 .hapi-tool-group {margin-inline-start:auto;flex-wrap:wrap;justify-content:flex-end}
}
.hapi-source-controls [data-slot="hapi.source.composer-tools"] {display:contents}
.hapi-picker-actions .hapi-composer-expand-more {display:none}
@container hapi-pane (max-width:520px) {
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-hapi-composer-picker="model"] {min-width:44px}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-permission-trigger {width:44px}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-permission-trigger [data-picker-label] {display:none!important}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-effort-trigger {width:44px;padding:0}
 /* Each button already opens a picker. Keep its source value instead of
    spending the narrow row on a second indication of that same action. */
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) :is(.hapi-model-trigger,.hapi-effort-trigger)>svg {display:none}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-model-trigger {padding:0 2px}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-picker-effort] {white-space:nowrap}
}
@container hapi-pane (max-width:420px) {
 /* Keep the model readable beside five 44px controls. Expansion uses the
    same retained card state through More instead of taking a seventh seat. */
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-composer-expand-trigger {display:none}
}
/* Popovers live in document.body, outside the Pane's size container. The
   overflow seat mirrors the owning trigger's computed container result. */
.hapi-composer-expand-more[data-compact] {display:block!important}
.hapi-pane [data-composer-card]:has(.hapi-compact-attach) .hapi-source-collaboration {position:absolute;right:8px;bottom:100%;font-size:11px}
.hapi-composer-files {grid-column:1 / -1;grid-row:1;display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}
.hapi-composer-files[hidden] {display:none}
.hapi-composer-file-list {min-width:0;max-width:100%;overflow-x:auto;max-height:80px}
.hapi-composer-upload-status {padding:4px 8px 0;color:var(--dsw-alias-label-secondary,#65717b);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.hapi-composer-files img {object-fit:contain!important}
/* The native rail's negative flex-gap compensation does not belong inside
   our zero-gap grid: it otherwise paints the file card over the draft. */
.hapi-composer-file-list>div {margin-bottom:0}
/* This flex-sized Pane body already has a definite available height. Short
   layouts size one grid track from it, without changing the reader's tree. */
.hapi-workspace-mobile .hapi-pane-body {container-name:hhpi-composer-pane;container-type:size}
/* A short, wide Pane can retain a complete attachment beside its text rather
   than spending a third vertical row. All normal controls keep their seats. */
@container hhpi-composer-pane (min-width:640px) and (max-height:240px) {
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) {
  /* 44px toolbar + card padding/border and native bar clearance. The 96px
     normal text cap still leaves reading space when the Pane is taller. */
  grid-template-rows:0 minmax(44px,min(96px,calc(100cqh - 60px))) 44px;
 }
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach) [data-input-scroll] {min-height:0;max-height:100%;align-self:stretch}
 .hapi-pane [data-composer-card]:has(.hapi-compact-attach):has(.hapi-composer-files:not([hidden])) {
  grid-template-columns:44px minmax(0,260px) minmax(0,1fr) var(--hapi-composer-activity-width,0px) 44px;grid-template-rows:minmax(64px,min(96px,calc(100cqh - 60px))) 44px;
 }
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) .hapi-composer-files {grid-column:2;grid-row:1;align-self:center}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) [data-input-scroll] {grid-column:3;grid-row:1}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) .hapi-compact-attach {grid-row:1}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) .hapi-voice-seat {grid-column:4;grid-row:1}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) button[class*="_primary"] {grid-column:5;grid-row:1}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) button[class*="_primary"]:has(+button[class*="_primary"]) {grid-column:4}
 .hapi-pane [data-composer-card]:has(.hapi-composer-files:not([hidden])) .hapi-source-controls {grid-row:2}
}
.hapi-composer-details {margin-top:8px;padding:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.hapi-composer-details:empty {display:none}
.hapi-composer-steer-action {box-sizing:border-box;width:100%;min-height:44px;padding:10px 12px;border:0;border-radius:8px;background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer}
.hapi-composer-steer-action:hover {background:var(--dsw-alias-interactive-bg-hover)}
.hapi-workspace-mobile[data-software-keyboard]>.hapi-statusbar {display:none}
.hhpi-plan-actions {margin:12px 0 8px;font:inherit}.hhpi-plan-actions>div {display:flex;flex-wrap:wrap;gap:8px}.hhpi-plan-actions button {min-height:44px;padding:8px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}.hhpi-plan-actions>div>button:first-child {background:var(--hapi-accent);color:white;border-color:transparent}.hhpi-plan-actions button:disabled {opacity:.45;cursor:default}.hhpi-plan-actions p {font-size:13px}
.hhpi-question-history-actions {display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.hhpi-question-history-actions button {padding:4px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:8px;background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}.hhpi-question-history-actions button:hover {background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
[data-composer-dock]:has(.hapi-agy-meter) > span {display:none!important}
.hapi-agy-meter {display:inline-flex;align-items:center}
.hapi-agy-meter-trigger {display:inline-flex;align-items:center;gap:5px;padding:2px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#6b7280);font:inherit;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;cursor:pointer}
.hapi-agy-meter-trigger:hover {background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary,#111827)}
.hapi-agy-meter-track {fill:none;stroke:var(--dsw-alias-border-l2,rgba(128,128,128,.22));stroke-width:2}
.hapi-agy-meter-fill {fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
.hapi-agy-meter-panel {position:fixed;z-index:1200;width:min(366px,calc(100vw - 24px));max-height:var(--dsh-anchored-max-height,calc(100dvh - 24px));overflow:auto;overscroll-behavior:contain;padding:14px 16px;border-radius:14px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,#fff));background-color:rgb(from var(--dsw-alias-bg-layer-1,#fff) r g b / 1);box-shadow:var(--dsw-elevation-panel,0 10px 28px rgba(0,0,0,.12));color:var(--dsw-alias-label-primary,#111827);font-size:13px;box-sizing:border-box}
.hapi-agy-meter-header {display:flex;align-items:baseline;gap:6px;margin-bottom:8px}
.hapi-agy-meter-headline {color:var(--dsw-alias-label-tertiary,#6b7280);font-size:13px}
.hapi-agy-meter-percent {font-weight:600;font-variant-numeric:tabular-nums}
.hapi-agy-meter-figures {margin-inline-start:auto;font-variant-numeric:tabular-nums;font-size:12px;color:var(--dsw-alias-label-secondary,#374151)}
.hapi-agy-meter-bar {height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.14));overflow:hidden}
.hapi-agy-meter-bar-sm {height:5px}
.hapi-agy-meter-segment {height:100%;border-radius:999px;background:var(--dsw-alias-label-secondary,#6b7280);transition:width .2s ease}
.hapi-agy-meter-segment[data-tone="ok"] {background:var(--hapi-palette-accent,#359b6c)}
.hapi-agy-meter-segment[data-tone="warning"] {background:#d97706}
.hapi-agy-meter-segment[data-tone="danger"] {background:#dc2626}
.hapi-agy-meter-divider {margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}
.hapi-agy-meter-quota-head {display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.hapi-agy-meter-quota-title {min-width:0;overflow-wrap:anywhere;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#374151)}
.hapi-agy-meter-refresh {flex:none;white-space:nowrap;border:0;border-radius:6px;padding:2px 8px;background:transparent;color:var(--hapi-palette-accent,#359b6c);font:inherit;font-size:12px;cursor:pointer}
.hapi-agy-meter-refresh:hover {background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.hapi-agy-meter-refresh:disabled {opacity:.5;cursor:default}
.hapi-agy-meter-group {margin-top:8px}
.hapi-agy-meter-group-name {font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#6b7280);margin-bottom:5px}
.hapi-agy-meter-bucket {margin-bottom:8px}
.hapi-agy-meter-bucket:last-child {margin-bottom:0}
.hapi-agy-meter-bucket-row {display:flex;align-items:baseline;justify-content:space-between;margin-bottom:4px;font-size:12px}
.hapi-agy-meter-bucket-label {color:var(--dsw-alias-label-secondary,#374151)}
.hapi-agy-meter-bucket-val {font-weight:600;font-variant-numeric:tabular-nums}
.hapi-agy-meter-bucket-val[data-tone="danger"] {color:#dc2626}
.hapi-agy-meter-bucket-val[data-tone="warning"] {color:#d97706}
.hapi-agy-meter-reset {margin-top:2px;font-size:11px;color:var(--dsw-alias-label-tertiary,#6b7280);font-variant-numeric:tabular-nums}
.hapi-agy-meter-status,.hapi-agy-meter-error {margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280)}
.hapi-agy-meter-accounts {display:flex;flex-direction:column;gap:6px;margin:6px 0 10px}
.hapi-agy-meter-account-row {display:grid;grid-template-columns:minmax(0,1fr);gap:3px;font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563)}
.hapi-agy-meter-account-row select {width:100%;min-width:0;font-size:13px;color:var(--dsw-alias-label-primary,#111827);background:var(--dsw-alias-bg-layer-2,#f4f6f8);border:1px solid var(--dsw-alias-border-l1,#ddd);padding:5px 6px;border-radius:6px}
.hapi-agy-meter-error {color:#dc2626}
`
