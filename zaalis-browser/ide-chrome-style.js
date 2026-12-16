'use strict';

// [zaalis IDE] Compact layout for zaalis Browser's toolbar (app/interface/chrome.html)
// when it lives in the IDE's side panel. That page was designed for a full
// browser window and has no rule for narrow widths: in a 420 px drawer the
// address field kept its natural width and pushed the right-hand buttons out
// of view. Injected by electron-shim.js after chrome.html loads, so it
// survives `npm run sync:browser` (the vendored page is never edited).
//
// Heights are left untouched on purpose: the browser's pop-ups are positioned
// from the fixed tab strip + toolbar height (40 + 52 + 3 px).

module.exports = `
/* Always: the address field shrinks instead of overflowing the toolbar. */
.toolbar { min-width: 0; overflow: hidden; }
.address { min-width: 0; }
.address input { min-width: 0; width: 0; text-overflow: ellipsis; }
.tabs { min-width: 0; }
.bookmark-folder-btn span:not(.count) { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Medium panel (a reduced window, or the IDE drawer at its widest). */
@media (max-width: 760px) {
  .toolbar { gap: 2px; padding: 0 6px; }
  .address { gap: 4px; padding: 0 4px 0 8px; margin: 0 2px; }
  .address input { font-size: 13px; }
  .iconbtn { width: 32px; height: 32px; }
  .toolbar-actions .fa { width: 30px; height: 30px; }
  #home, #media { display: none; }
  .brand { padding: 0 4px 4px 2px; }
  .brand span { display: none; }
  .tab { min-width: 48px; padding: 0 6px 0 9px; gap: 6px; }
  .bookmarks-bar { padding: 14px 10px 15px; gap: 4px; }
  .bookmark-folder-btn { min-width: 0; }
  .update-pill { font-size: 0; gap: 0; padding: 0 8px; }
}

/* The IDE drawer (about 420 px) and very small windows. */
@media (max-width: 520px) {
  /* Downloads stay reachable while there are some (body.has-downloads). */
  #forward, #star { display: none; }
  body:not(.has-downloads) #downloads:not(.active) { display: none; }
  .omni-actions, .pw-key { display: none; }
  .address .site-info-trigger { display: none; }
  .address { padding-left: 4px; }
  .incognito-badge { font-size: 0; gap: 0; }
  .tabstrip { padding: 6px 4px 0 4px; gap: 2px; }
  .brand { display: none; }
  .tab { min-width: 34px; padding: 0 4px 0 7px; }
  .tab:not(.active) .close { display: none; }
  .tg-chip { max-width: 90px; }
  .bookmark-folder-btn span:not(.count) { display: none; }
  .launcher-btn { display: none; }
  .lock { font-size: 0; }
  body.offline .lock { padding: 0 8px; }
}

/* Tiny: only what is needed to browse. */
@media (max-width: 360px) {
  #reload { display: none; }
  .toolbar-actions { display: none; }
  .iconbtn { width: 30px; height: 30px; }
  .bookmark-folder-btn .count { display: none; }
}
`;
