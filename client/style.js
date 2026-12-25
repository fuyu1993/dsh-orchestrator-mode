    const css = `
      .dsh-orch-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-overlay,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;max-width:290px;transition:background-color .12s,border-color .12s}
      .dsh-orch-pill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
      .dsh-orch-pill:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2ea8fb);outline-offset:2px}
      .dsh-orch-pill[data-empty=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 45%,var(--dsw-alias-border-l2,rgba(127,127,127,.28)));color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-pill[data-running=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent)}
      .dsh-orch-pill-name{overflow:hidden;text-overflow:ellipsis}
      .dsh-orch-pill-tag{font-size:10px;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 13%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb);flex:none}
      .dsh-orch-dot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-business-primary,#2ea8fb);flex:none;animation:dsh-orch-pulse 1.2s ease-in-out infinite}
      @keyframes dsh-orch-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.82)}}

      .dsh-orch-menu-cell{box-sizing:border-box;border-radius:var(--dsw-radius-md,8px);width:auto;min-width:100%;height:34px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;text-align:left;background:0 0;border:none;outline:none;align-items:center;gap:6px;padding:0 8px;font:inherit;font-size:13px;line-height:20px;display:flex}
      .dsh-orch-menu-cell:hover,.dsh-orch-menu-cell:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
      .dsh-orch-menu-cell:disabled{opacity:.5;cursor:default}
      .dsh-orch-menu-label{white-space:nowrap;flex:none}
      .dsh-orch-menu-val{text-overflow:ellipsis;white-space:nowrap;text-align:right;min-width:0;color:var(--dsw-alias-label-tertiary,#888);flex:auto;overflow:hidden;font-size:12px}
      .dsh-orch-menu-chev{width:12px;height:12px;color:var(--dsw-alias-menu-icon,var(--dsw-alias-label-tertiary,#888));flex:none}

      .dsh-orch-dock{display:flex;align-items:center;gap:8px;padding:6px 12px;margin-bottom:6px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.06));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-dock[data-state=fail]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d33) 45%,transparent);color:var(--dsw-alias-state-error-primary,#d33)}
      .dsh-orch-dock[data-state=pass]{border-color:color-mix(in srgb,#16a34a 45%,transparent);color:#15803d}
      .dsh-orch-dock-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-dock-close{border:0;background:transparent;color:inherit;cursor:pointer;font-size:14px;padding:0 4px;border-radius:6px;opacity:.75}
      .dsh-orch-dock-close:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}

      .dsh-orch-overlay{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(0,0,0,.38);padding:16px}
      .dsh-orch-dialog{width:min(560px,calc(100vw - 32px));max-height:min(84vh,720px);display:flex;flex-direction:column;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-module-platform,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 24px 64px rgba(0,0,0,.32);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22))}
      .dsh-orch-head{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-head h2{margin:0;font-size:16px;font-weight:600;line-height:22px}
      .dsh-orch-head p{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-close{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#666);font-size:18px;line-height:24px;cursor:pointer;border-radius:8px;padding:0 6px}
      .dsh-orch-close:hover,.dsh-orch-close:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));outline:none}

      .dsh-orch-tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px 20px 0}
      .dsh-orch-tab{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:transparent;color:inherit;border-radius:10px;padding:8px 10px;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:2px;transition:border-color .12s,background-color .12s}
      .dsh-orch-tab[aria-selected=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 8%,transparent)}
      .dsh-orch-tab-title{font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:6px}
      .dsh-orch-tab-val{font-size:11px;font-weight:500;color:var(--dsw-alias-state-business-primary,#2ea8fb);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px}
      .dsh-orch-tab-sub{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:15px}

      .dsh-orch-controls{padding:10px 20px;display:flex;flex-direction:column;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12));background:var(--dsw-alias-bg-base,transparent)}
      .dsh-orch-scope{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-checklabel{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);user-select:none;font-size:12px}
      .dsh-orch-toggles{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
      .dsh-orch-roles{display:flex;flex-direction:column;gap:6px;margin-top:8px}
      .dsh-orch-roles-toggle{align-self:flex-start;background:none;border:none;padding:0;cursor:pointer;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-roles-toggle:hover{color:var(--dsw-alias-label-primary,#222)}
      .dsh-orch-roles-body{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.04))}
      .dsh-orch-role-row{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px}
      .dsh-orch-role-select{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:var(--dsw-alias-bg-module-platform,#fff);color:inherit}
      .dsh-orch-sec-actions{display:flex;align-items:center;gap:6px;margin-left:auto}
      .dsh-orch-mini{font:inherit;font-size:11px;padding:2px 7px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));background:transparent;color:var(--dsw-alias-label-secondary,#555)}
      .dsh-orch-mini:hover{color:var(--dsw-alias-label-primary,#222);border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.4))}
      .dsh-orch-profiles{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14))}
      .dsh-orch-copy{font:inherit;font-size:11px;padding:2px 7px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));background:transparent;color:var(--dsw-alias-label-secondary,#555)}
      .dsh-orch-copy:hover{color:var(--dsw-alias-label-primary,#222)}
      .dsh-orch-profile-select{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:var(--dsw-alias-bg-module-platform,#fff);color:inherit;max-width:180px}
      .dsh-orch-profile-name{font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.2));background:transparent;color:inherit;width:130px}
      .dsh-orch-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:16px}
      .dsh-orch-warn{font-size:11px;line-height:16px;color:var(--dsw-alias-state-warning-primary,#b45309)}
      .dsh-orch-spend{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);line-height:16px}

      .dsh-orch-search-wrap{padding:10px 20px 6px}
      .dsh-orch-search{width:100%;box-sizing:border-box;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:var(--dsw-alias-bg-base,transparent);color:inherit;padding:7px 10px;font:inherit;font-size:13px;outline:none}
      .dsh-orch-search:focus{border-color:var(--dsw-alias-state-business-primary,#2ea8fb)}

      .dsh-orch-list{flex:1;overflow:auto;padding:4px 0 8px}
      .dsh-orch-status{padding:10px 20px;font-size:12px;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-error{padding:6px 20px;font-size:12px;color:var(--dsw-alias-state-error-primary,#d33)}
      .dsh-orch-group{padding:4px 0 6px}
      .dsh-orch-group h3{margin:0;padding:6px 20px 4px;font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-row{display:flex;align-items:center;gap:10px;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:8px 20px;font:inherit;font-size:13px;line-height:18px;cursor:pointer}
      .dsh-orch-row:hover,.dsh-orch-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));outline:none}
      .dsh-orch-row[aria-current=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 7%,transparent)}
      .dsh-orch-row-main{display:flex;flex-direction:column;min-width:0;flex:1}
      .dsh-orch-row-top{display:flex;align-items:center;gap:6px;min-width:0}
      .dsh-orch-row-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-row[aria-current=true] .dsh-orch-row-name{font-weight:600}
      .dsh-orch-badge{font-size:10px;padding:1px 5px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));color:var(--dsw-alias-label-secondary,#666);flex:none}
      .dsh-orch-badge[data-warn=true]{border-color:color-mix(in srgb,#d97706 45%,transparent);color:#b45309}
      .dsh-orch-badge[data-verdict=pass]{border-color:color-mix(in srgb,#16a34a 50%,transparent);color:#15803d;font-weight:600}
      .dsh-orch-badge[data-verdict=fail]{border-color:color-mix(in srgb,#dc2626 50%,transparent);color:#dc2626;font-weight:600}
      .dsh-orch-id{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-orch-check{margin-left:auto;color:var(--dsw-alias-state-business-primary,#2ea8fb);font-size:13px;font-weight:700;flex:none}
      .dsh-orch-efforts{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:4px 20px 8px 20px}
      .dsh-orch-efforts-lbl{font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-effort-btn{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:transparent;color:inherit;border-radius:999px;padding:2px 9px;font:inherit;font-size:11px;cursor:pointer}
      .dsh-orch-effort-btn[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);color:var(--dsw-alias-state-business-primary,#2ea8fb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 12%,transparent);font-weight:600}

      .dsh-orch-tool{margin:2px 0;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));background:var(--dsw-alias-bg-module-platform,transparent);font-size:12px;line-height:18px}
      .dsh-orch-tool-head{display:flex;align-items:center;gap:8px;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:7px 11px;font:inherit;cursor:pointer;border-radius:10px}
      .dsh-orch-tool-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .dsh-orch-tool-title{font-weight:600;color:var(--dsw-alias-label-primary,inherit);flex:none}
      .dsh-orch-tool-meta{color:var(--dsw-alias-label-secondary,#666);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
      .dsh-orch-tool-body{padding:8px 12px 10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12));display:flex;flex-direction:column;gap:8px}
      .dsh-orch-tool-sec{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary,#888);margin-bottom:2px}
      .dsh-orch-tool-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:19px;color:var(--dsw-alias-label-primary,inherit)}

      .dsh-orch-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:10px 20px 14px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-btn{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:transparent;color:inherit;border-radius:9px;padding:6px 12px;font:inherit;font-size:12px;cursor:pointer}
      .dsh-orch-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}

      .dsh-orch-pill-compact{height:24px;padding:0 8px;font-size:11px;gap:5px}
      .dsh-orch-open-glyph{color:var(--dsw-alias-state-business-primary,#2ea8fb);font-size:11px;line-height:1;flex:none}
.dsh-orch-tab-chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:1;white-space:nowrap}

      .dsh-orch-panel{display:flex;flex-direction:column;height:100%;overflow-y:auto;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.5}
      .dsh-orch-panel-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-module-platform,transparent));position:sticky;top:0;z-index:2}
      .dsh-orch-panel-title{font-weight:600;font-size:13px}
      .dsh-orch-panel-meta{margin-left:auto;display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;white-space:nowrap}
      .dsh-orch-live-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#888);flex:none}
      .dsh-orch-live-dot[data-live=true]{background:#10b981;box-shadow:0 0 0 3px color-mix(in srgb,#10b981 18%,transparent)}
      .dsh-orch-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));color:var(--dsw-alias-label-secondary,#666);font-size:10px;font-weight:600;line-height:16px;white-space:nowrap}
      .dsh-orch-chip[data-tone=planner]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-chip[data-tone=pass]{border-color:color-mix(in srgb,#16a34a 55%,transparent);color:#15803d}
      .dsh-orch-chip[data-tone=fail]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-chip[data-tone=muted]{opacity:.8}

      .dsh-orch-sec{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.12))}
      .dsh-orch-sec-head{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;letter-spacing:.06em;text-transform:uppercase}
      .dsh-orch-sec-head b{font-weight:600}
      .dsh-orch-sec-count{margin-left:auto;color:var(--dsw-alias-label-tertiary,#888);font-size:10px;letter-spacing:0;text-transform:none}

      .dsh-orch-seat{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.05));border-left:3px solid var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-seat[data-role=planner]{border-left-color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-seat[data-role=executor]{border-left-color:#10b981}
      .dsh-orch-seat[data-active=true]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 35%,transparent)}
      .dsh-orch-seat[data-clickable=true]{cursor:pointer}
      .dsh-orch-seat[data-clickable=true]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
      .dsh-orch-seat[data-clickable=true]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2ea8fb);outline-offset:2px}
      .dsh-orch-seat-chip{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:8px;color:#fff;font-size:10px;font-weight:700;line-height:16px;white-space:nowrap;flex:none}
      .dsh-orch-seat-chip[data-role=planner]{background:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-seat-chip[data-role=executor]{background:#10b981}
      .dsh-orch-seat-model{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;font-size:12px;color:var(--dsw-alias-label-primary,inherit)}
      .dsh-orch-seat-effort{display:inline-flex;align-items:center;height:15px;padding:0 5px;border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);color:var(--dsw-alias-label-secondary,#666);font-size:10px;line-height:15px;flex:none}
      .dsh-orch-seat-meta{margin-left:auto;display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;white-space:nowrap}
      .dsh-orch-seat-live{color:#10b981;font-size:10px;font-weight:700;white-space:nowrap}

      .dsh-orch-plan{margin:0;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.05));word-break:break-word;font-size:12px;line-height:1.55;max-height:92px;overflow:hidden}
      .dsh-orch-plan[data-open=true]{max-height:440px;overflow:auto}
      .dsh-orch-md-h{font-weight:600;font-size:12px;margin:4px 0 1px}
      .dsh-orch-md-h[data-level="1"]{font-size:13px}
      .dsh-orch-md-p{margin:1px 0}
      .dsh-orch-md-li{display:flex;gap:5px;align-items:baseline;margin:1px 0}
      .dsh-orch-md-marker{flex:none;min-width:12px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;text-align:right}
      .dsh-orch-md-li-text{min-width:0}
      .dsh-orch-md-code{padding:0 3px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 14%,transparent);font-family:ui-monospace,monospace;font-size:11px}
      .dsh-orch-md-pre{margin:3px 0;padding:4px 6px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 9%,transparent);font-family:ui-monospace,monospace;font-size:11px;line-height:1.45;white-space:pre-wrap;overflow:auto;max-height:160px}
      .dsh-orch-plan-link{align-self:flex-start;border:0;background:transparent;color:var(--dsw-alias-state-business-primary,#2ea8fb);font:inherit;font-size:11px;cursor:pointer;padding:0}
      .dsh-orch-plan-link:hover{text-decoration:underline}

      .dsh-orch-review-summary{margin:0;color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:1.55;word-break:break-word}
      .dsh-orch-review-trail{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin:2px 0 4px}
      .dsh-orch-review-round{display:inline-flex;align-items:center;gap:4px;height:18px;padding:0 6px;border-radius:9px;font-size:10px;line-height:18px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666);background:transparent;cursor:pointer;font-family:inherit}
      .dsh-orch-review-round[data-selected=true]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2ea8fb) 55%,transparent);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-review-round[data-tone=fail]{border-color:color-mix(in srgb,#dc2626 45%,transparent);color:#dc2626}
      .dsh-orch-review-round[data-tone=pass]{border-color:color-mix(in srgb,#16a34a 45%,transparent);color:#15803d}
      .dsh-orch-req-head{font-size:11px;color:var(--dsw-alias-label-secondary,#666);margin:2px 0 3px}
      .dsh-orch-req{display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.5}
      .dsh-orch-req-sev{flex:none;display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:7px;font-size:10px;font-weight:700;line-height:16px;text-transform:uppercase;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-req-sev[data-sev=missing]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-req-sev[data-sev=partial]{border-color:color-mix(in srgb,#d97706 55%,transparent);color:#b45309}
      .dsh-orch-req-text{min-width:0;word-break:break-word}
      .dsh-orch-req-evidence{color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-finding{display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.5}
      .dsh-orch-finding-sev{flex:none;display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:7px;font-size:10px;font-weight:700;line-height:16px;text-transform:uppercase;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-finding-sev[data-sev=blocker],.dsh-orch-finding-sev[data-sev=major]{border-color:color-mix(in srgb,#dc2626 55%,transparent);color:#dc2626}
      .dsh-orch-finding-sev[data-sev=minor]{border-color:color-mix(in srgb,#d97706 55%,transparent);color:#b45309}
      .dsh-orch-finding-text{min-width:0;word-break:break-word}
      .dsh-orch-finding-loc{color:var(--dsw-alias-label-tertiary,#888);font-family:ui-monospace,monospace;font-size:11px}
      .dsh-orch-decision{display:flex;flex-direction:column;gap:1px;padding:5px 7px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.04))}
      .dsh-orch-decision-q{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#666);word-break:break-word}
      .dsh-orch-decision-text{font-size:12px;line-height:1.5;word-break:break-word}

      .dsh-orch-todo{display:flex;gap:6px;align-items:baseline;font-size:12px}
      .dsh-orch-todo-glyph{width:12px;flex:0 0 12px;font-weight:700;text-align:center}
      .dsh-orch-todo[data-state=completed]{color:var(--dsw-alias-label-tertiary,#888)}
      .dsh-orch-todo[data-state=completed] .dsh-orch-todo-text{text-decoration:line-through}
      .dsh-orch-todo[data-state=in_progress] .dsh-orch-todo-glyph{color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-todo[data-state=completed] .dsh-orch-todo-glyph{color:#10b981}
      .dsh-orch-todo-text{min-width:0;word-break:break-word}

      .dsh-orch-step{display:flex;flex-wrap:wrap;gap:6px;align-items:baseline;padding:3px 0;border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.12));min-width:0}
      .dsh-orch-step:last-child{border-bottom:0}
      .dsh-orch-step[data-state=CANCELED]{opacity:.55}
      .dsh-orch-step-dot{width:8px;flex:0 0 8px;text-align:center;font-weight:700}
      .dsh-orch-step[data-seat=planner] .dsh-orch-step-dot{color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-step[data-seat=executor] .dsh-orch-step-dot{color:#10b981}
      .dsh-orch-step-tool{font-family:ui-monospace,monospace;font-size:11px;white-space:nowrap;color:var(--dsw-alias-label-primary,inherit);flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis}
      .dsh-orch-step[data-state=ERROR] .dsh-orch-step-tool{color:#dc2626}
      .dsh-orch-step[data-clickable=true]{cursor:pointer}
      .dsh-orch-step[data-clickable=true]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .dsh-orch-step-detail{flex-basis:100%;margin:2px 0 2px 14px;color:var(--dsw-alias-label-secondary,#666);font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
      .dsh-orch-filters{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .dsh-orch-filter{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:transparent;color:inherit;border-radius:999px;padding:1px 8px;font:inherit;font-size:11px;cursor:pointer}
      .dsh-orch-filter[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary,#2ea8fb);color:var(--dsw-alias-state-business-primary,#2ea8fb)}
      .dsh-orch-step-brief{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#666);font-size:11px}
      .dsh-orch-step-dur{flex:none;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#888);font-size:11px}
      .dsh-orch-step-dur[data-live=true]{color:var(--dsw-alias-state-business-primary,#2ea8fb)}

      .dsh-orch-panel-status{padding:16px 12px;color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:1.65}
      .dsh-orch-panel-foot{display:flex;flex-direction:column;gap:2px;padding:10px 12px 14px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;line-height:1.6}
      .dsh-orch-panel-foot b{font-weight:600;color:var(--dsw-alias-label-secondary,#666)}
      .dsh-orch-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
      .dsh-orch-review-round:focus-visible,.dsh-orch-copy:focus-visible,.dsh-orch-mini:focus-visible,.dsh-orch-btn:focus-visible,.dsh-orch-filter:focus-visible,.dsh-orch-plan-link:focus-visible,.dsh-orch-roles-toggle:focus-visible,.dsh-orch-step[data-clickable=true]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2ea8fb);outline-offset:2px}
    `
