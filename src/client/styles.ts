/** Workspace chrome and scroll boundaries. Official Conversation owns chat rendering. */
import { COMPACT_WORKSPACE_QUERY } from '../workspace/viewport.ts'

export const workspaceStyles = String.raw`
.hhpi-turn-timeline {position:absolute;inset-block-start:8px;inset-inline-end:14px;z-index:3;display:flex;flex-direction:column;align-items:flex-end;max-height:calc(100% - 16px);max-width:calc(100% - 28px);color:var(--hapi-fg);font:var(--hapi-font-chrome)}
.hhpi-turn-toggle,.hhpi-turn-popover {background:var(--hapi-bg);border:1px solid var(--hapi-border)}
.hhpi-turn-toggle {display:block;margin-inline-start:auto;border-radius:99px;color:var(--hapi-secondary);padding:3px 9px;font:inherit;cursor:pointer;white-space:nowrap;flex-shrink:0}
.hhpi-turn-popover {width:17rem;max-width:100%;box-sizing:border-box;margin-top:4px;border-radius:var(--hapi-radius);padding:12px;box-shadow:0 4px 20px #0002;display:flex;flex-direction:column;gap:6px;overflow:auto;overscroll-behavior:contain}
.hhpi-turn-heading {display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.hhpi-turn-heading time,.hhpi-turn-popover small {color:var(--hapi-secondary)}
.hhpi-turn-popover p {margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;height:4.5em;line-height:1.5;flex-shrink:0}
.hhpi-turn-popover input {width:100%;margin:4px 0;accent-color:var(--hapi-accent)}
.hhpi-turn-list {list-style:none;overflow:auto;overscroll-behavior:contain;max-height:9rem;margin:0;padding:0}
.hhpi-turn-list button,.hhpi-turn-latest {width:100%;font:inherit;border:0;background:transparent;color:inherit;cursor:pointer;text-align:start;padding:4px 6px;border-radius:4px}
.hhpi-turn-list button {display:block;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.hhpi-turn-list span {color:var(--hapi-secondary);margin-inline-end:4px}
.hhpi-turn-list button:hover,.hhpi-turn-latest:hover,.hhpi-turn-toggle:hover {background:var(--hapi-hover)}
.hhpi-turn-latest {color:var(--hapi-accent)}
/* A transcript reaching its edge must not become Chrome's page refresh.
   Preserve native panning and pinch zoom; stop vertical scroll chaining and
   forbid programmatic root scrolling (e.g. scrollIntoView/focus) from clipping
   the top chrome out of the viewport. */
html,body {overflow:hidden;overflow:clip;overscroll-behavior-y:none}
#root,[data-slot="root"]>div:has(>[data-shell-overlay]):has(>[class]>.hapi-workspace) {overflow:hidden;overflow:clip}
.hapi-workspace [data-conversation-scroll],.hapi-session-list,.hapi-source-panel {overscroll-behavior-y:contain}
/* Chat hides its own latest action while following the local window bottom.
   Show the source-gap action only in that state, without observing or moving
   the scrollport. The dock remains empty when Chat's own action is present. */
.hapi-source-latest {display:none}
[data-conversation-content]:has([data-chat-following-tail]) .hapi-source-latest {display:flex;justify-content:center}
.hapi-source-latest.hapi-history-page-error {display:flex;align-items:center;justify-content:center;gap:8px;padding:4px 8px;color:var(--hapi-danger,#b54747);font-size:12px}
.hapi-source-latest button {min-height:28px;padding:2px 10px;border:1px solid var(--dsw-alias-border-l2,#d8dedf);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#65717b);font:inherit;font-size:12px;cursor:pointer}
.hapi-source-latest button:disabled {opacity:.5;cursor:default}
.hapi-workspace,.hapi-session-sidebar,.hapi-session-rail,.hapi-dialog,.hapi-conversation,.hapi-remote-shell,.hapi-sidebar-context {
 --hapi-bg:var(--dsw-alias-bg-layer-1,#fff);--hapi-muted:var(--dsw-alias-bg-layer-2,#f6f7f8);
 --hapi-fg:var(--dsw-alias-label-primary,#22272c);--hapi-secondary:var(--dsw-alias-label-secondary,#65717b);
 --hapi-border:var(--dsw-alias-border-l2,#d8dedf);--hapi-hover:var(--dsw-alias-interactive-bg-hover,#eef2f1);
 --hapi-accent:var(--hapi-palette-accent,#359b6c);--hapi-danger:#d75c5c;--hapi-font-chrome:var(--dsw-font-xs-13,13px/20px var(--dsw-font-family,system-ui,sans-serif));--hapi-font-body:var(--dsw-font-s-14,14px/22px var(--dsw-font-family,system-ui,sans-serif));--hapi-font-small:var(--dsw-font-xxxs-11,11px/14px var(--dsw-font-family,system-ui,sans-serif));--hapi-font-title:var(--dsw-font-base-strong-16,500 16px/24px var(--dsw-font-family,system-ui,sans-serif));--hapi-font-section:var(--dsw-font-s-strong-14,500 14px/22px var(--dsw-font-family,system-ui,sans-serif));--hapi-radius:var(--dsw-radius-sm,8px);color:var(--hapi-fg);font:inherit;
}
.hapi-workspace {display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;overflow:clip;background:var(--hapi-bg)}
.hapi-workspace-toolbar {display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:38px;padding:3px 8px 3px max(12px,var(--dsh-frame-leading-clearance,0px));border-bottom:1px solid var(--hapi-border);flex-shrink:0}
.hapi-workspace-brand {display:flex;align-items:center;gap:7px;min-width:0;font:var(--hapi-font-chrome);color:var(--hapi-secondary)}
.hapi-workspace-brand>svg {color:var(--hapi-accent)}
.hapi-workspace-brand>strong {font-weight:600;color:var(--hapi-fg)}.hapi-workspace-brand>span {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--hapi-font-small)}
.hapi-workspace-tools,.hapi-button-row {display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.hapi-workspace-tools {flex-wrap:nowrap}.hapi-icon-button {display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:29px;height:29px;padding:5px;border:0;border-radius:5px;background:transparent;color:inherit;cursor:pointer}
.hapi-icon-button:hover,.hapi-icon-button[aria-pressed=true] {background:var(--hapi-hover)}
.hapi-icon-button:disabled {opacity:.3;cursor:default}.hapi-icon-button:focus-visible,.hapi-menu>summary:focus-visible {outline:2px solid var(--hapi-accent);outline-offset:-1px}
.hapi-workspace-stage {position:relative;flex:1;min-height:0;min-width:0;overflow:hidden;overflow:clip}
.hapi-window {position:absolute;inset:0;visibility:hidden;pointer-events:none}.hapi-window-active {visibility:visible;pointer-events:auto}
.hapi-session-loading {display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:0;padding:16px;text-align:center;color:var(--hapi-secondary);font:var(--hapi-font-chrome)}.hapi-session-loading>p {margin:0}.hapi-session-loading-hint {font:var(--hapi-font-small);opacity:.75}.hapi-session-loading-overlay {position:absolute;inset:0;z-index:2;background:var(--hapi-bg)}.hapi-session-loading-spinner {width:18px;height:18px;border:2px solid var(--hapi-border);border-top-color:var(--hapi-accent);border-radius:50%;animation:hapi-spin .9s linear infinite}@keyframes hapi-spin {to {transform:rotate(360deg)}}
.hapi-pane {position:absolute;display:flex;flex-direction:column;min-width:0;min-height:0;padding:2px;box-sizing:border-box;outline:0;container-type:inline-size;container-name:hapi-pane}
.hapi-pane::after {content:"";position:absolute;inset:2px;border:1px solid transparent;border-radius:0;pointer-events:none;z-index:3}
.hapi-pane:hover::after {border-color:var(--hapi-border)}
.hapi-pane-focused::after {border-color:var(--hapi-border)}
.hapi-pane-focused>.hapi-pane-header {box-shadow:inset 2px 0 var(--hapi-accent)}
.hapi-pane-header {position:relative;z-index:4;display:flex;align-items:center;flex-wrap:nowrap;overflow:visible;flex:0 0 auto;gap:2px;min-width:0;min-height:34px;padding:2px 5px;border-bottom:1px solid var(--hapi-border);border-radius:0;background:var(--hapi-muted);color:var(--hapi-fg);font:var(--hapi-font-chrome)}
.hapi-pane-heading {display:flex;align-items:center;gap:7px;flex:1 1 0;min-width:0;overflow:hidden;max-width:100%;padding:3px;cursor:grab}
.hapi-pane-heading>span:last-child {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.hapi-pane-heading[draggable=true]:active {cursor:grabbing}
.hapi-pane-toolbar {display:flex;align-items:center;justify-content:flex-end;flex-wrap:nowrap;overflow:visible;flex:0 1 auto;gap:1px;min-width:0;margin-left:auto}
.hapi-pane-toolbar>.hapi-icon-button,.hapi-pane-toolbar>.hapi-menu>summary {width:28px;height:28px}
.hapi-pane-header:has(.hapi-menu[open]) {z-index:8}
.hapi-pane-status-slot {display:flex;flex:0 0 auto;min-width:0}.hapi-pane-status-slot:empty {display:none}
.hapi-pane-source-status {width:100%;min-width:0;border-bottom:1px solid var(--hapi-border);margin-bottom:4px}
.hapi-pane-source-status>summary {cursor:pointer;padding:8px;color:var(--hapi-fg);border-radius:4px}
.hapi-pane-source-status>summary:hover {background:var(--hapi-hover)}
.hapi-pane-source-status>summary:focus-visible {outline:2px solid var(--hapi-accent);outline-offset:-2px}
.hapi-pane-source-details {display:flex;flex-direction:column;min-width:0;padding:4px 8px 10px;gap:9px;white-space:normal;overflow-wrap:anywhere}
.hapi-pane-source-details p {margin:4px 0}.hapi-pane-source-details pre {white-space:pre-wrap;max-height:200px;overflow:auto}
.hapi-pane-source-details button {font:inherit;cursor:pointer;padding:6px 8px;border:1px solid var(--hapi-border);border-radius:4px;color:var(--hapi-fg);background:var(--hapi-muted)}
.hapi-pane-source-details button:disabled {opacity:.5;cursor:default}
.hapi-pane-source-details output {color:var(--hapi-secondary);font:var(--hapi-font-small)}
.hapi-native-dock:empty,.hapi-native-dock:not(:has(.hapi-native-request)):not(:has(.hapi-native-plan)) {display:none}
.hapi-dot {display:inline-block;width:6px;height:6px;border-radius:50%;flex:0 0 6px;background:var(--hapi-secondary);opacity:.45}
.hapi-dot-running {background:var(--hapi-accent);opacity:1;box-shadow:0 0 0 3px color-mix(in srgb,var(--hapi-accent) 12%,transparent)}
.hapi-pane-body {display:flex;flex:1;min-width:0;min-height:0;position:relative;isolation:isolate;z-index:0;overflow:hidden;overflow:clip;border-radius:0 0 4px 4px;background:var(--hapi-bg)}
.hapi-pane-body>div {width:100%;min-height:0}.hapi-conversation {display:flex;flex-direction:column;min-width:0;min-height:0;flex:1;height:100%;overflow:hidden;overflow:clip}
.hapi-source-download {display:inline-flex;align-items:center;flex:0 0 auto;gap:6px;min-width:max-content;font:var(--hapi-font-small);white-space:nowrap}.hapi-source-download>button {border:1px solid var(--hapi-border);border-radius:6px;background:var(--hapi-bg);color:var(--hapi-fg);padding:5px 8px;font:inherit;white-space:nowrap;cursor:pointer}.hapi-source-download>button:disabled {opacity:.5;cursor:wait}.hapi-source-download>.hapi-error {max-width:220px}
.hapi-conversation-content {display:flex;flex:1;min-height:0;min-width:0;position:relative;overflow:hidden;overflow:clip}.hapi-conversation-content>div {flex:1;min-height:0;min-width:0;width:100%}
.hapi-conversation-native [data-slot="conversation.input.model"],.hapi-conversation-native [data-slot="conversation.input.permission"],.hapi-conversation-native [data-slot="conversation.input.plan"] {display:none!important}
.hapi-remote-shell {height:100%;min-height:0;min-width:0;flex:1;display:flex;flex-direction:column;overflow:hidden;overflow:clip;--dsh-frame-leading-clearance:0px;--dsh-frame-top-clearance:0px}
.hapi-host-frame {flex:1;min-height:0;position:relative;overflow:hidden;overflow:clip}
.hapi-host-frame {container-type:inline-size}
/* The workspace pane header owns the single pane title. The official session
   header keeps its actions, utilities and view tabs without a second title. */
.hapi-remote-shell [data-window-drag] {min-height:0;padding:5px 10px 0}
.hapi-remote-shell [data-window-drag] [class*="_titleRow"] {min-height:0}
.hapi-remote-shell [data-window-drag] [class*="_headerUtilities"] {margin-left:8px;gap:4px}
.hapi-remote-shell [data-window-drag] [class*="_crumbs"] {display:none!important}
.hapi-remote-shell [data-window-drag] [data-conversation-header-leading]:empty {display:none}
.hapi-remote-shell [data-conversation-tabs] {margin-top:2px;gap:20px;padding-left:0;overflow-x:auto;scrollbar-width:none;white-space:nowrap}
.hapi-remote-shell [data-conversation-tabs] button {padding:0 0 5px;font-size:13px;line-height:16px}
.hapi-native-dock {min-width:0;width:100%;max-height:min(35dvh,300px);overflow:auto;scrollbar-width:thin}
.hapi-source-state-view {padding:16px;max-width:900px;box-sizing:border-box;color:var(--hapi-fg);font:var(--hapi-font-chrome);overflow-wrap:anywhere}.hapi-source-state-view h2 {font:var(--hapi-font-title)}.hapi-source-state-view h3 {font:var(--hapi-font-section)}.hapi-source-state-view>p {color:var(--hapi-secondary)}.hapi-source-state-view dl {display:grid;gap:8px}.hapi-source-state-view dl>div {display:grid;grid-template-columns:minmax(80px,1fr) minmax(0,3fr);gap:12px}.hapi-source-state-view dt {color:var(--hapi-secondary)}.hapi-source-state-view dd {margin:0;min-width:0}.hapi-source-state-view dd small {display:block;color:var(--hapi-secondary)}.hapi-source-state-view section {border-top:1px solid var(--hapi-border);margin-top:16px}.hapi-source-state-view section p {white-space:pre-wrap}.hapi-source-state-empty {padding:16px;color:var(--hapi-secondary)}
.hapi-host-frame [data-sidebar-right-panel="fullscreen"] {width:100cqw!important;max-width:100cqw!important;--dsh-sidebar-width:100cqw!important}
.hapi-plugin-view-shell [data-slot="root"]>div:has(>[data-shell-overlay]) {grid-template-columns:0 0 minmax(0,1fr)!important}
.hapi-plugin-view-shell [data-sidebar-right-panel] {width:100cqw!important;max-width:100cqw!important;--dsh-sidebar-width:100cqw!important}
.hapi-plugin-view-shell [data-side="rightbar"] {display:none}
.hapi-plugin-view-shell [data-slot="main"] {visibility:hidden;pointer-events:none}
[data-slot="root"]>div:has(>[data-shell-overlay]):has(>[class]>.hapi-workspace)>[data-rightbar-col] {display:none}
.hapi-remote-shell [data-slot="root"]>div:has(>[data-shell-overlay]) {padding-top:0!important}
.hapi-remote-shell [data-slot="root"]>div:has(>[data-shell-overlay])>div:has(>[data-slot="main"]) {grid-column:1 / 3;grid-row:1}
.hapi-remote-shell [data-slot="root"]>div:has(>[data-shell-overlay])>[data-rightbar-col] {grid-column:3;grid-row:1}
.hapi-remote-shell [data-slot="root"]>div:has(>[data-shell-overlay])>div:has(>[data-slot="sidebar"]) {display:none}
.hapi-remote-shell [data-slot="sidebar"],.hapi-remote-shell [data-shell-leading],.hapi-remote-shell [data-side="sidebar"] {display:none!important}
/* One compact utility cluster for the pane's global entries, seated in the
   official session header instead of a permanent full-width tool row. */
.hapi-pane-tools {display:flex;align-items:center;gap:2px;flex:none;min-width:0}
.hapi-pane-tools-select {min-width:0;max-width:132px;padding:2px 4px;border:1px solid transparent;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--hapi-secondary);font:var(--hapi-font-small);cursor:pointer}
.hapi-pane-tools-select:hover,.hapi-pane-tools-select:focus-visible {border-color:var(--hapi-border);color:var(--hapi-fg)}
.hapi-pane-tools-button {display:inline-flex;align-items:center;gap:4px;height:24px;padding:2px 6px;border:0;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--hapi-secondary);font:var(--hapi-font-small);cursor:pointer;white-space:nowrap}
.hapi-pane-tools-button:hover,.hapi-pane-tools-button[aria-pressed=true] {background:var(--hapi-hover);color:var(--hapi-fg)}
.hapi-pane-tools-settings:empty {display:none}
.hapi-pane:not(.hapi-pane-focused) .hapi-pane-tools {opacity:.72}
.hapi-pane-tool-error {flex:0 0 auto;padding:5px 10px;color:var(--hapi-danger);font:var(--hapi-font-small);overflow-wrap:anywhere;border-bottom:1px solid var(--hapi-border)}
.hapi-empty {display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:28px;overflow:auto;box-sizing:border-box;text-align:center;color:var(--hapi-secondary)}
.hapi-empty>svg {color:var(--hapi-accent);opacity:.6}.hapi-empty h2 {font:var(--hapi-font-title);margin:0;color:var(--hapi-fg)}.hapi-empty p {font:var(--hapi-font-chrome);line-height:1.6;max-width:320px;margin:0}.hapi-empty kbd {font:var(--hapi-font-small);font-family:var(--ds-font-family-code,ui-monospace,monospace);opacity:.7}
.hapi-empty>button,.hapi-native button:not(:where(.hhpi-source-approval *,.hhpi-plan-actions *,[data-hhpi-tool-detail] *)),.hapi-dialog button:not(.hapi-icon-button):not(.hhpi-source-create *),.hapi-notice>button:not(.hapi-icon-button) {padding:6px 10px;background:var(--hapi-muted);color:var(--hapi-fg);border:1px solid var(--hapi-border);border-radius:var(--dsw-radius-xs,4px);cursor:pointer;font:var(--hapi-font-chrome)}
.hapi-empty>button:hover,.hapi-native button:not(:where(.hhpi-source-approval *,.hhpi-plan-actions *,[data-hhpi-tool-detail] *)):hover,.hapi-dialog button:not(.hapi-icon-button):not(.hhpi-source-create *):hover {background:var(--hapi-hover)}
.hapi-native button:disabled:not(:where(.hhpi-source-approval *,.hhpi-plan-actions *,[data-hhpi-tool-detail] *)),.hapi-dialog button:disabled:not(.hhpi-source-create *) {opacity:.45;cursor:default}.hapi-loading {padding:20px;font:var(--hapi-font-chrome);color:var(--hapi-secondary)}
.hapi-resize {position:absolute;z-index:6;touch-action:none;outline:0}.hapi-resize-horizontal {width:7px;transform:translateX(-50%);cursor:col-resize}.hapi-resize-vertical {height:7px;transform:translateY(-50%);cursor:row-resize}
.hapi-resize:hover,.hapi-resize:focus-visible {background:color-mix(in srgb,var(--hapi-accent) 45%,transparent)}
.hapi-statusbar {display:flex;align-items:stretch;height:35px;min-height:35px;flex:0 0 auto;border-top:1px solid var(--hapi-border);padding:0 6px 0 0;gap:0;font:var(--hapi-font-chrome);color:var(--hapi-secondary);background:var(--hapi-muted);box-sizing:border-box}
.hapi-window-tabs-shell {position:relative;display:flex;align-items:stretch;min-width:0;flex:0 1 auto;height:100%;overflow:hidden}
.hapi-window-tabs-shell::before,.hapi-window-tabs-shell::after {content:"";position:absolute;top:0;bottom:0;width:14px;pointer-events:none;z-index:3;opacity:0;transition:opacity 120ms ease}
.hapi-window-tabs-shell::before {left:0;background:linear-gradient(to right,color-mix(in srgb,var(--hapi-fg) 10%,transparent),transparent)}
.hapi-window-tabs-shell::after {right:0;background:linear-gradient(to left,color-mix(in srgb,var(--hapi-fg) 10%,transparent),transparent)}
.hapi-window-tabs-shell[data-scroll-left=true]::before,.hapi-window-tabs-shell[data-scroll-right=true]::after {opacity:1}
.hapi-window-tabs {display:flex;align-items:stretch;flex:1 1 auto;min-width:0;height:100%;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}
.hapi-window-tabs::-webkit-scrollbar {display:none}
/* Share the available strip; overflow only once tabs reach a usable minimum. */
.hapi-workspace:not(.hapi-workspace-mobile) .hapi-window-tabs-shell {flex:1 1 0}
.hapi-workspace:not(.hapi-workspace-mobile) .hapi-window-tab {flex:1 1 0;min-width:88px;container-type:inline-size}
.hapi-workspace:not(.hapi-workspace-mobile) .hapi-window-tab-active.hapi-window-tab {min-width:176px}
@container (width < 152px) {
 .hapi-window-tabs .hapi-window-tab>button[role=tab] {gap:4px;padding:0 7px}
 .hapi-window-tabs .hapi-window-tab:not(.hapi-window-tab-active) .hapi-window-tab-close {position:absolute;right:0;top:50%;transform:translateY(-50%);pointer-events:none}
 .hapi-window-tabs .hapi-window-tab:not(.hapi-window-tab-active):is(:hover,:focus-within) .hapi-window-tab-close {pointer-events:auto}
 .hapi-window-tabs .hapi-window-tab:not(.hapi-window-tab-active):is(:hover,:focus-within)>button[role=tab] {padding-right:26px}
 .hapi-window-tabs .hapi-window-session {display:none}
}
@container (width < 96px) {
 .hapi-window-tabs .hapi-window-position {display:none}
}
@media (hover:none),(pointer:coarse) {
 .hapi-window-tabs .hapi-window-tab:not(.hapi-window-tab-active) .hapi-window-tab-close {position:static;transform:none;pointer-events:auto}
}
.hapi-window-tab {position:relative;display:flex;align-items:stretch;flex:0 0 auto;height:100%;min-width:96px;max-width:224px;border-right:1px solid var(--hapi-border);background:transparent;color:var(--hapi-secondary);box-sizing:border-box;transition:background-color 90ms ease,color 90ms ease}
.hapi-window-tab:hover {background:var(--hapi-hover);color:var(--hapi-fg)}
.hapi-window-tab.hapi-window-tab-active {color:var(--hapi-fg);background:var(--hapi-bg);box-shadow:inset 0 -2px 0 var(--hapi-accent);font-weight:500}
.hapi-window-tab.hapi-window-tab-preview .hapi-window-label {font-style:italic}
.hapi-window-tab>button[role=tab] {display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0;height:100%;white-space:nowrap;border:0;padding:0 10px;font:inherit;background:transparent;color:inherit;cursor:pointer;text-align:left;overflow:hidden}
.hapi-window-tab.hapi-window-tab-closable>button[role=tab] {padding-right:4px}
.hapi-window-tab>button[role=tab]:focus-visible {outline:2px solid var(--hapi-accent);outline-offset:-2px}
.hapi-window-tab-close {flex:0 0 auto;align-self:center;width:20px;height:20px;margin-right:4px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--hapi-secondary);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity 100ms ease,background-color 100ms ease,color 100ms ease}
.hapi-window-tab-close svg {width:12px;height:12px}
.hapi-window-tab:hover .hapi-window-tab-close,.hapi-window-tab:focus-within .hapi-window-tab-close,.hapi-window-tab.hapi-window-tab-active .hapi-window-tab-close {opacity:.72}
.hapi-window-tab-close:hover {opacity:1!important;background:var(--hapi-hover);color:var(--hapi-fg)}
@media (hover:none),(pointer:coarse) {.hapi-window-tab-close {opacity:.72;min-width:26px;min-height:26px}}
.hapi-tabs-scrollbar {position:absolute;left:0;right:0;bottom:0;height:3px;z-index:4;opacity:0;pointer-events:none;transition:opacity 360ms linear}
.hapi-window-tabs-shell[data-overflow=false] .hapi-tabs-scrollbar {display:none}
.hapi-window-tabs-shell:hover .hapi-tabs-scrollbar,.hapi-window-tabs-shell[data-scrolling=true] .hapi-tabs-scrollbar,.hapi-window-tabs-shell[data-dragging=true] .hapi-tabs-scrollbar {opacity:1;pointer-events:auto;transition:opacity 100ms linear}
.hapi-tabs-scrollbar-thumb {position:absolute;top:0;left:0;height:3px;border-radius:2px;background:color-mix(in srgb,var(--hapi-secondary) 46%,transparent);cursor:pointer;will-change:transform}
.hapi-tabs-scrollbar-thumb:hover,.hapi-window-tabs-shell[data-dragging=true] .hapi-tabs-scrollbar-thumb {background:color-mix(in srgb,var(--hapi-fg) 48%,transparent)}
.hapi-statusbar-actions {display:flex;align-items:center;gap:2px;flex:0 0 auto;padding:0 4px;height:100%;box-sizing:border-box}
.hapi-window-tabs-shell[data-overflow=true]+.hapi-statusbar-actions {border-left:1px solid var(--hapi-border)}
.hapi-pane-actions {margin-left:0;flex:0 0 auto}.hapi-pane-actions>summary {width:26px;height:26px}.hapi-pane-actions .hapi-menu-content {top:auto;bottom:calc(100% + 4px);right:0;left:auto}.hapi-window-context {position:fixed;right:auto;bottom:auto;z-index:10000;min-width:min(230px,calc(100vw - 16px));overscroll-behavior:contain;box-sizing:border-box;color:var(--hapi-fg)}.hapi-window-context>button:focus-visible {background:var(--hapi-hover);outline:2px solid var(--hapi-accent);outline-offset:-2px}.hapi-window-context>[role=separator] {border:0;border-top:1px solid var(--hapi-border);margin:4px}
.hapi-window-count {flex:0 0 auto;opacity:.62;font:var(--hapi-font-small);padding:0 4px;border-radius:999px;background:var(--hapi-hover)}.hapi-prefix {margin-left:auto;align-self:center;font:inherit;border:0;background:transparent;color:var(--hapi-secondary);white-space:nowrap;cursor:pointer;padding:4px 6px}
.hapi-prefix-active {color:var(--hapi-accent)}.hapi-persistence {align-self:center;font:var(--hapi-font-small);color:var(--hapi-secondary);padding:0 2px}.hapi-persistence-saved {color:var(--hapi-accent)}.hapi-persistence-failed {color:var(--hapi-danger)}
.hapi-menu {position:relative;flex:0 0 auto}.hapi-menu>summary {list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:center;width:24px;height:25px;border-radius:4px}.hapi-menu>summary::-webkit-details-marker {display:none}.hapi-menu>summary:hover,.hapi-menu[open]>summary {background:var(--hapi-hover)}
.hapi-menu-content {position:absolute;right:0;top:100%;display:flex;flex-direction:column;box-sizing:border-box;width:max-content;min-width:min(200px,calc(100vw - 16px));max-width:min(300px,calc(100vw - 16px));max-height:min(520px,70dvh);overflow:auto;z-index:40;background:var(--hapi-bg);border:1px solid var(--hapi-border);border-radius:var(--hapi-radius);padding:4px;box-shadow:0 5px 25px #0002;font:var(--hapi-font-chrome)}
.hapi-layout-sync-help {padding:8px;color:var(--hapi-secondary);white-space:normal;line-height:1.45}
.hapi-menu-content>button {border:0;border-radius:var(--dsw-radius-xs,4px);display:block;background:transparent;color:var(--hapi-fg);text-align:left;padding:6px 8px;cursor:pointer;font:inherit}.hapi-menu-content>button:hover {background:var(--hapi-hover)}.hapi-menu-content>button:disabled {opacity:.4;cursor:default}
.hapi-sidebar-context {position:fixed;right:auto;bottom:auto;z-index:10000;min-width:min(230px,calc(100vw - 16px));overscroll-behavior:contain;box-sizing:border-box;color:var(--hapi-fg)}
.hapi-sidebar-context>button:focus-visible {background:var(--hapi-hover);outline:2px solid var(--hapi-accent);outline-offset:-2px}.hapi-sidebar-context>[role=separator] {border:0;border-top:1px solid var(--hapi-border);margin:4px}
.hapi-session-menu-heading {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:270px;padding:5px 9px;color:var(--hapi-secondary);font:var(--hapi-font-small)}.hapi-sidebar-context>button[data-danger=true] {color:var(--hapi-danger)}
.hapi-source-export {display:flex;flex-direction:column;gap:9px}.hapi-source-export>h3,.hapi-source-export>p {margin:0}.hapi-source-export>label {display:flex;align-items:center;gap:10px}.hapi-source-export>label select {flex:1}
@media (pointer:coarse) {.hapi-sidebar-context>button,.hapi-menu-content>button,.hapi-pane-tools-button {min-height:44px}.hapi-menu>summary,.hapi-mobile-pane-bar>.hapi-icon-button {min-width:36px;min-height:36px}}
@media (pointer:coarse) {.hapi-pane-toolbar>.hapi-icon-button,.hapi-pane-toolbar>.hapi-menu>summary {min-width:44px;min-height:44px}}
.hapi-notice {display:flex;align-items:center;gap:8px;padding:5px 10px;background:var(--hapi-muted);border-bottom:1px solid var(--hapi-border);border-left:3px solid var(--hapi-danger);font:var(--hapi-font-chrome);color:var(--hapi-secondary);flex:0 0 auto}.hapi-notice>span {flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hapi-session-sidebar {display:flex;flex:1;flex-direction:column;min-height:0;width:100%;box-sizing:border-box;padding:5px 8px 0;overflow:hidden}
.hapi-session-sidebar>header {display:flex;align-items:center;gap:6px;padding:2px 4px 6px;font:var(--hapi-font-chrome)}.hapi-session-sidebar>header>strong {font-weight:600}.hapi-session-sidebar>header>span {font:var(--hapi-font-small);color:var(--hapi-secondary)}.hapi-session-sidebar>header>button {margin-left:auto;width:24px;height:24px}
.hapi-search {display:flex;align-items:center;gap:7px;padding:5px 8px;border:1px solid var(--hapi-border);border-radius:6px;background:var(--hapi-bg);color:var(--hapi-secondary)}
.hapi-search>input {font:var(--hapi-font-chrome);border:0;background:transparent;color:var(--hapi-fg);outline:0;min-width:0;width:100%;padding:2px}.hapi-search:focus-within {border-color:var(--hapi-accent)}
.hapi-sidebar-search-controls {position:relative;display:flex;gap:4px;align-items:center;min-height:32px;flex:0 0 auto}.hapi-sidebar-search-controls:has(.hapi-sidebar-calendar) {z-index:120}.hapi-sidebar-search-controls>.hapi-search {flex:1;min-width:0}.hapi-sidebar-search-controls button {font:inherit;color:inherit;cursor:pointer}.hapi-search-chip {display:flex;align-items:center;min-width:0;max-width:calc(100% - 36px);border-radius:18px;color:var(--hapi-secondary)}.hapi-search-chip-active {background:var(--hapi-hover);color:var(--hapi-accent)}.hapi-search-chip>button {border:0;background:transparent;min-width:0;display:flex;align-items:center;gap:6px;padding:6px;font:var(--hapi-font-small);text-align:left}.hapi-search-chip>button>span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hapi-search-chip svg {flex:none}.hapi-search-clear {flex:none;background:transparent;border:0;font:16px/1 system-ui!important;padding:2px 4px;min-height:24px;min-width:24px;border-radius:6px}.hapi-search-clear:hover {background:var(--hapi-hover)}.hapi-calendar-trigger {position:relative;display:grid;place-items:center;flex:none;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--hapi-secondary)!important}.hapi-calendar-trigger:hover {background:var(--hapi-hover)}.hapi-calendar-active {color:var(--hapi-accent)!important}.hapi-calendar-active>span {position:absolute;width:5px;height:5px;border-radius:50%;top:1px;right:1px;background:var(--hapi-accent)}
.hapi-calendar-backdrop {position:fixed;inset:0;background:transparent;border:0;z-index:1;cursor:default!important}.hapi-sidebar-calendar {position:absolute;z-index:2;top:calc(100% + 5px);right:0;width:100%;box-sizing:border-box;border:1px solid var(--hapi-border);background:var(--hapi-bg);color:var(--hapi-fg);border-radius:var(--dsw-radius-md,12px);box-shadow:0 8px 32px #0003;padding:10px;font:var(--hapi-font-small)}.hapi-sidebar-calendar>header {display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}.hapi-sidebar-calendar>header>button {background:transparent;border:0;border-radius:6px;width:27px;height:27px;font-size:20px}.hapi-sidebar-calendar button:hover {background:var(--hapi-hover)}.hapi-calendar-weekdays,.hapi-calendar-days {display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;text-align:center}.hapi-calendar-weekdays {color:var(--hapi-secondary);font-size:10px;padding:3px 0 6px}.hapi-calendar-days>button {position:relative;min-width:0;height:29px;background:transparent;border:0;border-radius:6px;color:var(--hapi-secondary);font-size:11px}.hapi-calendar-days>button[data-activity] {font-weight:600;color:var(--hapi-fg)}.hapi-calendar-days>button[aria-current=date] {box-shadow:inset 0 0 0 1px var(--hapi-border)}.hapi-calendar-days>button[data-in-range] {background:color-mix(in srgb,var(--hapi-accent) 13%,transparent);color:var(--hapi-accent)}.hapi-calendar-days>button[aria-pressed=true] {background:var(--hapi-accent);color:var(--hapi-bg)}.hapi-calendar-inputs {display:flex;gap:6px;margin-top:8px}.hapi-calendar-inputs>label {display:flex;flex-direction:column;gap:3px;flex:1;min-width:0;color:var(--hapi-secondary);font-size:10px}.hapi-calendar-inputs input {background:var(--hapi-bg);color:var(--hapi-fg);border:1px solid var(--hapi-border);border-radius:var(--dsw-radius-xs,4px);padding:3px;min-width:0;max-width:100%;box-sizing:border-box;font:var(--hapi-font-small)}.hapi-sidebar-calendar>footer {display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:8px;padding-top:7px;border-top:1px solid var(--hapi-border);font-size:10px}.hapi-sidebar-calendar>footer>span {color:var(--hapi-secondary)}.hapi-sidebar-calendar>footer>button {background:transparent;border:0;color:var(--hapi-accent);padding:3px;text-align:right}
.hapi-sidebar-options .hapi-session-filters {display:flex;gap:5px;margin:0 0 2px;padding:0}.hapi-session-filters>select {flex:1;min-width:0;width:50%;padding:4px;border:1px solid var(--hapi-border);background:var(--hapi-bg);color:var(--hapi-fg);border-radius:var(--dsw-radius-xs,4px);font:var(--hapi-font-small)}
.hapi-session-list {flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding-bottom:8px;scrollbar-width:thin}.hapi-list-empty {font:var(--hapi-font-chrome);color:var(--hapi-secondary);text-align:center;padding:16px 8px;line-height:1.6}
.hapi-session-row {position:relative;display:flex;align-items:flex-start;gap:1px;border-radius:var(--dsw-radius-xs,4px);margin-bottom:1px}.hapi-session-row:hover {background:var(--hapi-hover)}.hapi-session-selected {background:var(--hapi-hover);box-shadow:inset 2px 0 var(--hapi-accent)}
.hapi-session-open {display:block;flex:1;min-width:0;padding:6px 4px 6px 8px;border:0;border-radius:var(--dsw-radius-xs,4px);cursor:pointer;background:transparent;color:inherit;text-align:left;font:inherit}
.hapi-session-title {display:flex;align-items:center;gap:6px;font:var(--hapi-font-chrome)}.hapi-session-name {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;font-weight:500}.hapi-session-open-mark {color:var(--hapi-accent);font-size:11px}
.hapi-session-meta {display:flex;align-items:center;gap:6px;padding-top:3px;font:var(--hapi-font-small);color:var(--hapi-secondary)}
.hapi-session-time {font:var(--hapi-font-small);color:var(--hapi-secondary);white-space:nowrap;max-width:66px;overflow:hidden;text-overflow:ellipsis;flex:none}.hapi-session-source-state {display:flex;gap:7px;flex-wrap:wrap;padding:2px 0 0 12px;font:var(--hapi-font-small);color:var(--hapi-secondary)}.hapi-session-source-state:empty {display:none}.hapi-session-source-state>span {white-space:nowrap}.hapi-session-tier {color:var(--hapi-accent);font-size:10px;font-weight:600}.hapi-session-request-count {color:#b57b19}.hapi-session-background-count {color:var(--hapi-accent)}.hapi-sidebar-options select {min-width:0;margin-left:auto;max-width:50%;font:var(--hapi-font-small);background:var(--hapi-bg);color:var(--hapi-fg);border:1px solid var(--hapi-border);border-radius:var(--dsw-radius-xs,4px);padding:3px}
.hapi-engine {font:var(--hapi-font-small);line-height:1.3;padding:1px 4px;border-radius:3px;background:var(--hapi-muted);color:var(--hapi-secondary);flex:0 0 auto}.hapi-engine-codex {color:var(--hapi-accent);background:color-mix(in srgb,var(--hapi-accent) 10%,transparent)}
.hapi-session-menu {margin-top:5px;opacity:0}.hapi-session-row:hover>.hapi-session-menu,.hapi-session-row:focus-within>.hapi-session-menu,.hapi-session-menu[open] {opacity:1}.hapi-session-menu .hapi-menu-content {z-index:60}
.hapi-ellipsis {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hapi-archived-toggle {display:flex;align-items:center;gap:6px;padding:5px 4px;font:var(--hapi-font-small);color:var(--hapi-secondary);cursor:pointer}.hapi-archived-toggle>input {accent-color:var(--hapi-accent)}
.hapi-session-quick-actions {display:none}
@media (hover:hover) and (pointer:fine) {
 .hapi-session-row:is(:hover,:focus-within) :is(.hapi-session-title,.hapi-session-meta) {padding-inline-end:78px}
 .hapi-session-row:is(:hover,:focus-within) .hapi-session-time {display:none}
 .hapi-session-row:is(:hover,:focus-within)>.hapi-session-quick-actions {position:absolute;inset-inline-end:25px;top:4px;z-index:2;display:flex;align-items:center;padding:1px;border-radius:4px;background:var(--hapi-bg);box-shadow:-8px 0 8px var(--hapi-hover),0 0 0 1px var(--hapi-border)}
 .hapi-session-quick-actions>.hapi-icon-button {width:24px;height:24px;padding:4px}
}
.hapi-session-rail {display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 0;color:var(--hapi-secondary)}.hapi-session-rail>span {font:var(--hapi-font-small)}
.hapi-dialog {width:min(420px,calc(100vw - 36px));max-height:80vh;overflow:auto;box-sizing:border-box;border:1px solid var(--hapi-border);border-radius:var(--dsw-radius-md,12px);padding:16px;background:var(--hapi-bg);box-shadow:0 15px 70px #0004;color:var(--hapi-fg);font:var(--hapi-font-body)}
.hapi-dialog:has(.hhpi-source-create) {width:min(480px,calc(100vw - 36px))}
.hapi-dialog::backdrop {background:#0005}.hapi-dialog>header {display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:14px}.hapi-dialog h2 {margin:0;font:var(--hapi-font-title)}.hapi-dialog p {font:var(--hapi-font-chrome);color:var(--hapi-secondary);line-height:1.6}
.hapi-dialog form>label {display:flex;flex-direction:column;gap:6px;font:var(--hapi-font-chrome)}.hapi-dialog input:not(.hhpi-source-create *) {border:1px solid var(--hapi-border);border-radius:6px;background:var(--hapi-bg);color:inherit;font:inherit;padding:9px}.hapi-dialog .hapi-button-row {justify-content:flex-end;margin-top:14px}
.hhpi-source-create,.hhpi-native-create {min-width:0;max-width:100%;display:flex;flex-direction:column;gap:12px}.hhpi-source-create .hhpi-create-field {display:flex;flex-direction:column;gap:6px;min-width:0;margin:0;font:var(--hapi-font-chrome)}.hhpi-source-create .hhpi-create-choice {display:block;min-width:0;width:100%}.hhpi-create-choice>button {display:flex;width:100%;justify-content:space-between;gap:10px}.hhpi-create-choice>button>span {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hhpi-source-create .hhpi-create-field>span {max-width:100%}.hhpi-source-create p {margin:0}.hhpi-source-create .hapi-button-row {margin-top:2px;gap:8px}.hhpi-create-empty {display:flex;flex-direction:column;gap:12px}
.hhpi-source-folder-picker {display:flex;flex-direction:column;gap:8px;min-width:0}.hhpi-source-folder-picker>.hhpi-create-field>span:last-child {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--hapi-secondary)}.hhpi-source-folder-picker .hapi-directory-browser {display:flex;flex-direction:column;gap:6px;margin-top:0;min-width:0}
.hhpi-folder-input-row {display:flex;align-items:center;gap:8px;min-width:0}
.hhpi-folder-input-row>:first-child {flex:1;min-width:0}
.hhpi-folder-input-row>button {flex-shrink:0;white-space:nowrap}
.hhpi-source-approval {margin:10px 0;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#d8dedf);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;gap:10px;min-width:0;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.hhpi-source-approval h3 {margin:0;font-size:14px;font-weight:600}
.hhpi-source-approval p,.hhpi-source-approval ul {margin:0}
.hhpi-source-approval pre {margin:0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f6f7f8);font:12px/1.55 var(--ds-font-family-code,ui-monospace,monospace);overflow:auto;max-height:220px;white-space:pre-wrap;overflow-wrap:anywhere}
.hhpi-approval-actions {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.hhpi-approval-actions>button {max-width:100%;height:auto;min-height:28px;white-space:normal}
.hhpi-source-approval form {display:flex;flex-direction:column;gap:12px;min-width:0}
.hhpi-source-approval fieldset {display:flex;flex-direction:column;gap:6px;min-width:0;margin:0;padding:0;border:0}
.hhpi-source-approval legend {padding:0;margin-bottom:6px;font-weight:500}
.hhpi-source-approval .hhpi-question-option {display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid transparent;border-radius:8px;cursor:pointer;min-width:0}
.hhpi-question-option:hover {background:var(--dsw-alias-interactive-bg-hover,#eef2f1)}
.hhpi-question-option:has(input:checked) {border-color:var(--dsw-alias-border-l2,#d8dedf);background:var(--dsw-alias-bg-layer-2,#f6f7f8)}
.hhpi-question-option:has(input:disabled) {cursor:default;opacity:.6}
.hhpi-question-option>span {min-width:0}
.hhpi-source-approval .hhpi-question-field {display:flex;flex-direction:column;gap:6px;min-width:0}
.hhpi-question-field>span,.hhpi-question-input {min-width:0;max-width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,#d8dedf);border-radius:8px;padding:6px 10px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit}
.hhpi-question-field>span {height:auto;min-height:34px}
.hhpi-question-input:focus-visible,.hhpi-question-field>span:focus-within {outline:2px solid var(--dsw-alias-state-business-primary,#359b6c);outline-offset:1px}
.hhpi-question-input:disabled {opacity:.6}
.hhpi-question-field small,.hhpi-question-option small {color:var(--dsw-alias-label-secondary,#65717b)}
.hhpi-source-approval .hhpi-question-radio {flex:none;width:16px;height:16px;padding:0;border:0;background:transparent}
.hhpi-question-radio input,.hhpi-question-option>input[type=checkbox] {flex:none;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-state-business-primary,#359b6c)}
.hhpi-question-option>input[type=checkbox] {order:-1}
.hhpi-question-option:has(input:focus-visible) {outline:2px solid var(--dsw-alias-state-business-primary,#359b6c);outline-offset:1px}
.hhpi-plan-actions {display:flex;flex-direction:column;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2,#d8dedf)}
.hhpi-plan-actions>div {display:flex;flex-wrap:wrap;gap:8px}
.hhpi-plan-actions>p {margin:0}
.hhpi-review-changes {display:inline-flex;align-items:center;gap:10px;margin-block:8px;padding:6px 10px;border-radius:7px;border:1px solid var(--hapi-border);color:inherit;background:transparent;cursor:pointer;font:var(--hapi-font-small)}
.hhpi-review-changes:hover {background:var(--hapi-muted)}
.hhpi-review-changes span {font-variant-numeric:tabular-nums;color:var(--success, #24815b)}
.hhpi-review-changes span+span {color:var(--danger, #ce4646)}
.hhpi-agy-artifact-card,.hhpi-agy-question-card {display:grid;justify-items:start;gap:8px;min-width:0;margin-block:8px;padding:12px;border:1px solid var(--hapi-border);border-radius:8px;overflow-wrap:anywhere}
.hhpi-agy-artifact-card header,.hhpi-agy-card-actions {display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.hhpi-agy-artifact-card small {background:var(--hapi-muted);color:var(--hapi-secondary);border-radius:4px;padding:2px 5px;font:var(--hapi-font-small)}
.hhpi-agy-artifact-card p,.hhpi-agy-question-card p {margin:0}
.hhpi-agy-question-card button[aria-pressed=true] {color:var(--hapi-accent);box-shadow:inset 0 0 0 1px currentColor}
.hhpi-agy-preview {overflow:auto;max-height:70vh;overflow-wrap:anywhere}
[data-hhpi-tool-detail] pre {padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f6f7f8);border:1px solid var(--dsw-alias-border-l2,#d8dedf);font:12px/1.55 var(--ds-font-family-code,ui-monospace,monospace)}
@media(pointer:coarse) {.hhpi-approval-actions>button {min-height:44px}}
.hapi-shortcuts {font:var(--hapi-font-chrome)}.hapi-shortcuts>div {display:flex;align-items:center;gap:16px;margin:9px 0}.hapi-shortcuts dt {width:82px;flex:0 0 auto}.hapi-shortcuts dd {margin:0}.hapi-shortcuts kbd {background:var(--hapi-muted);border:1px solid var(--hapi-border);border-radius:4px;padding:3px 7px;font:11px ui-monospace,monospace}
.hapi-native {min-width:0;max-height:none;flex:0 0 auto;border-top:0;background:transparent;font:var(--hapi-font-small);line-height:1.5;padding:0 2px}.hapi-native-request {border:1px solid var(--hapi-border);border-left:2px solid var(--hapi-accent);padding:8px;border-radius:5px;margin:6px 0}.hapi-native-request>header {display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px}.hapi-state {font:var(--hapi-font-small);color:var(--hapi-secondary)}
.hapi-native fieldset:not(:where(.hhpi-source-approval *)) {border:0;border-top:1px solid var(--hapi-border);padding:8px 0;margin:8px 0}.hapi-native legend:not(:where(.hhpi-source-approval *)) {padding:0;font:var(--hapi-font-chrome);line-height:1.6}.hapi-native textarea {width:100%;box-sizing:border-box;resize:vertical;min-height:48px;background:var(--hapi-bg);border:1px solid var(--hapi-border);border-radius:var(--dsw-radius-xs,4px);color:inherit;padding:7px;font:var(--hapi-font-chrome);margin-top:5px}
.hapi-native-option {display:flex;align-items:flex-start;gap:7px;padding:5px 0;cursor:pointer}.hapi-native-option input {accent-color:var(--hapi-accent)}.hapi-native-option small {display:block;color:var(--hapi-secondary);font:var(--hapi-font-small);line-height:1.5}.hapi-native .hapi-button-row {gap:5px;margin-top:7px}.hapi-native button:not(:where(.hhpi-source-approval *,.hhpi-plan-actions *,[data-hhpi-tool-detail] *)) {font-size:10px;padding:5px 8px}
.hapi-native-create>label,.hapi-create-models>label {display:flex;flex-direction:column;gap:5px;margin:10px 0;font:var(--hapi-font-chrome)}.hapi-native-create select {border:1px solid var(--hapi-border);border-radius:6px;padding:8px;font:inherit;color:var(--hapi-fg);background:var(--hapi-bg);min-width:0}.hapi-create-models {display:flex;gap:10px}.hapi-create-models>label {flex:1;min-width:0}.hapi-native-create>.hapi-create-checkbox {flex-direction:row;align-items:center;gap:7px}.hapi-create-checkbox>input {accent-color:var(--hapi-accent)}
.hapi-native details>summary {cursor:pointer;color:var(--hapi-secondary);font:var(--hapi-font-small);padding:3px 0}.hapi-native pre:not(:where(.hhpi-source-approval *,[data-hhpi-tool-detail] *)) {max-height:160px;overflow:auto;font:11px/1.6 var(--ds-font-family-code,ui-monospace,monospace);white-space:pre-wrap;overflow-wrap:anywhere}.hapi-native-delivery {padding:7px 0;border-top:1px solid var(--hapi-border)}.hapi-delivery-heading {display:flex;align-items:center;justify-content:space-between;gap:8px}.hapi-error {color:var(--hapi-danger);font:var(--hapi-font-small);line-height:1.5;overflow-wrap:anywhere;margin:6px 0;padding:5px 8px;border-left:2px solid var(--hapi-danger);border-radius:var(--dsw-radius-xs,4px);background:color-mix(in srgb,var(--hapi-danger) 7%,transparent)}
.hapi-fork-receipt {margin-top:15px;padding-top:12px;border-top:1px solid var(--hapi-border)}.hapi-fork-receipt>header {font:var(--hapi-font-chrome);margin-bottom:5px}.hapi-fork-receipt details {margin-top:10px;font:var(--hapi-font-small)}.hapi-fork-receipt summary {cursor:pointer}
.hapi-risk-checkbox {display:flex;align-items:flex-start;gap:6px;margin:8px 0;font:var(--hapi-font-small);line-height:1.6}.hapi-risk-checkbox input {accent-color:var(--hapi-accent);margin-top:2px}
.hapi-native-fork-action {display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--hapi-secondary);width:24px;height:24px;padding:4px;border-radius:4px;cursor:pointer}.hapi-native-fork-action:hover {color:var(--hapi-accent);background:var(--hapi-hover)}
.hapi-directory-browser {margin-top:10px;border:1px solid var(--hapi-border);border-radius:6px;padding:8px}.hapi-directory-browser>nav {display:flex;flex-wrap:wrap;gap:3px;border-bottom:1px solid var(--hapi-border);padding-bottom:6px}.hapi-directory-entries {max-height:170px;overflow:auto;margin:5px 0}.hapi-directory-entries>button {display:block;width:100%;text-align:left;border:0!important;background:transparent!important}.hapi-directory-entries>button:hover {background:var(--hapi-hover)!important}.hapi-directory-create {display:flex;gap:5px;margin-top:7px}.hapi-directory-create>input {min-width:0;flex:1}
.hapi-new-choice {display:grid;gap:12px;padding-top:8px}.hapi-new-choice>button {display:grid;gap:7px;text-align:left;padding:15px!important}.hapi-new-choice strong {font:var(--hapi-font-title)}.hapi-new-choice span {font:var(--hapi-font-chrome);line-height:1.5;color:var(--hapi-secondary)}
@media (pointer:coarse) {.hapi-session-menu {opacity:1}.hapi-icon-button {min-width:32px;min-height:32px}.hapi-pane-actions>summary {min-width:32px;min-height:32px}.hapi-resize-horizontal {width:12px}.hapi-resize-vertical {height:12px}}
@media (max-width:600px) {.hapi-prefix {font-size:0;width:12px;height:12px;border:1px solid var(--hapi-border);border-radius:3px}.hapi-prefix-active {background:var(--hapi-accent)}.hapi-workspace-toolbar {padding-left:max(8px,var(--dsh-frame-leading-clearance,0px));gap:5px}.hapi-workspace-brand>span {max-width:60px}.hapi-workspace-tools {gap:1px}.hapi-workspace-tools>.hapi-icon-button {width:27px}.hapi-empty {padding:16px}.hapi-statusbar {min-height:38px}}
@media (prefers-reduced-motion:reduce) {.hapi-workspace *,.hapi-session-sidebar * {scroll-behavior:auto!important}}
.hapi-topic {font:normal 14px/1 "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;flex:none;width:16px;text-align:center}
.hapi-activity {display:inline-flex;align-items:center;gap:3px;white-space:nowrap;flex:none;font:var(--hapi-font-small);font-weight:500;color:var(--hapi-secondary)}
.hapi-activity[data-activity=running],.hapi-activity[data-activity=completed] {color:var(--hapi-accent)}
.hapi-activity:is([data-activity=error],[data-activity=quota],[data-activity=interrupted]) {color:var(--hapi-danger)}
.hapi-activity[data-activity=permission] {color:light-dark(#995900,#ffbd60)}
.hapi-activity[data-activity=input] {color:light-dark(#6950b9,#c2aaff)}
.hapi-activity[data-activity=background],.hapi-unread {color:light-dark(#2469ae,#89c5ff)}
.hapi-unread {flex:none;vertical-align:middle}
.hapi-session-row[data-unread=true] .hapi-session-name {font-weight:600}
.hapi-session-meta>.hapi-activity {margin-right:2px}
.hapi-session-meta>.hapi-activity[data-activity=idle] {opacity:.75}
.hapi-session-meta>.hapi-activity[data-activity=idle] svg {width:15px;height:13px}
@keyframes hapi-session-working {to {transform:rotate(360deg)}}
@media (prefers-reduced-motion:no-preference) {.hapi-activity[data-activity=running] svg {animation:hapi-session-working 1.3s linear infinite}}
@container (width < 152px) {.hapi-window-tab .hapi-activity+.hapi-topic {display:none}}
.hapi-window-tab .hapi-topic {font-size:13px;width:14px}
.hapi-window-tab .hapi-activity {margin:0}
.hapi-session-row:is(:hover,:focus-within) .hapi-session-meta:has(.hapi-activity:not([data-activity=idle])) :is(.hapi-session-directory,.hapi-session-directory+span) {display:none}
.hapi-dock-indicator{position:absolute;inset:5px;border:2px solid var(--hapi-accent);border-radius:5px;background:color-mix(in srgb,var(--hapi-accent) 16%,transparent);pointer-events:none;z-index:80;box-sizing:border-box}
.hapi-dock-indicator[data-hapi-drop=left]{right:50%}.hapi-dock-indicator[data-hapi-drop=right]{left:50%}.hapi-dock-indicator[data-hapi-drop=top]{bottom:50%}.hapi-dock-indicator[data-hapi-drop=bottom]{top:50%}
.hapi-window-label {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto}.hapi-window-session {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:40%;flex:0 1 auto;color:var(--hapi-secondary);font:var(--hapi-font-small)}.hapi-window-position {flex:0 0 auto;color:var(--hapi-accent);font:var(--hapi-font-small);font-weight:500}
.hapi-window-switcher {display:flex;flex-direction:column;gap:6px}.hapi-window-switcher>button {display:flex;align-items:center;gap:10px;text-align:left}.hapi-window-switcher>button[aria-current=page] {border-color:var(--hapi-accent)}.hapi-window-switcher>button>span:not(.hapi-activity,.hapi-topic) {flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hapi-window-switcher small {color:var(--hapi-secondary)}
.hapi-sidebar-toolbar {display:flex;align-items:center;gap:3px;margin:0 0 5px;min-height:26px;flex:0 0 auto}.hapi-sidebar-toolbar .hapi-list-modes {display:flex;gap:2px;margin:0}.hapi-list-modes>button {border:0;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--hapi-secondary);padding:4px 7px;font:var(--hapi-font-small);cursor:pointer}.hapi-list-modes>button[aria-pressed=true] {background:var(--hapi-hover);color:var(--hapi-fg);font-weight:500}.hapi-sidebar-toolbar .hapi-list-modes {flex:0 0 auto}.hapi-status-select {flex:1 1 0;margin-left:auto;min-width:0;max-width:52%;padding:3px 4px;border:1px solid transparent;background:transparent;color:var(--hapi-secondary);border-radius:var(--dsw-radius-xs,4px);font:var(--hapi-font-small);cursor:pointer}.hapi-status-select:hover,.hapi-status-select:focus-visible {border-color:var(--hapi-border);color:var(--hapi-fg)}.hapi-sidebar-toolbar>.hapi-icon-button {width:22px;height:22px;padding:2px}.hapi-sidebar-toolbar>.hapi-mark-all {margin-left:0;width:22px;height:22px;padding:0;border:0;background:transparent;color:var(--hapi-secondary);border-radius:var(--dsw-radius-xs,4px);cursor:pointer;font:var(--hapi-font-small)}.hapi-sidebar-toolbar>.hapi-mark-all:hover {background:var(--hapi-hover);color:var(--hapi-fg)}
.hapi-session-list {overflow-anchor:none}.hapi-session-list-content {min-width:0}.hapi-recent-window {overflow-anchor:none}.hapi-recent-row {display:flow-root;width:100%;overflow-anchor:none}.hapi-session-date {padding:6px 8px 3px;color:var(--hapi-secondary);font:var(--hapi-font-small);font-weight:500}.hapi-session-date[data-following-day] {padding-top:12px}
.hapi-sidebar-options{color:var(--hapi-secondary);font:var(--hapi-font-small);padding:1px 4px 6px}.hapi-sidebar-options>summary{cursor:pointer;padding:3px 0}.hapi-sidebar-options>label{display:flex;align-items:center;gap:7px;line-height:1.5;margin:7px 0}.hapi-sidebar-options input[type=number]{margin-left:auto;max-width:55px;padding:3px;background:var(--hapi-bg);color:var(--hapi-fg);border:1px solid var(--hapi-border);border-radius:4px}
.hapi-sidebar-section{border-bottom:1px solid var(--hapi-border);margin-bottom:4px;padding-bottom:3px}.hapi-sidebar-section>button{display:flex;align-items:center;gap:6px;width:100%;border:0;background:transparent;color:var(--hapi-secondary);padding:5px 6px;font:var(--hapi-font-small);cursor:pointer;text-align:left}.hapi-sidebar-section>button>strong{flex:1;color:var(--hapi-fg);font-weight:600}.hapi-bucket-heading{font:var(--hapi-font-small);color:var(--hapi-secondary);padding:3px 9px}.hapi-folder-preview-actions{display:flex;gap:6px;flex-wrap:wrap;padding:3px 6px 6px}.hapi-folder-preview-actions>button{border:0;background:transparent;color:var(--hapi-accent);padding:4px;font:var(--hapi-font-small);cursor:pointer}
.hapi-date-filter {flex-shrink:0;font:var(--hapi-font-small);margin:0 0 6px;color:var(--hapi-secondary)}.hapi-date-filter>summary {cursor:pointer;padding:3px}.hapi-date-filter>div {display:flex;flex-wrap:wrap;gap:5px;margin:5px 0}.hapi-date-filter label {display:grid;gap:3px;min-width:0;flex:1}.hapi-date-filter input {min-width:0;width:100%;box-sizing:border-box;border:1px solid var(--hapi-border);border-radius:4px;background:var(--hapi-bg);color:var(--hapi-fg);font:inherit;padding:4px}.hapi-date-filter>button {font:inherit;border:0;background:transparent;color:var(--hapi-accent);cursor:pointer;padding:4px}.hapi-date-filter>button:disabled {opacity:.4;cursor:default}
.hapi-sidebar-count {padding:0 5px;border-radius:999px;background:var(--hapi-hover);line-height:16px}
.hapi-session-destination {color:var(--hapi-accent);white-space:nowrap;font:var(--hapi-font-small);flex-shrink:0;margin-left:auto}.hapi-session-directory {margin-left:auto}.hapi-pinned-sessions {border-bottom:1px solid var(--hapi-border);padding-bottom:5px;margin-bottom:7px}
.hapi-session-branch>.hapi-session-row {margin-left:calc(var(--hapi-row-depth,0) * 12px)}.hapi-tree-toggle {position:relative;flex-shrink:0;width:22px;align-self:center;display:flex;flex-direction:column;align-items:center;border:0;background:transparent;color:var(--hapi-secondary);padding:3px 1px;cursor:pointer;font:var(--hapi-font-chrome)}.hapi-tree-toggle>span {font:var(--hapi-font-small)}
.hapi-folder {margin-bottom:5px}.hapi-folder>header {display:flex;align-items:center;gap:3px;padding:2px 1px}.hapi-folder>header>button {display:flex;align-items:center;gap:5px;min-width:0;flex:1;background:transparent;border:0;color:var(--hapi-secondary);font:var(--hapi-font-small);cursor:pointer;padding:4px 3px}.hapi-folder-name {min-width:0;flex:1;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--hapi-fg);font-weight:500}.hapi-folder small {max-width:65px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--hapi-font-small);color:var(--hapi-secondary)}.hapi-folder>header .hapi-menu>summary {width:20px;height:20px}
.hapi-picker-back {border:0;background:transparent;color:var(--hapi-accent);font:var(--hapi-font-small);cursor:pointer}.hapi-mobile-session-layer {position:fixed;inset:0;z-index:900;display:flex;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);background:var(--dsw-alias-bg-base,#fff)}.hapi-session-picker {height:100%;background:var(--hapi-bg);padding:12px;box-sizing:border-box}.hapi-session-picker>header {min-height:36px}.hapi-session-picker .hapi-search input {font-size:16px}.hapi-session-picker .hapi-session-open {padding-top:13px;padding-bottom:13px}.hapi-session-picker .hapi-session-title {font:var(--hapi-font-body)}
.hapi-mobile-pane-bar {display:flex;align-items:center;flex:0 0 auto;gap:3px;border-top:1px solid var(--hapi-border);background:var(--hapi-muted);padding:2px 5px;min-height:34px;font:var(--hapi-font-chrome);color:var(--hapi-secondary)}
.hapi-pane-tabs {display:flex;min-width:0;flex:1;overflow-x:auto;scrollbar-width:none}.hapi-pane-tabs>button {display:flex;gap:6px;align-items:center;flex:0 0 auto;max-width:140px;white-space:nowrap;padding:7px;border:0;background:transparent;border-radius:4px;color:var(--hapi-secondary);font:inherit;cursor:pointer}.hapi-pane-tabs>button>span:last-child {overflow:hidden;text-overflow:ellipsis}.hapi-pane-tabs>button[aria-selected=true] {background:var(--hapi-bg);color:var(--hapi-fg);box-shadow:inset 0 -2px var(--hapi-accent);font-weight:500}.hapi-pane-tabs>button>span:first-child {color:var(--hapi-accent)}.hapi-pane-add {border:1px solid var(--hapi-border);border-radius:4px;padding:5px;background:var(--hapi-bg);color:var(--hapi-fg);font:inherit;cursor:pointer;white-space:nowrap}
.hapi-mobile-pane-bar .hapi-menu-content {top:auto;bottom:calc(100% + 5px)}
.hapi-workspace-mobile .hapi-pane {padding:0}.hapi-workspace-mobile .hapi-pane::after {display:none}.hapi-workspace-mobile .hapi-pane-body {border-radius:0}.hapi-workspace-mobile .hapi-pane-grip {display:none}.hapi-workspace-mobile .hapi-pane-actions {display:none}.hapi-workspace-mobile .hapi-workspace-tools>.hapi-icon-button {display:none}.hapi-workspace-mobile .hapi-workspace-toolbar {min-height:34px}.hapi-workspace-mobile .hapi-statusbar {min-height:34px;padding-bottom:env(safe-area-inset-bottom)}.hapi-workspace-mobile .hapi-window{display:none}.hapi-workspace-mobile .hapi-window-active{display:block}
.hapi-workspace-mobile .hapi-window-tabs-shell {flex:1 1 0}.hapi-workspace-mobile .hapi-window-tabs {flex:1}.hapi-workspace-mobile .hapi-window-tab {min-width:0;max-width:190px}.hapi-workspace-mobile .hapi-window-tab>button[role=tab] {padding:9px 8px;gap:5px}.hapi-workspace-mobile .hapi-window-tab.hapi-window-tab-closable>button[role=tab] {padding-right:2px}.hapi-workspace-mobile .hapi-window-tab-close {width:28px;height:28px;margin-right:2px;opacity:.72}.hapi-workspace-mobile .hapi-window-tab.hapi-window-tab-active .hapi-window-tab-close {opacity:.9}.hapi-workspace-mobile .hapi-tabs-scrollbar {display:none}.hapi-workspace-mobile .hapi-prefix {display:none}
.hapi-dialog:has(.hapi-files-browser),.hapi-dialog:has(.hapi-native-library),.hapi-dialog:has(.hapi-session-tools) {width:min(900px,calc(100vw - 28px));max-height:90dvh}.hapi-files-browser {height:min(65dvh,700px);min-height:250px;display:flex;flex-direction:column}.hapi-files-browser>.hapi-workbench {flex:1}
.hapi-sidebar-native {border-top:1px solid var(--hapi-border);padding:5px 4px;flex-shrink:0;color:var(--hapi-secondary);font:var(--hapi-font-small)}.hapi-sidebar-native>button {font:inherit;cursor:pointer;border:0;background:transparent;color:var(--hapi-fg);padding:6px 0;text-align:left}.hapi-sidebar-native details summary {cursor:pointer;padding:5px 0}.hapi-sidebar-native details>div {display:flex;align-items:center;gap:7px;padding:4px 0}.hapi-sidebar-native details small {margin-left:auto}
.hapi-native-library,.hapi-machine-panel,.hapi-session-tools {display:flex;flex-direction:column;gap:12px;font:var(--hapi-font-chrome);min-width:0}.hapi-native-library>header h2 {font:var(--hapi-font-title);margin:0}.hapi-native-library nav {display:flex;gap:7px}.hapi-native-library label,.hapi-machine-panel label,.hapi-session-tools label {display:flex;flex-direction:column;gap:5px}.hapi-native-library input,.hapi-native-library select,.hapi-session-tools input,.hapi-session-tools textarea,.hapi-machine-panel input,.hapi-machine-panel select {border:1px solid var(--hapi-border);border-radius:5px;padding:7px;background:var(--hapi-bg);color:var(--hapi-fg);font:inherit;min-width:0}.hapi-native-library textarea,.hapi-session-tools textarea {min-height:80px;resize:vertical;white-space:pre-wrap}.hapi-native-library button[aria-pressed=true] {border-color:var(--hapi-accent)!important;color:var(--hapi-accent)!important}
.hapi-source-panel>.hapi-source-panel {height:auto;min-height:0;overflow:visible;padding:16px 0;border-top:1px solid var(--hapi-border,#8884)}
.hapi-native-search {display:flex;gap:6px;flex-wrap:wrap}.hapi-native-search input {min-width:100px;flex:1}.hapi-native-history-list {max-height:46dvh;overflow:auto}.hapi-native-history-list article,.hapi-machine-panel article {border:1px solid var(--hapi-border);border-radius:5px;padding:10px;margin:7px 0;overflow-wrap:anywhere}.hapi-native-history-list article>header {display:flex;gap:7px;align-items:center}.hapi-native-history-list article p {margin:5px 0}.hapi-native-history-list input[type=checkbox] {accent-color:var(--hapi-accent)}.hapi-native-history-list code,.hapi-operation-status code {font:10px ui-monospace,monospace;overflow-wrap:anywhere}.hapi-operation-status p {margin:4px 0}.hapi-native-confirm {border:1px solid #bf8e3a;border-radius:6px;padding:10px;margin:7px 0}.hapi-native-confirm>button {margin-right:7px}.hapi-device-login {padding:10px;border:1px solid var(--hapi-border);border-radius:6px}.hapi-device-login code {display:block;font:20px ui-monospace,monospace;margin:8px 0}
.hapi-native-user-actions {display:flex;justify-content:flex-end;margin:0 0 9px}.hapi-native-rewind {font:var(--hapi-font-small);color:var(--hapi-secondary)}.hapi-native-rewind button {border:0;background:transparent;color:inherit;font:inherit;padding:4px 7px;cursor:pointer}.hapi-native-rewind button:hover {color:var(--hapi-accent,#359b6c)}.hapi-native-rewind>[role=group] {display:flex;flex-wrap:wrap;gap:5px;padding:8px;border:1px solid var(--hapi-border,#8884);border-radius:5px}
.hapi-native-question-progress {font:var(--hapi-font-small);color:var(--hapi-secondary)}.hapi-native-url {overflow-wrap:anywhere;color:var(--hapi-secondary);font:var(--hapi-font-small)}

/* Narrow pane splits: demote metadata before content, keep one row of tools. */
@container hapi-pane (max-width:560px) {
  .hapi-remote-shell [data-window-drag] {padding:4px 8px 0}
  .hapi-pane-tools-label {display:none}
  .hapi-pane-tools-select {max-width:96px}
}
@container hapi-pane (max-width:400px) {
  .hapi-pane-tools {gap:0}
  .hapi-pane-tools-select {max-width:72px;padding:2px}
  .hapi-pane-tools-button {padding:2px 3px}
  .hapi-remote-shell [data-conversation-tabs] {gap:10px}
  .hapi-remote-shell [data-conversation-header-corner] {display:none}
}
/* HAPI-owned error panels: one calm heading, raw detail on demand. */
.hapi-lease-error {display:flex;flex-direction:column;align-items:flex-start;gap:9px;margin:auto;max-width:520px;padding:20px;color:var(--hapi-secondary);font:var(--hapi-font-body)}
.hapi-lease-error h2 {margin:0;font:var(--hapi-font-title);color:var(--hapi-fg)}
.hapi-lease-error p {margin:0;overflow-wrap:anywhere}
.hapi-lease-error details {width:100%;font:var(--hapi-font-small);color:var(--hapi-secondary)}
.hapi-lease-error pre {margin:4px 0 0;max-height:160px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.5 var(--ds-font-family-code,ui-monospace,monospace)}
/* ===========================================================================
 * R8 — HAPI-style compact workspace composer (official bar retained).
 * Route C: no takeover, no repackage-private API. Official attach/editor/Stop/
 * Send nodes stay owned by ui-conversation; this block compacts toolbar chrome
 * and reveals plugin-owned controls through public slots. The editor retains
 * official auto-growth, font sizing and scroll limits. Pinned-hash class
 * names are confined to this compatibility block (dependency is pinned).
 * ========================================================================== */
.hapi-pane [data-composer-seat] {} /* anchor for readers */
.hapi-pane [data-composer-seat] [class*="_composerStack"] {gap:4px}
.hapi-pane [data-composer-card] {
  box-sizing:border-box;border-radius:20px;padding:5px 8px 3px;gap:2px;
  background:var(--dsw-specific-input-major);box-shadow:var(--dsw-elevation-soft);
}
.hapi-pane [data-composer-card] [class*="_row"] {flex-wrap:nowrap;align-items:center;gap:4px;min-height:26px;padding:2px 0 0}
.hapi-pane [data-composer-card] [class*="_tools"],
.hapi-pane [data-composer-card] [class*="_modes"] {gap:4px}
.hapi-pane [data-composer-card] [class*="_trailing"] {gap:5px;margin-left:auto}
.hapi-pane [data-composer-card] [class*="_standardControls"] {gap:4px}
.hapi-pane [data-composer-card] [class*="_add"] {width:26px;height:26px}
.hapi-pane [data-composer-card] [class*="_primary"] {width:30px;height:30px;transform:none}
.hapi-pane [data-composer-card] [class*="_select"] {height:24px;font-size:12px;max-width:170px;padding:0 18px 0 6px}
.hapi-pane [data-composer-card] [class*="_notice"] {font-size:11px;line-height:16px;padding:3px 8px;margin-bottom:3px}
.hapi-pane [data-composer-card]:has([data-slot="conversation.input.attachments"] > *) {padding-top:4px}
.hapi-pane [data-composer-dock] {padding-top:2px;gap:8px;font-size:11px;line-height:16px}

/* R8b: no routine metadata row above the composer. Only actionable or
   exceptional states (approvals, deliveries, errors, resume/read-only) render. */
.hapi-pane .hapi-native {max-height:min(45dvh,360px);overflow:auto;padding:2px 2px 3px;border-top:0;background:transparent;display:flex;flex-direction:column;gap:3px}
.hapi-pane .hapi-native:empty {display:none}
.hapi-pane .hapi-composer-admission {margin:2px 2px 0;color:var(--dsw-alias-label-secondary,#65717b);font:var(--hapi-font-small);overflow-wrap:anywhere}
.hapi-pane .hapi-composer-resume {align-self:flex-start;margin:2px 2px 0}

/* Narrow pane: keep attach / editor / Stop+Send; secondary official controls are
   revealed in place by the overflow entry (no reparenting, no reimplementation). */
@container hapi-pane (max-width:560px) {
  [data-composer-card] [class*="_row"] {--dsh-composer-model-text-display:block;--dsh-composer-model-icon-display:none}
  [data-composer-card] [class*="_add"] {width:24px;height:24px}
  [data-composer-card] [class*="_primary"] {width:28px;height:28px}
  [data-composer-card] [class*="_select"] {max-width:120px}
  /* Blocked/read-only keeps model reachable: selecting a model is the official way out. */
  [data-composer-card]:has([data-composer-input][aria-disabled="true"]) :where([class*="_modes"],[class*="_standardControls"]) {display:flex}
}
@container hapi-pane (max-width:420px) {
  [data-composer-card] {border-radius:16px;padding:4px 6px 2px}
  [data-composer-card] [class*="_row"] {overflow-x:auto;scrollbar-width:none;flex-wrap:nowrap;gap:3px}
  /* Horizontal scrolling also clips vertically. Let the open menu escape its
     row; the closed row keeps its compact horizontal scroll behavior. */
  [data-composer-card] [class*="_row"]::-webkit-scrollbar {display:none}
  [data-composer-card] [class*="_select"] {max-width:96px}
}
@media (pointer:coarse) {
  .hapi-pane [data-composer-card] [class*="_add"],
  .hapi-pane [data-composer-card] [class*="_primary"] {width:44px;height:44px}
}


/* Compact the official sidebar shell without replacing its plugin slots. */
[data-slot="sidebar"]:has(.hapi-session-sidebar) [data-window-drag] {min-height:36px;height:36px;padding-top:0;padding-bottom:0;margin-bottom:0}
[data-slot="sidebar"]:has(.hapi-directory-create) div:has(>[data-slot="sidebar.session.action"]),
[data-slot="sidebar"]:has(.hapi-sidebar) .dshRemoteSidebarEntry {display:none}
/* RC2 gives navigation its own scrolling grid. Bound the workspace to the
   available height so only the session list scrolls. Keep the native panels
   and their pin/menu controls directly above Settings in expanded mode. */
[data-sidebar-scrollport]:has(.hapi-session-sidebar) {
  grid-template-rows:0 minmax(0,1fr) 0 auto;
  overflow:hidden;
  & > :has(>[data-slot="sidebar.workspaces"]) {grid-row:2}
  & > nav {
    grid-row:4;flex-flow:row wrap;align-items:center;justify-content:space-around;
    gap:0;margin:0;border-top:1px solid var(--dsw-alias-border-l2,#d8dedf);
    max-height:max(34px,30cqh);overflow-y:auto;
  }
  & > nav button[aria-label]:is([aria-describedby],[aria-haspopup]) {
    min-height:32px;gap:4px;padding:4px;font-size:12px;line-height:18px;
  }
  & > nav > div:has(button:not([aria-describedby])) button[aria-describedby] {padding-right:24px}
  & > nav [class*="_panelTrailing"] {min-width:0}
  & > nav button[aria-haspopup="menu"] {min-width:32px;justify-content:center}
  & > nav button[aria-haspopup="menu"] > span:not([aria-hidden]) {display:none}
  & + [aria-hidden="true"] {display:none}
}
.hapi-session-sidebar>header {padding-bottom:2px;min-height:28px}
.hapi-session-sidebar>header>button:last-child {margin-left:0}
.hapi-session-meta {gap:5px;white-space:nowrap;overflow:hidden}
.hapi-session-meta>.hapi-session-source-state {display:inline-flex;flex:none;padding:0;margin-left:auto;gap:4px;flex-wrap:nowrap}
.hapi-session-meta>.hapi-session-source-state:empty {display:none}
.hapi-session-date {padding-top:4px;padding-bottom:2px}
.hapi-session-tier{background:none;padding:0;font-size:14px;line-height:1;color:var(--hapi-secondary)}
.hapi-session-row{border-radius:6px}
.hapi-pane-header{min-height:32px;font-size:12px}
.hapi-window-bar{min-height:30px}
@media(pointer:coarse) {
 .hapi-session-sidebar>header>.hapi-icon-button {min-height:44px}
}
/* Mobile shell is one full-width conversation with one navigation strip. */
@media ${COMPACT_WORKSPACE_QUERY} {
 [data-sidebar-collapsed]:has(.hapi-workspace-mobile):not([data-rightbar-fullscreen]) {grid-template-columns:0 minmax(0,1fr) 0!important}
 [data-sidebar-collapsed]:has(.hapi-workspace-mobile)>div:has(>[data-slot="sidebar"]) {visibility:hidden;overflow:hidden}
 .hapi-workspace-mobile .hapi-pane-header {display:flex;background:var(--hapi-bg);min-height:48px;padding:0 8px}
 .hapi-workspace-mobile .hapi-statusbar {height:auto;min-height:44px;gap:0;flex-wrap:nowrap;overflow:visible;padding:0 2px env(safe-area-inset-bottom,0px)}
 .hapi-workspace-mobile .hapi-mobile-pane-bar {border:0;padding:0;gap:0;min-width:0;max-width:44%;min-height:44px;background:transparent}
 .hapi-workspace-mobile .hapi-mobile-pane-bar>.hapi-pane-add,.hapi-workspace-mobile .hapi-mobile-pane-bar>.hapi-menu {display:none}
 .hapi-workspace-mobile .hapi-pane-tabs>button {min-width:44px;height:44px;padding:4px 8px}
 .hapi-workspace-mobile .hapi-window-tabs-shell {flex:1 1 0;min-width:0;height:44px}
 .hapi-workspace-mobile .hapi-window-tabs {flex:1 1 0;min-width:0;scrollbar-width:none}
 .hapi-workspace-mobile .hapi-window-tab {max-width:160px;height:44px}
 .hapi-workspace-mobile .hapi-window-tab>button[role=tab] {height:44px;padding:4px 8px}
 .hapi-workspace-mobile .hapi-statusbar-actions>.hapi-icon-button,.hapi-workspace-mobile .hapi-statusbar>.hapi-icon-button {width:44px;height:44px;flex:none}
 .hapi-workspace-mobile .hapi-pane-actions {display:block;flex:none}
 .hapi-workspace-mobile .hapi-pane-actions>summary {width:44px;height:44px}
 .hapi-workspace-mobile .hapi-pane-source-status>summary,.hapi-workspace-mobile .hapi-pane-source-details button {min-height:44px;box-sizing:border-box}
 .hapi-session-picker>header>.hapi-picker-back {display:grid;place-items:center;flex:none;margin-left:0;width:44px;height:44px;padding:0}
 .hapi-workspace-mobile .hapi-pane [data-composer-card] {border-radius:14px;gap:2px;padding:4px 6px}
 .hapi-workspace-mobile [data-composer-card] [class*="_row"] {flex-wrap:nowrap!important;align-items:center!important;gap:2px;overflow:visible!important}
 .hapi-workspace-mobile [data-composer-card] [class*="_trailing"]:not([class*="_trailingActive"]) {flex:1 1 0!important;min-width:0;align-items:center!important;gap:2px}
 .hapi-workspace-mobile [data-composer-card] [class*="_tools"] {gap:0!important}
 .hapi-workspace-mobile .hapi-source-controls {flex-wrap:nowrap;gap:0}
 .hapi-workspace-mobile .hapi-picker-capsule {padding:4px;min-width:40px}
 .hapi-workspace-mobile .hapi-picker-capsule [data-picker-label],.hapi-workspace-mobile .hapi-picker-capsule [data-picker-effort] {display:block}

 .hapi-workspace-mobile .hapi-source-collaboration[data-hapi-source-collaboration="default"] {display:none}
 .hapi-workspace-mobile .hapi-goal-trigger {padding:4px;min-height:44px}
}

/* Mobile task journey. The official Conversation, editor, process groups and
   source controls remain mounted; only their supported layout surfaces change. */
.hapi-pane-back {display:none}
.hapi-session-sidebar>header>.hapi-directory-create {display:flex;align-items:center;gap:4px;margin-left:auto;width:auto;height:36px;padding:4px 8px;border:0;border-radius:6px;background:transparent;color:var(--hapi-fg);font:inherit;cursor:pointer}
.hapi-directory-create:hover {background:var(--hapi-hover)}
.hapi-sidebar-scope {display:flex;flex-wrap:wrap;align-items:center;gap:4px;flex:none;min-width:0;padding:2px 0 8px}
.hapi-sidebar-scope>select,.hapi-sidebar-scope>button {min-height:32px;border:0;border-radius:6px;padding:4px 6px;font:var(--hapi-font-small);color:var(--hapi-secondary);background:transparent;cursor:pointer}
.hapi-sidebar-scope>select {flex:1;max-width:70%;color:var(--hapi-fg);min-width:6em}
.hapi-sidebar-scope>select option {background:var(--hapi-bg);color:var(--hapi-fg)}
.hapi-sidebar-scope>button {display:flex;flex:none;align-items:center;gap:6px;white-space:nowrap}
.hapi-sidebar-scope>select:hover,.hapi-sidebar-scope>button:hover {background:var(--hapi-hover)}
.hapi-sidebar-scope>button[aria-pressed=true] {color:var(--hapi-accent);background:var(--hapi-hover)}
.hapi-sidebar-scope>.hapi-mark-all-read {font-size:11px;padding-inline:3px}
[data-sidebar-scrollport] .hapi-sidebar-scope {column-gap:2px}
[data-sidebar-scrollport] .hapi-sidebar-scope>button {gap:3px;padding-inline:3px}
[data-sidebar-scrollport] .hapi-sidebar-mode-switch>button {padding-inline:4px}
[data-sidebar-scrollport] .hapi-sidebar-scope>select {padding-inline:2px}
.hapi-sidebar-mode-switch {display:inline-flex;flex:none;align-items:center;background:var(--hapi-muted);padding:2px;border-radius:6px}
.hapi-sidebar-mode-switch>button {border:0;border-radius:4px;padding:3px 7px;min-height:24px;color:var(--hapi-secondary);background:transparent;font:var(--hapi-font-small);cursor:pointer}
.hapi-sidebar-mode-switch>button[aria-pressed=true] {background:var(--hapi-bg);color:var(--hapi-fg);box-shadow:0 0 0 1px var(--hapi-border)}
.hapi-sidebar-mode-switch>button:focus-visible {outline:2px solid var(--hapi-accent);outline-offset:-2px}
.hapi-engine-pills {display:flex;flex:0 0 100%;flex-wrap:nowrap;gap:3px;min-width:0;max-width:100%;padding:2px 0;overflow-x:auto;scrollbar-width:none}
.hapi-engine-pills::-webkit-scrollbar {display:none}
.hapi-engine-pills>button {flex:1 1 auto;min-width:0;min-height:24px;border:1px solid var(--hapi-border);border-radius:999px;padding:2px 6px;background:transparent;color:var(--hapi-secondary);font:var(--hapi-font-small);font-size:11.5px;white-space:nowrap;text-align:center;cursor:pointer}
.hapi-engine-pills>button:hover {background:var(--hapi-hover);color:var(--hapi-fg)}
.hapi-engine-pills>button[aria-pressed=true] {border-color:var(--hapi-accent);background:var(--hapi-hover);color:var(--hapi-accent)}
.hapi-sidebar-scope>select:focus-visible,.hapi-sidebar-scope>button:focus-visible,.hapi-engine-pills>button:focus-visible {outline:2px solid var(--hapi-accent);outline-offset:-2px}
.hapi-session-meta .hapi-session-directory {margin-left:0;flex:0 1 auto;text-align:left}
.hapi-session-engine {flex:none}
.hapi-session-picker>header {padding:4px 0 12px;font-size:18px}
.hapi-session-picker>header>.hapi-sidebar-count {display:none}
.hapi-session-picker .hapi-sidebar-search-controls {min-height:44px;margin-bottom:6px}
.hapi-session-picker .hapi-search {background:var(--hapi-muted);border:1px solid var(--hapi-border);border-radius:9px;padding:0 10px;min-height:44px}
.hapi-session-picker .hapi-search input {min-width:0;min-height:42px;background:transparent}
.hapi-session-picker .hapi-sidebar-scope {border-bottom:1px solid var(--hapi-border)}
.hapi-session-picker .hapi-sidebar-scope>select,.hapi-session-picker .hapi-sidebar-scope>button,.hapi-session-picker .hapi-sidebar-mode-switch>button {min-height:44px;font-size:13px}
.hapi-session-picker .hapi-session-row {border-radius:0;border-bottom:1px solid var(--hapi-border)}
.hapi-session-picker .hapi-session-open {padding:14px 4px 14px 6px}
.hapi-session-picker .hapi-session-meta {font-size:12px;padding-top:5px}
.hapi-session-picker .hapi-session-title {font-size:15px}
.hapi-session-picker .hapi-session-date {font-size:12px;padding:14px 4px 6px}
.hapi-session-picker .hapi-tree-toggle {min-width:28px;min-height:44px}
.hapi-session-picker .hapi-session-branch {border-inline-start:1px solid transparent}
@container hapi-pane (max-width:600px) {
 /* Override the embedded Shell width axis at the actual Pane. Its percentage
    cap otherwise removes another 32px after Chat's own 16px side padding. */
 .hapi-pane [data-conversation-content] {--dsh-chat-content-width:100%;--dsh-composer-card-max-width:100%;--dsh-composer-side-clearance:8px}
 .hapi-pane [data-conversation-scroll] div:has(>[data-chat-flow]) {padding-inline:16px}
 [data-chat-flow] {max-width:100%}
 [data-composer-card] {border-radius:12px!important;box-shadow:none;border:1px solid var(--dsw-alias-border-l2,#d8dedf);padding:6px 8px!important}
 [data-composer-card] [class*="_row"] {--dsh-composer-model-text-display:block;--dsh-composer-model-icon-display:none;min-height:44px;overflow:visible;flex-wrap:wrap}
 [data-composer-card] [data-slot="conversation.input.model"] {min-width:0;max-width:180px}
 [data-composer-card] [class*="_primary"] {background:var(--hapi-accent);color:white}
 [data-composer-card] [class*="_primary"]:disabled {opacity:.4}
 .hapi-source-controls {justify-content:flex-start;margin-left:0;gap:3px}
 .hapi-picker-anchor[data-hapi-composer-picker="model"] {max-width:150px}
 .hapi-model-trigger {padding-inline:6px}
 .hapi-permission-trigger [data-picker-label] {max-width:92px}
}
@media ${COMPACT_WORKSPACE_QUERY} {
 .hapi-workspace-mobile .hapi-pane-back {display:grid;place-items:center;flex:none;width:40px;height:44px;border:0;background:transparent;color:var(--hapi-secondary);cursor:pointer}
 .hapi-workspace-mobile .hapi-pane-heading {cursor:default;font-size:14px}
 .hapi-workspace-mobile .hapi-pane-toolbar>.hapi-icon-button {display:none}
 .hapi-workspace-mobile .hapi-pane-toolbar>.hapi-menu>summary {width:40px;height:44px}
 .hapi-workspace-mobile .hapi-pane-focused>.hapi-pane-header {box-shadow:none}
 .hapi-workspace-mobile .hapi-window-position,.hapi-workspace-mobile .hapi-prefix {display:none}
 .hapi-workspace-mobile .hapi-window-tab {border:0;background:transparent;border-radius:0;max-width:170px;font-size:13px}
 .hapi-workspace-mobile .hapi-window-tab.hapi-window-tab-active {background:transparent;box-shadow:inset 0 -2px var(--hapi-accent);font-weight:600}
 .hapi-workspace-mobile .hapi-mobile-pane-bar {max-width:30%}
 .hapi-workspace-mobile .hapi-statusbar {border-top:1px solid var(--hapi-border);background:var(--hapi-bg)}
 .hapi-workspace-mobile [data-composer-card] [class*="_row"] {flex-wrap:wrap!important;gap:4px}
 .hapi-workspace-mobile .hapi-source-controls {flex-wrap:wrap;gap:3px}
}

:not([data-sidebar-collapsed]):has(.hapi-session-sidebar)>[data-shell-leading] [data-sidebar-opener] {visibility:hidden;pointer-events:none}
.hapi-workspace:not(.hapi-workspace-mobile) .hapi-pane-header {box-sizing:border-box;height:34px;min-height:34px}
@container hapi-pane (max-width: 220px) {
 .hapi-pane-toolbar>.hapi-icon-button {display:none}
}
.hapi-session-sidebar>header {min-width:0;justify-content:flex-start}
.hapi-session-sidebar>header>strong,.hapi-directory-create span {min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hapi-session-sidebar>header>.hapi-directory-create {min-width:0;padding-inline:4px;white-space:nowrap}
body:has(.hapi-session-rail, [data-sidebar-collapsed]>.hapi-workspace, [data-sidebar-collapsed] .hapi-workspace) [data-hapi-diagnostics-chip][data-floating=true] {left:max(6px,env(safe-area-inset-left))!important;bottom:6px!important;padding:1px 6px!important;font-size:11px!important}
.hapi-session-rail {padding-bottom:34px!important}
@media ${COMPACT_WORKSPACE_QUERY} {
 [data-hapi-diagnostics-chip][data-floating=true] {display:none!important}
 .hapi-workspace-mobile .hapi-persistence {display:none}
 .hapi-workspace-mobile [data-chat-flow] {padding-top:38px}
 [data-sidebar-collapsed] .hapi-workspace-mobile .hapi-pane-header {padding-inline-start:max(40px,var(--dsh-frame-leading-clearance,40px))}
 .hapi-workspace-mobile .hapi-statusbar {max-width:100vw;min-width:0;box-sizing:border-box}
 .hapi-window-tabs,.hapi-pane-tabs,[class*="_stripTabs_"]:has([class*="tabClose"]) {min-width:0;max-width:100vw;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}
 [class*="_tabClose_"] {min-width:26px;min-height:26px;top:1px;right:1px}
 .hapi-workspace-mobile .hapi-statusbar>button,.hapi-workspace-mobile .hapi-statusbar-actions {flex-shrink:0}
 .hapi-workspace-mobile .hapi-statusbar-actions {padding:0;gap:0}
 .hapi-workspace-mobile .hapi-statusbar>.hapi-icon-button,.hapi-workspace-mobile .hapi-statusbar-actions>.hapi-icon-button {display:inline-flex}
}
`

export function installWorkspaceStyles(document: Document): () => void {
    const style = document.createElement('style')
    style.dataset.hapiWorkspaceStyles = ''
    style.textContent = workspaceStyles
    document.head.append(style)
    return () => { style.remove() }
}
