export const material = `
.campus-workbench{height:100%;overflow:auto;color-scheme:light dark;--md-bg:light-dark(#f8f9fd,#111318);--md-surface:light-dark(#fff,#1b1f29);--md-high:light-dark(#e9eef9,#293247);--md-text:light-dark(#191e2b,#e3e8f6);--md-muted:light-dark(#495467,#b8c4d9);--md-primary:light-dark(#2455a5,#aac7ff);--md-on-primary:light-dark(#fff,#062f64);--md-outline:light-dark(#c8d1e0,#495467);background:var(--md-bg);color:var(--md-text);font:inherit}
.campus-shell{max-width:1340px;margin:auto;padding:0 clamp(12px,2.6vw,36px) 32px;line-height:1.5}
.campus-shell [hidden]{display:none!important}
.campus-bar{position:sticky;top:0;z-index:2;display:flex;justify-content:space-between;align-items:center;gap:12px;background:var(--md-bg);border-bottom:1px solid var(--md-outline);padding:8px 0}
.campus-bar nav{display:flex;align-items:center;gap:8px;overflow:auto;white-space:nowrap}
.campus-bar nav button[aria-current=page]{background:var(--md-high);color:var(--md-primary);box-shadow:inset 0 -3px var(--md-primary)}
.campus-shell button,.campus-shell input,.campus-shell select,.campus-shell textarea{font:inherit;color:inherit;background:var(--md-surface);border:1px solid var(--md-outline);border-radius:12px;padding:.48rem .7rem;max-width:100%;min-width:0}
.campus-shell button{border-radius:999px;cursor:pointer;font-weight:550;background:transparent}
.campus-shell button:hover{background:var(--md-high)}
.campus-shell button:disabled{opacity:.55;cursor:default}
.campus-shell button.campus-primary{background:var(--md-primary);border-color:var(--md-primary);color:var(--md-on-primary)}
.campus-shell .campus-avatar{width:40px;height:40px;padding:0;flex:none;background:var(--md-high);color:var(--md-primary)}
.campus-avatar svg{width:22px;height:22px;vertical-align:middle;fill:currentColor}
.campus-avatar[data-state=connected]{outline:2px solid #288961;outline-offset:2px}
.campus-shell :focus-visible{outline:2px solid var(--md-primary);outline-offset:2px}
.campus-shell a{color:var(--md-primary);text-decoration:underline;text-underline-offset:2px}
.campus-shell h1{font-size:clamp(24px,3vw,38px);font-weight:600;margin:20px 0 4px}
.campus-shell h2{font-size:1.12rem;margin:0 0 .55rem}
.campus-shell h3{font-size:.92rem;margin:0}
.campus-shell p{margin:.45rem 0}
.campus-card{background:var(--md-surface);border:1px solid var(--md-outline);border-radius:24px;padding:clamp(12px,2vw,20px);margin:14px 0}
.campus-controls{display:flex;flex-wrap:wrap;align-items:end;gap:.55rem;margin:.6rem 0}
.campus-controls label,.campus-fields label{display:grid;gap:.25rem;font-size:.9rem;min-width:0}
.campus-controls .campus-inline{display:flex;flex-direction:row-reverse;align-items:center;align-self:center}
.campus-muted{font-size:.88rem;color:var(--md-muted)}
.campus-days{max-height:min(620px,65vh);overflow:auto;border:1px solid var(--md-outline);border-radius:16px;background:var(--md-surface)}
.campus-week-header{position:sticky;top:0;z-index:1;min-width:698px;background:var(--md-surface)}
.campus-all-day .campus-event+.campus-event{margin-top:2px}
.campus-week-row{display:grid;grid-template-columns:54px repeat(7,minmax(92px,1fr));min-width:698px}
.campus-week-label,.campus-week-day{font-size:.75rem;color:var(--md-muted);padding:6px;text-align:center}
.campus-week-day strong{display:block;font-size:1.35rem;color:var(--md-text)}
.campus-week-day[data-today=true] strong{width:2rem;margin:auto;border-radius:50%;background:var(--md-primary);color:var(--md-on-primary)}
.campus-ruler,.campus-track{position:relative;border-top:1px solid var(--md-outline)}
.campus-ruler span{position:absolute;right:6px;font-size:.7rem;color:var(--md-muted)}
.campus-track{border-inline-start:1px solid var(--md-outline);background:repeating-linear-gradient(to bottom,transparent 0 59px,var(--md-outline) 59px 60px);cursor:crosshair}
.campus-all-day{padding:2px;border-inline-start:1px solid var(--md-outline);min-height:24px}
.campus-list{list-style:none;margin:.35rem 0;padding:0}
.campus-list li{padding:.45rem 0;overflow-wrap:anywhere}
.campus-list li+li{border-top:1px solid var(--md-outline)}
.campus-shell button.campus-event{display:block;overflow:hidden;text-align:start;border:0;border-radius:5px;font-size:.75rem;line-height:1.2;padding:3px 5px;background:var(--md-high);width:100%;color:var(--md-text);font-weight:400}
.campus-event strong,.campus-event span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.campus-track .campus-event{position:absolute}
.campus-shell button.campus-event:hover{filter:brightness(.92)}
.campus-shell button.campus-event[data-kind=exam]{border-inline-start:3px solid #bc614b}
.campus-shell button.campus-event[data-kind=task]{border-inline-start:3px solid #368665}
.campus-shell button.campus-event[data-kind=event]{border-inline-start:3px solid #7a63ab}
.campus-event[data-done=true]{text-decoration:line-through}
.campus-task{display:flex;align-items:center;gap:.5rem}
.campus-shell button.campus-item-title{padding:2px 4px;border:0;border-radius:5px;text-align:start}
.campus-notes{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}
.campus-notes li.campus-note{border:1px solid var(--md-outline);border-radius:12px;padding:12px}
.campus-shell details.campus-create{position:relative;margin:0}
.campus-create summary{list-style:none;background:var(--md-primary);color:var(--md-on-primary);border-radius:999px;padding:.5rem 1rem;font-weight:600}
.campus-create > div{position:absolute;z-index:3;min-width:120px;display:grid;background:var(--md-surface);padding:6px;border:1px solid var(--md-outline);border-radius:12px;box-shadow:0 3px 14px #0002}
.campus-create button{border:0;text-align:start}
.campus-shell details{margin:.8rem 0}
.campus-shell summary{cursor:pointer}
.campus-shell dialog{color:var(--md-text);background:var(--md-surface);border:1px solid var(--md-outline);border-radius:28px;padding:24px;width:min(480px,calc(100% - 40px));max-height:85vh;overflow:auto}
.campus-shell dialog:modal{overscroll-behavior:contain}
.campus-shell dialog::backdrop{background:#10172488;overflow:hidden;overscroll-behavior:contain}
.campus-fields{display:grid;gap:.75rem}
.campus-actions{display:flex;justify-content:flex-end;gap:.5rem;flex-wrap:wrap;margin-top:1rem}
.campus-school-status{background:var(--md-high);border-radius:12px;padding:.8rem}
`;
