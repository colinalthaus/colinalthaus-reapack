// Lightweight reactive state store with field-level change detection
// and requestAnimationFrame batching for efficient rendering

var State = (function() {
  'use strict';

  var _state = {
    // Track data from Reaper, keyed by track index (1-based for user tracks, 0 = master)
    tracks: {},
    trackCount: 0,
    trackGuids: {},          // trackIndex → GUID string
    trackFolderDepths: {},   // trackIndex → I_FOLDERDEPTH value
    trackFolderCompact: {},  // trackIndex → I_FOLDERCOMPACT (0=open, 1=compact, 2=tiny)
    collapsedFolders: {},    // trackIndex → true (local collapse state, persists across clears)

    // Banking
    currentBankMode: 'sequential',     // 'sequential' | 'custom'
    sequentialBankOffset: 0,           // index into visible track list (0-based)
    currentCustomBankId: null,
    customBankOffset: 0,              // scroll offset within a custom bank (0-based slot index)
    customBanks: [],                   // [{ id, name, trackIndices: [int|null x10] }]

    // Visible slots: 10-element array, each is a track index or null
    visibleSlots: [null, null, null, null, null, null, null, null, null, null],

    // Sends on Fader
    sofActive: false,
    sofTrackIndex: null,
    sofSendOffset: 0,
    sends: {},              // keyed "trackIdx:sendIdx" → {flags, volume, pan, destTrackIndex}

    // Global automation override (-1 = none/per-track, 0-5 = override mode)
    globalAutoOverride: -1,

    // UI state
    bankManagerOpen: false
  };

  var _listeners = [];
  var _rafPending = false;

  // Subscribe to state changes. Listener receives (state).
  function subscribe(fn) {
    _listeners.push(fn);
  }

  function unsubscribe(fn) {
    var idx = _listeners.indexOf(fn);
    if (idx >= 0) _listeners.splice(idx, 1);
  }

  // Get current state (read-only reference)
  function get() {
    return _state;
  }

  // Update top-level state properties
  function update(partial) {
    var changed = false;
    for (var key in partial) {
      if (partial.hasOwnProperty(key) && _state[key] !== partial[key]) {
        _state[key] = partial[key];
        changed = true;
      }
    }
    if (changed) _scheduleNotify();
  }

  // Update a single track's data with field-level change detection
  // Returns true if data actually changed
  function updateTrack(index, data) {
    var prev = _state.tracks[index];
    if (prev) {
      // Always store latest data (meter values update frequently),
      // but only notify subscribers when non-meter fields change.
      // Meter display uses its own lightweight timer to read from state.
      var changed = prev.name !== data.name ||
          prev.flags !== data.flags ||
          prev.volume !== data.volume ||
          prev.pan !== data.pan ||
          prev.color !== data.color ||
          prev.autoMode !== data.autoMode ||
          prev.sendCnt !== data.sendCnt;
      _state.tracks[index] = data;
      if (!changed) return false;
    } else {
      _state.tracks[index] = data;
    }
    _scheduleNotify();
    return true;
  }

  // Update only the automation mode for a track (partial update)
  function updateTrackAutoMode(index, autoMode) {
    var track = _state.tracks[index];
    if (!track) return false;
    if (track.autoMode === autoMode) return false;
    track.autoMode = autoMode;
    _scheduleNotify();
    return true;
  }

  // Batch notify via requestAnimationFrame — only one render per frame
  function _scheduleNotify() {
    if (_rafPending) return;
    _rafPending = true;
    requestAnimationFrame(_notify);
  }

  function _notify() {
    _rafPending = false;
    for (var i = 0; i < _listeners.length; i++) {
      _listeners[i](_state);
    }
  }

  // Update a single send's data with field-level change detection
  function updateSend(trackIndex, sendIndex, data) {
    var key = trackIndex + ':' + sendIndex;
    var prev = _state.sends[key];
    if (prev) {
      if (prev.flags === data.flags &&
          prev.volume === data.volume &&
          prev.pan === data.pan &&
          prev.destTrackIndex === data.destTrackIndex) {
        return false;
      }
    }
    _state.sends[key] = data;
    _scheduleNotify();
    return true;
  }

  function clearSends() {
    _state.sends = {};
    _scheduleNotify();
  }

  function clearTracks() {
    _state.tracks = {};
    // trackGuids intentionally NOT cleared here — they must survive track count
    // changes so GUID-based bank resolution works while fresh GUIDs are fetched.
    // They get overwritten when new GUIDs arrive from Reaper.
    _state.trackFolderDepths = {};
    _state.trackFolderCompact = {};
    // collapsedFolders intentionally NOT cleared — local UI state persists
    _scheduleNotify();
  }

  // Full reset (project switch) — clears everything including GUIDs
  function clearAll() {
    _state.tracks = {};
    _state.trackGuids = {};
    _state.trackFolderDepths = {};
    _state.trackFolderCompact = {};
    // collapsedFolders intentionally NOT cleared — local UI state persists
    _scheduleNotify();
  }

  // --- GUID helpers ---

  function updateTrackGuid(index, guid) {
    if (_state.trackGuids[index] === guid) return false;
    _state.trackGuids[index] = guid;
    return true;
  }

  function getTrackGuid(index) {
    return _state.trackGuids[index] || null;
  }

  // Resolve a GUID to a current track index, or null if not found
  function resolveGuid(guid) {
    if (!guid) return null;
    var guids = _state.trackGuids;
    for (var idx in guids) {
      if (guids.hasOwnProperty(idx) && guids[idx] === guid) {
        return parseInt(idx);
      }
    }
    return null;
  }

  // --- Folder depth helpers ---

  function updateTrackFolderDepth(index, depth) {
    if (_state.trackFolderDepths[index] === depth) return false;
    _state.trackFolderDepths[index] = depth;
    return true;
  }

  function updateTrackFolderCompact(index, value) {
    if (_state.trackFolderCompact[index] === value) return false;
    _state.trackFolderCompact[index] = value;
    _scheduleNotify();
    return true;
  }

  // Grace period map: trackIndex → timestamp of last local toggle.
  // Used by mirror sync to ignore stale poll data after a local change.
  var _folderToggleGrace = {};

  function toggleFolderCollapse(trackIndex) {
    if (_state.collapsedFolders[trackIndex]) {
      delete _state.collapsedFolders[trackIndex];
    } else {
      _state.collapsedFolders[trackIndex] = true;
    }
    _folderToggleGrace[trackIndex] = Date.now();
    _scheduleNotify();
  }

  function getFolderToggleGrace(trackIndex) {
    return _folderToggleGrace[trackIndex] || 0;
  }

  function clearFolderToggleGrace(trackIndex) {
    delete _folderToggleGrace[trackIndex];
  }

  function isFolderCollapsed(trackIndex) {
    return !!_state.collapsedFolders[trackIndex];
  }

  function resizeVisibleSlots(count) {
    var slots = [];
    for (var i = 0; i < count; i++) {
      slots.push(_state.visibleSlots[i] !== undefined ? _state.visibleSlots[i] : null);
    }
    _state.visibleSlots = slots;
    _scheduleNotify();
  }

  return {
    get: get,
    update: update,
    updateTrack: updateTrack,
    updateTrackAutoMode: updateTrackAutoMode,
    updateTrackGuid: updateTrackGuid,
    getTrackGuid: getTrackGuid,
    resolveGuid: resolveGuid,
    updateTrackFolderDepth: updateTrackFolderDepth,
    updateTrackFolderCompact: updateTrackFolderCompact,
    toggleFolderCollapse: toggleFolderCollapse,
    isFolderCollapsed: isFolderCollapsed,
    getFolderToggleGrace: getFolderToggleGrace,
    clearFolderToggleGrace: clearFolderToggleGrace,
    updateSend: updateSend,
    clearSends: clearSends,
    clearTracks: clearTracks,
    clearAll: clearAll,
    resizeVisibleSlots: resizeVisibleSlots,
    subscribe: subscribe,
    unsubscribe: unsubscribe
  };
})();
