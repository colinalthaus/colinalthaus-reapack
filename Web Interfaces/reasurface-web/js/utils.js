// Volume <-> fader position mapping
// Uses power curve for natural fader feel (more resolution near unity)
// Volume is linear: 0 = -inf, 1 = 0dB, ~4 = +12dB
// Position is 0..1: 0 = bottom, 1 = top

var Utils = (function() {
  'use strict';

  var VOL_MAX = 4.0; // ~+12dB, max fader range

  function volToPosition(vol) {
    if (vol <= 0) return 0;
    return Math.pow(Math.min(vol / VOL_MAX, 1), 0.25);
  }

  function positionToVol(pos) {
    if (pos <= 0) return 0;
    return Math.pow(Math.min(Math.max(pos, 0), 1), 4) * VOL_MAX;
  }

  function volToDb(vol) {
    if (vol < 0.00000002980232) return '-inf';
    var db = Math.log(vol) * 8.68588963806;
    if (db > -0.05 && db < 0.05) return '0.0';
    return db.toFixed(1);
  }

  function volToDbStr(vol) {
    var db = volToDb(vol);
    if (db === '-inf') return '-\u221E dB';
    return db + ' dB';
  }

  function panToStr(pan) {
    if (Math.abs(pan) < 0.005) return 'C';
    if (pan > 0) return (pan * 100).toFixed(0) + 'R';
    return (pan * -100).toFixed(0) + 'L';
  }

  // Map pan (-1..1) to SVG degrees for rotary knob
  // pan=-1 → 135° (7:30 o'clock), pan=0 → 270° (12 o'clock), pan=1 → 405° (4:30 o'clock)
  function panToDegrees(pan) {
    return 270 + pan * 135;
  }

  // Parse Reaper color format: 0xaarrggbb or decimal int
  // Returns CSS rgb string or null if no custom color
  function parseReaperColor(colorStr) {
    var val = parseInt(colorStr);
    if (!val) return null;
    // Reaper sends color as 0x01RRGGBB (alpha byte is usually 0x01)
    var r = (val >> 16) & 0xFF;
    var g = (val >> 8) & 0xFF;
    var b = val & 0xFF;
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  // Generate a slightly dimmed version of a color for backgrounds
  function dimColor(colorStr, opacity) {
    var val = parseInt(colorStr);
    if (!val) return null;
    var r = (val >> 16) & 0xFF;
    var g = (val >> 8) & 0xFF;
    var b = val & 0xFF;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + (opacity || 0.15) + ')';
  }

  // Unescape Reaper string encoding
  function unescape(v) {
    return String(v).replace(/\\t/g, '\t').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }

  // Track flags bitmask helpers
  var FLAGS = {
    FOLDER:      1,
    SELECTED:    2,
    HAS_FX:      4,
    MUTED:       8,
    SOLOED:      16,
    SOLO_IP:     32,
    REC_ARM:     64,
    MON_ON:      128,
    MON_AUTO:    256
  };

  function isMuted(flags)  { return !!(flags & FLAGS.MUTED); }
  function isSoloed(flags) { return !!(flags & (FLAGS.SOLOED | FLAGS.SOLO_IP)); }
  function isFolder(flags) { return !!(flags & FLAGS.FOLDER); }

  // Automation mode labels and CSS classes
  var AUTO_MODES = [
    { value: 0, label: 'TRIM', css: 'auto--trim' },
    { value: 1, label: 'READ', css: 'auto--read' },
    { value: 2, label: 'TCH',  css: 'auto--touch' },
    { value: 3, label: 'WRT',  css: 'auto--write' },
    { value: 4, label: 'LTCH', css: 'auto--latch' },
    { value: 5, label: 'PREV', css: 'auto--latch' }
  ];

  // Global automation override modes (matches per-track order + NONE/BYPASS)
  var GLOBAL_AUTO_MODES = [
    { value: -1, label: 'NONE', css: 'auto--none' },
    { value: 0, label: 'TRIM', css: 'auto--trim' },
    { value: 1, label: 'READ', css: 'auto--read' },
    { value: 2, label: 'TCH',  css: 'auto--touch' },
    { value: 3, label: 'WRT',  css: 'auto--write' },
    { value: 4, label: 'LTCH', css: 'auto--latch' },
    { value: 5, label: 'PREV', css: 'auto--latch' },
    { value: 6, label: 'BYP',  css: 'auto--bypass' }
  ];

  function getAutoMode(mode) {
    return AUTO_MODES[mode] || AUTO_MODES[0];
  }

  function getGlobalAutoMode(mode) {
    for (var i = 0; i < GLOBAL_AUTO_MODES.length; i++) {
      if (GLOBAL_AUTO_MODES[i].value === mode) return GLOBAL_AUTO_MODES[i];
    }
    return GLOBAL_AUTO_MODES[0];
  }

  // Build folder tree from track count and folder depth data.
  // Returns { parentMap: {idx: [ancestor indices]}, folderChildren: {idx: [child indices]} }
  function buildFolderTree(trackCount, trackFolderDepths) {
    var parentMap = {};     // trackIndex → [ancestor folder indices, outermost first]
    var folderChildren = {}; // folderTrackIndex → [direct + nested child indices]
    var stack = [];          // current folder ancestor stack

    for (var i = 1; i <= trackCount; i++) {
      var fd = trackFolderDepths[i];

      // Record current ancestors for this track
      parentMap[i] = stack.slice();

      // Register this track as child of all ancestors
      for (var a = 0; a < stack.length; a++) {
        if (!folderChildren[stack[a]]) folderChildren[stack[a]] = [];
        folderChildren[stack[a]].push(i);
      }

      if (fd !== undefined && fd >= 1) {
        // This track starts a folder — push it onto the stack
        stack.push(i);
      } else if (fd !== undefined && fd < 0) {
        // Close |fd| folder levels
        var closeLevels = Math.abs(fd);
        for (var c = 0; c < closeLevels && stack.length > 0; c++) {
          stack.pop();
        }
      }
      // fd === 0 or undefined: normal track, no stack change
    }

    return { parentMap: parentMap, folderChildren: folderChildren };
  }

  // Returns true if this track closes a folder level (I_FOLDERDEPTH < 0)
  function isFolderEnd(trackIndex, trackFolderDepths) {
    var fd = trackFolderDepths[trackIndex];
    return fd !== undefined && fd < 0;
  }

  // Generate unique ID
  function uid() {
    return 'bank_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
  }

  return {
    volToPosition: volToPosition,
    positionToVol: positionToVol,
    volToDb: volToDb,
    volToDbStr: volToDbStr,
    panToStr: panToStr,
    panToDegrees: panToDegrees,
    parseReaperColor: parseReaperColor,
    dimColor: dimColor,
    unescape: unescape,
    FLAGS: FLAGS,
    isMuted: isMuted,
    isSoloed: isSoloed,
    isFolder: isFolder,
    AUTO_MODES: AUTO_MODES,
    GLOBAL_AUTO_MODES: GLOBAL_AUTO_MODES,
    getAutoMode: getAutoMode,
    getGlobalAutoMode: getGlobalAutoMode,
    buildFolderTree: buildFolderTree,
    isFolderEnd: isFolderEnd,
    uid: uid,
    VOL_MAX: VOL_MAX
  };
})();
