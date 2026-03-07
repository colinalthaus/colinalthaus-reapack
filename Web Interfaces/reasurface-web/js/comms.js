// Communication layer wrapping Reaper's main.js API
// Optimizations: selective track polling, tiered poll rates, batched requests

var Comms = (function() {
  'use strict';

  var TRACK_POLL_MS = 30;       // Phase 13: 30ms for maximum responsiveness (was 50ms)
  var AUTO_POLL_MS = 300;       // Phase 13: 300ms for automation mode (was 500ms)
  var NTRACK_POLL_MS = 500;     // Fast polling for track count + GUID changes
  var ALL_TRACKS_POLL_MS = 5000; // Slow polling for full track data (solo state etc)
  var TRANSPORT_POLL_MS = 100;  // Phase 14: 100ms transport polling
  var SELECTION_POLL_MS = 250;   // Fast poll for follow-selection navigate
  var BANK_SAVE_DEBOUNCE_MS = 120;
  var OFFLINE_TIMEOUT_MS = 1500;    // How long without a reply before marking offline
  var GUID_POLL_MS = 10000;         // GUIDs rarely change
  var FOLDER_DEPTH_POLL_MS = 10000; // Folder structure rarely changes
  var FOLDER_COMPACT_VISIBLE_MS = 300;  // Visible folder tracks — fast for responsive UI
  var FOLDER_COMPACT_ALL_MS = 5000;     // All folder tracks — slow background sync
  var CHUNK_SIZE = 50;               // Max requests per chunk for batch fetches
  var CHUNK_DELAY_MS = 80;           // Delay between chunks to let fader SETs interleave

  var PROJEXT_SECTION = 'reasurface';
  var PROJEXT_KEY_BANKS = 'banks';

  // One-time migration from legacy global localStorage banks to project extstate.
  var LEGACY_BANKS_KEY = 'reaper_ipad_faders_banks';
  var LEGACY_MIGRATION_KEY = 'reaper_ipad_faders_projext_migrated_v1';

  // Global automation override action IDs (Reaper)
  // value → action ID map
  var GLOBAL_AUTO_ACTION_IDS = {
    '-1': '40876',  // None (no override)
    '0':  '40878',  // Trim/Read
    '1':  '40879',  // Read
    '2':  '40880',  // Touch
    '3':  '40882',  // Write
    '4':  '40881',  // Latch
    '5':  '40886',  // Latch Preview
    '6':  '40885'   // Bypass all automation
  };
  var _currentTrackReqName = null;
  var _currentAutoReqName = null;
  var _currentSendReqName = null;
  var _selectionPollActive = false;
  var _transportPollActive = false;
  var _transportState = { playstate: 0 };
  var _transportCallbacks = [];
  var _initialized = false;
  var _projextRequested = false;
  var _pendingBanksJson = null;
  var _lastSavedBanksJson = null;
  var _banksSaveTimer = null;
  var _isOnline = false;
  var _lastReplyTime = 0;
  var _statusCallbacks = [];
  var _lastTrackCount = 0;
  var _lastBanksRequestTime = 0;
  var _guidMigrationDone = false;
  var _guidRecalcTimer = null;       // debounced banking recalc after GUID batch
  var _guidSyncTimer = null;         // debounced trackIndices sync after GUIDs settle
  var _guidBatchChanged = false;     // any GUID actually changed in current batch?
  var _folderCompactPollActive = false;
  var _folderCompactReqName = null;
  var _lastGuidFetchTime = 0;
  var _lastFolderDepthFetchTime = -5000;  // offset so depths and GUIDs don't fire together
  var _lastFolderCompactVisibleTime = 0;
  var _lastFolderCompactAllTime = 0;
  var _chunkTimers = [];                  // active chunk setTimeout IDs (cancelled on offline)
  var _bootstrapDone = false;              // true after first folder depth+compact cycle completes

  // --- Performance monitor ---
  var _perfEnabled = false;
  var _perfGaps = [];             // last N inter-reply gaps (ms)
  var _perfLastReplyAt = 0;       // timestamp of previous reply
  var _perfDropCount = 0;
  var _perfReplyCount = 0;
  var _perfStallCount = 0;        // gaps > 500ms
  var _perfReportTimer = null;    // periodic health report
  var _perfWindowGaps = [];       // gaps within current report window
  var _perfReportIntervalMs = 5000; // report every 5s

  function init() {
    if (_initialized) return;
    _initialized = true;

    // Set timer frequency to match our polling rate (Phase 13: 30ms)
    g_wwr_timer_freq = TRACK_POLL_MS;

    // Define the global reply handler that main.js expects
    window.wwr_onreply = _handleReply;

    // Start the polling engine
    wwr_start();

    // Fast poll: track count only (lightweight, detects add/delete/reorder quickly)
    wwr_req_recur('NTRACK', NTRACK_POLL_MS);

    // Slow poll: full track data for all tracks (needed for solo state, bank manager)
    wwr_req_recur('TRACK', ALL_TRACKS_POLL_MS);

    // Immediately fetch tracks on first load
    wwr_req('NTRACK;TRACK');

    // Heartbeat: check connection status every 250ms, timeout after 1200ms
    // (matches reference app timing — responsive to cable pull / Reaper quit)
    setInterval(function() {
      var wasOnline = _isOnline;
      if (_lastReplyTime && Date.now() - _lastReplyTime > OFFLINE_TIMEOUT_MS) {
        _isOnline = false;
      }
      if (wasOnline !== _isOnline) {
        if (_perfEnabled) {
          if (!_isOnline) {
            _perfDropCount++;
            console.warn('[Perf] OFFLINE — no reply for ' + OFFLINE_TIMEOUT_MS + 'ms (drop #' + _perfDropCount + ')');
          } else {
            console.log('[Perf] ONLINE — recovered');
          }
        }
        if (!_isOnline) {
          // Cancel in-flight chunk timers so they don't pile up
          _cancelPendingChunks();
          // Stagger metadata fetches on recovery so they don't all fire at once
          var now = Date.now();
          _lastGuidFetchTime = now;
          _lastFolderDepthFetchTime = now - FOLDER_DEPTH_POLL_MS + 3000; // fire 3s after recovery
          _lastFolderCompactAllTime = now - FOLDER_COMPACT_ALL_MS + 1000; // fire 1s after recovery
          // Clear saved-banks cache on disconnect so reconnect re-sends
          _lastSavedBanksJson = null;
        }
        for (var i = 0; i < _statusCallbacks.length; i++) {
          _statusCallbacks[i](_isOnline);
        }
        // Bridge connection status to native app
        try {
          if (window.__REAPER_HOST && window.webkit && window.webkit.messageHandlers &&
              window.webkit.messageHandlers.connectionStatus) {
            window.webkit.messageHandlers.connectionStatus.postMessage({ online: _isOnline });
          }
        } catch (e) {}
      }
    }, 250);

    // Load project-scoped custom banks from the currently open REAPER session.
    requestProjectBanks();
  }

  // Update which tracks we're polling based on visible slots
  function updateTrackSubscription(slots) {
    // Cancel previous subscriptions
    if (_currentTrackReqName) {
      wwr_req_recur_cancel(_currentTrackReqName);
      _currentTrackReqName = null;
    }
    if (_currentAutoReqName) {
      wwr_req_recur_cancel(_currentAutoReqName);
      _currentAutoReqName = null;
    }

    // Build list of unique, valid track indices
    var seen = {};
    var indices = [];
    for (var i = 0; i < slots.length; i++) {
      var idx = slots[i];
      if (idx !== null && idx !== undefined && !seen[idx]) {
        seen[idx] = true;
        indices.push(idx);
      }
    }

    if (indices.length === 0) return;

    // Build selective TRACK requests (only visible tracks)
    var trackReqs = indices.map(function(i) { return 'TRACK/' + i; }).join(';');
    _currentTrackReqName = trackReqs;
    wwr_req_recur(trackReqs, TRACK_POLL_MS);

    // Build automation mode requests (slower interval)
    var autoReqs = indices.map(function(i) { return 'GET/TRACK/' + i + '/I_AUTOMODE'; }).join(';');
    _currentAutoReqName = autoReqs;
    wwr_req_recur(autoReqs, AUTO_POLL_MS);
  }

  // Also do a one-time fetch of all tracks for the bank manager
  function fetchAllTracks() {
    wwr_req('NTRACK;TRACK');
  }

  // One-time fetch of a single track's data (for SOF target switch)
  function fetchTrack(trackIndex) {
    wwr_req('TRACK/' + trackIndex);
  }

  function requestProjectBanks(force) {
    if (_projextRequested && !force) return;
    _projextRequested = true;
    wwr_req('GET/PROJEXTSTATE/' + encodeURIComponent(PROJEXT_SECTION) + '/' + encodeURIComponent(PROJEXT_KEY_BANKS));
  }

  // Debounced project save after bank changes (Reaper action 40026 = Save project)
  var _projectSaveTimer = null;
  var PROJECT_SAVE_DEBOUNCE_MS = 2000;

  function _scheduleProjectSave() {
    if (_projectSaveTimer) clearTimeout(_projectSaveTimer);
    _projectSaveTimer = setTimeout(function() {
      _projectSaveTimer = null;
      wwr_req('40026');
    }, PROJECT_SAVE_DEBOUNCE_MS);
  }

  function saveCustomBanks(banks) {
    if (!_initialized) return;

    var sanitized = _sanitizeBanks(banks);
    var json = JSON.stringify(sanitized);

    // Avoid redundant writes when payload is already persisted.
    if (json === _lastSavedBanksJson) return;

    _pendingBanksJson = json;
    if (_banksSaveTimer) return;

    _banksSaveTimer = setTimeout(function() {
      _banksSaveTimer = null;
      if (_pendingBanksJson === null) return;
      var payload = _pendingBanksJson;
      _pendingBanksJson = null;
      _lastSavedBanksJson = payload;
      wwr_req('SET/PROJEXTSTATE/' + encodeURIComponent(PROJEXT_SECTION) + '/' +
              encodeURIComponent(PROJEXT_KEY_BANKS) + '/' + encodeURIComponent(payload));
      // Auto-save project so bank data persists to disk
      _scheduleProjectSave();
    }, BANK_SAVE_DEBOUNCE_MS);
  }

  // --- SET commands ---

  function setTrackVolume(trackIndex, value, isEnd) {
    // 'g' suffix must be last — Reaper checks "value ends in g" to bypass ganging.
    // 'e' suffix signals end-of-touch for automation modes.
    var cmd = 'SET/TRACK/' + trackIndex + '/VOL/' + value.toFixed(4);
    if (isEnd) cmd += 'e';
    cmd += 'g';
    wwr_req(cmd);
  }

  function setTrackPan(trackIndex, value) {
    wwr_req('SET/TRACK/' + trackIndex + '/PAN/' + value.toFixed(4) + 'g');
  }

  function toggleMute(trackIndex) {
    wwr_req('SET/TRACK/' + trackIndex + '/MUTE/-1');
  }

  function toggleSolo(trackIndex) {
    wwr_req('SET/TRACK/' + trackIndex + '/SOLO/-1');
  }

  function setAutoMode(trackIndex, mode) {
    wwr_req('SET/TRACK/' + trackIndex + '/I_AUTOMODE/' + mode + ';SET/UNDO');
  }

  // Set automation mode on all currently visible tracks at once
  function setAllVisibleAutoMode(mode) {
    var state = State.get();
    var reqs = [];
    var seen = {};
    for (var i = 0; i < state.visibleSlots.length; i++) {
      var idx = state.visibleSlots[i];
      if (idx !== null && idx !== undefined && !seen[idx]) {
        seen[idx] = true;
        reqs.push('SET/TRACK/' + idx + '/I_AUTOMODE/' + mode);
      }
    }
    if (reqs.length > 0) {
      reqs.push('SET/UNDO');
      wwr_req(reqs.join(';'));
    }
  }

  // Set global automation override via Reaper action ID.
  // Also updates client-side state immediately (Reaper's global override
  // actions aren't toggleable so we can't poll their state back).
  function setGlobalAutoMode(mode) {
    var actionId = GLOBAL_AUTO_ACTION_IDS['' + mode];
    if (actionId) {
      wwr_req(actionId);
      State.update({ globalAutoOverride: mode });
    }
  }

  // --- Record Arm / Monitor ---

  function toggleRecArm(trackIndex) {
    wwr_req('SET/TRACK/' + trackIndex + '/RECARM/-1');
  }

  function cycleMonitor(trackIndex, currentFlags) {
    // I_RECMON: 0=off, 1=on(normal), 2=auto
    var cur = 0;
    if (currentFlags & Utils.FLAGS.MON_AUTO) cur = 2;
    else if (currentFlags & Utils.FLAGS.MON_ON) cur = 1;
    // cycle: off→on→auto→off
    var next = (cur === 0) ? 1 : (cur === 1) ? 2 : 0;
    wwr_req('SET/TRACK/' + trackIndex + '/I_RECMON/' + next);
  }

  // --- Transport ---

  function play() {
    wwr_req('1007'); // Transport: Play
  }

  function pause() {
    wwr_req('1008'); // Transport: Pause
  }

  function stop() {
    wwr_req('1016'); // Transport: Stop
  }

  function toggleRecord() {
    wwr_req('1013'); // Transport: Record
  }

  function startTransportPoll() {
    if (_transportPollActive) return;
    _transportPollActive = true;
    wwr_req_recur('BEATPOS', TRANSPORT_POLL_MS); // BEATPOS gives playstate + position
  }

  function stopTransportPoll() {
    if (!_transportPollActive) return;
    _transportPollActive = false;
    wwr_req_recur_cancel('BEATPOS');
  }

  function startSelectionPoll() {
    if (_selectionPollActive) return;
    _selectionPollActive = true;
    // Cancel slow poll, replace with fast
    wwr_req_recur_cancel('TRACK');
    wwr_req_recur('TRACK', SELECTION_POLL_MS);
  }

  function stopSelectionPoll() {
    if (!_selectionPollActive) return;
    _selectionPollActive = false;
    // Cancel fast poll, restore slow
    wwr_req_recur_cancel('TRACK');
    wwr_req_recur('TRACK', ALL_TRACKS_POLL_MS);
  }

  function getTransportState() {
    return _transportState;
  }

  function onTransportChange(fn) {
    _transportCallbacks.push(fn);
  }

  function offTransportChange(fn) {
    var idx = _transportCallbacks.indexOf(fn);
    if (idx >= 0) _transportCallbacks.splice(idx, 1);
  }

  function onStatusChange(fn) {
    _statusCallbacks.push(fn);
  }

  // --- Clear solo on all tracks in the session
  function clearAllSolo() {
    var state = State.get();
    if (state.trackCount <= 0) return;
    var reqs = [];
    for (var i = 1; i <= state.trackCount; i++) {
      reqs.push('SET/TRACK/' + i + '/SOLO/0');
    }
    wwr_req(reqs.join(';'));
  }

  // Select only the target track, deselect ALL others.
  // Action 40297 = "Track: Unselect (clear selection of) all tracks"
  function isolateTrack(trackIndex) {
    wwr_req('40297;SET/TRACK/' + trackIndex + '/SEL/1');
  }

  // Add track to selection without deselecting others (for multi-touch).
  function selectTrack(trackIndex) {
    wwr_req('SET/TRACK/' + trackIndex + '/SEL/1');
  }

  // --- Send on Fader commands ---

  function updateSendSubscription(trackIndex, sendCount) {
    cancelSendSubscription();
    if (sendCount <= 0) return;
    var reqs = [];
    for (var i = 0; i < sendCount; i++) {
      reqs.push('GET/TRACK/' + trackIndex + '/SEND/' + i);
    }
    _currentSendReqName = reqs.join(';');
    wwr_req_recur(_currentSendReqName, TRACK_POLL_MS);
    // Immediate fetch
    wwr_req(_currentSendReqName);
  }

  function cancelSendSubscription() {
    if (_currentSendReqName) {
      wwr_req_recur_cancel(_currentSendReqName);
      _currentSendReqName = null;
    }
  }

  function setSendVolume(trackIndex, sendIndex, value, isEnd) {
    var cmd = 'SET/TRACK/' + trackIndex + '/SEND/' + sendIndex + '/VOL/' + value.toFixed(4);
    if (isEnd) cmd += 'e';
    wwr_req(cmd);
  }

  function setSendPan(trackIndex, sendIndex, value) {
    wwr_req('SET/TRACK/' + trackIndex + '/SEND/' + sendIndex + '/PAN/' + value.toFixed(4));
  }

  function toggleSendMute(trackIndex, sendIndex) {
    wwr_req('SET/TRACK/' + trackIndex + '/SEND/' + sendIndex + '/MUTE/-1');
  }

  // --- Batch metadata fetches ---

  // Fast: only fetch compact state for folder tracks currently on screen
  function fetchVisibleFolderCompact() {
    var state = State.get();
    var depths = state.trackFolderDepths;
    var slots = state.visibleSlots;
    var seen = {};
    var reqs = [];
    for (var i = 0; i < slots.length; i++) {
      var idx = slots[i];
      if (idx && !seen[idx] && depths[idx] >= 1) {
        seen[idx] = true;
        reqs.push('GET/TRACK/' + idx + '/I_FOLDERCOMPACT');
      }
    }
    if (reqs.length > 0) wwr_req(reqs.join(';'));
  }

  // Slow: fetch all folder tracks (background sync for off-screen state)
  function fetchAllFolderCompact() {
    var state = State.get();
    var count = state.trackCount;
    if (count <= 0) return;
    var depths = state.trackFolderDepths;
    var reqs = [];
    for (var i = 1; i <= count; i++) {
      if (depths[i] >= 1) {
        reqs.push('GET/TRACK/' + i + '/I_FOLDERCOMPACT');
      }
    }
    if (reqs.length > 0) _sendChunked(reqs);
  }

  function setFolderCompact(trackIndex, value) {
    wwr_req('SET/TRACK/' + trackIndex + '/I_FOLDERCOMPACT/' + value);
  }

  function startFolderCompactPoll() {
    if (_folderCompactPollActive) return;
    _folderCompactPollActive = true;
    fetchVisibleFolderCompact();
  }

  function stopFolderCompactPoll() {
    _folderCompactPollActive = false;
  }

  // Send requests in chunks of CHUNK_SIZE with CHUNK_DELAY_MS between each chunk.
  // This prevents large batches (200-300+ requests) from blocking REAPER's
  // single-threaded web server for seconds, allowing fader SETs to interleave.
  function _sendChunked(reqs) {
    if (reqs.length <= CHUNK_SIZE) {
      wwr_req(reqs.join(';'));
      return;
    }
    var i = 0;
    function sendNext() {
      if (i >= reqs.length) return;
      if (!_isOnline && i > 0) return; // abort remaining chunks if we went offline
      var chunk = reqs.slice(i, i + CHUNK_SIZE);
      wwr_req(chunk.join(';'));
      i += CHUNK_SIZE;
      if (i < reqs.length) {
        var tid = setTimeout(sendNext, CHUNK_DELAY_MS);
        _chunkTimers.push(tid);
      }
    }
    sendNext();
  }

  function _cancelPendingChunks() {
    for (var i = 0; i < _chunkTimers.length; i++) {
      clearTimeout(_chunkTimers[i]);
    }
    _chunkTimers = [];
  }

  function fetchAllFolderDepths() {
    var count = State.get().trackCount;
    if (count <= 0) return;
    var reqs = [];
    for (var i = 1; i <= count; i++) {
      reqs.push('GET/TRACK/' + i + '/I_FOLDERDEPTH');
    }
    _sendChunked(reqs);
  }

  function fetchAllGuids() {
    var count = State.get().trackCount;
    if (count <= 0) return;
    var reqs = [];
    for (var i = 1; i <= count; i++) {
      reqs.push('GET/TRACK/' + i + '/GUID');
    }
    _sendChunked(reqs);
  }

  // After GUIDs arrive, migrate any old-format banks (trackIndices only → add trackGuids)
  function _migrateGuidBanks() {
    if (_guidMigrationDone) return;
    var state = State.get();
    var guids = state.trackGuids;
    // Need at least some GUIDs loaded
    if (Object.keys(guids).length === 0) return;
    _guidMigrationDone = true;

    var banks = state.customBanks;
    var changed = false;
    var newBanks = [];
    for (var i = 0; i < banks.length; i++) {
      var bank = banks[i];
      // Skip banks that already have at least one non-null GUID
      if (bank.trackGuids) {
        var hasGuid = false;
        for (var gi = 0; gi < bank.trackGuids.length; gi++) {
          if (bank.trackGuids[gi]) { hasGuid = true; break; }
        }
        if (hasGuid) { newBanks.push(bank); continue; }
      }
      // Migrate: build trackGuids from trackIndices
      var bankGuids = [];
      for (var s = 0; s < bank.trackIndices.length; s++) {
        var idx = bank.trackIndices[s];
        bankGuids.push(idx !== null && idx !== undefined ? (guids[idx] || null) : null);
      }
      newBanks.push(Object.assign({}, bank, { trackGuids: bankGuids }));
      changed = true;
    }
    if (changed) {
      State.update({ customBanks: newBanks });
      saveCustomBanks(newBanks);
    }
  }

  // Keep trackIndices in sync with GUID-resolved positions so that saved data
  // has correct fallback indices and SET commands target the right tracks.
  function _syncBankIndicesFromGuids() {
    var state = State.get();
    var banks = state.customBanks;
    if (banks.length === 0) return;

    var changed = false;
    var newBanks = [];
    for (var i = 0; i < banks.length; i++) {
      var bank = banks[i];
      if (!bank.trackGuids) { newBanks.push(bank); continue; }
      var newIndices = bank.trackIndices.slice();
      var bankChanged = false;
      for (var s = 0; s < bank.trackGuids.length; s++) {
        var guid = bank.trackGuids[s];
        if (!guid) continue;
        var resolved = State.resolveGuid(guid);
        if (resolved !== null && resolved !== newIndices[s]) {
          newIndices[s] = resolved;
          bankChanged = true;
        }
      }
      if (bankChanged) {
        newBanks.push(Object.assign({}, bank, { trackIndices: newIndices }));
        changed = true;
      } else {
        newBanks.push(bank);
      }
    }
    if (changed) {
      State.update({ customBanks: newBanks });
      saveCustomBanks(newBanks);
    }
  }

  // Debounced: after GUIDs arrive, recalc banking + sync stored indices.
  // All GUID responses from a batch arrive in one _handleReply call (synchronous loop),
  // so a 0ms timer fires once after the entire batch is processed.
  // Only actually recalcs if at least one GUID changed (_guidBatchChanged flag).
  function _scheduleGuidRecalc() {
    if (_guidRecalcTimer) clearTimeout(_guidRecalcTimer);
    _guidRecalcTimer = setTimeout(function() {
      _guidRecalcTimer = null;
      if (!_guidBatchChanged) return;
      _guidBatchChanged = false;
      Banking.recalc();

      // Sync stored trackIndices shortly after recalc
      if (_guidSyncTimer) clearTimeout(_guidSyncTimer);
      _guidSyncTimer = setTimeout(function() {
        _guidSyncTimer = null;
        _syncBankIndicesFromGuids();
      }, 50);
    }, 0);
  }

  // --- Response parsing ---

  function _handleReply(results, timestamp) {
    if (!results) return;
    var now = Date.now();
    var wasOnline = _isOnline;
    _lastReplyTime = now;
    _isOnline = true;

    // Performance tracking — measure gaps between consecutive replies.
    // A healthy system has replies every ~30ms. Gaps >500ms indicate stalls.
    if (_perfEnabled) {
      _perfReplyCount++;
      if (_perfLastReplyAt) {
        var gap = now - _perfLastReplyAt;
        _perfGaps.push(gap);
        _perfWindowGaps.push(gap);
        if (_perfGaps.length > 200) _perfGaps.shift();
        if (gap > 500) {
          _perfStallCount++;
          var replySize = results.split('\n').length;
          console.warn('[Perf] Stall: ' + gap + 'ms gap (' + replySize + ' lines in reply)');
        }
      }
      _perfLastReplyAt = now;
    }
    if (!wasOnline) {
      for (var si = 0; si < _statusCallbacks.length; si++) {
        _statusCallbacks[si](true);
      }
    }

    var lines = results.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;

      var tok = line.split('\t');
      if (tok.length < 2) continue;

      var cmd = tok[0];

      if (cmd === 'NTRACK') {
        var count = parseInt(tok[1]);
        var now = Date.now();
        if (count !== _lastTrackCount) {
          // Track count changed — likely a project switch. Clear stale track
          // data + GUID map. Also clear in-memory banks so the new project's
          // banks (or lack thereof) are loaded fresh from PROJEXTSTATE.
          if (_lastTrackCount > 0) {
            State.clearAll();
            State.update({ customBanks: [] });
            _lastSavedBanksJson = null;
          }
          requestProjectBanks(true);
          _lastBanksRequestTime = now;
          _guidMigrationDone = false;
          // Force immediate fetch of all metadata on track count change
          _lastGuidFetchTime = 0;
          _lastFolderDepthFetchTime = 0;
          _lastFolderCompactVisibleTime = 0;
          _lastFolderCompactAllTime = 0;
          _bootstrapDone = false;
        } else if (now - _lastBanksRequestTime > 5000) {
          // Periodic refresh catches project switches with same track count
          requestProjectBanks(true);
          _lastBanksRequestTime = now;
        }
        // Bootstrap: fast non-chunked fetch of folder depths + compact for early tracks
        // so the initial view settles immediately instead of jumping 3-4s after load
        if (!_bootstrapDone && _folderCompactPollActive) {
          _bootstrapDone = true;
          var bootCount = Math.min(count, 36); // 3x max strip count — covers visible range
          var bootReqs = [];
          for (var b = 1; b <= bootCount; b++) {
            bootReqs.push('GET/TRACK/' + b + '/I_FOLDERDEPTH');
          }
          wwr_req(bootReqs.join(';'));
        }

        // Throttle heavy fetches independently to avoid flooding the connection
        if (now - _lastGuidFetchTime >= GUID_POLL_MS) {
          if (_perfEnabled) console.log('[Perf] Fetching GUIDs (' + count + ' tracks, ' + Math.ceil(count / CHUNK_SIZE) + ' chunks)');
          fetchAllGuids();
          _lastGuidFetchTime = now;
        }
        if (now - _lastFolderDepthFetchTime >= FOLDER_DEPTH_POLL_MS) {
          if (_perfEnabled) console.log('[Perf] Fetching folder depths (' + count + ' tracks, ' + Math.ceil(count / CHUNK_SIZE) + ' chunks)');
          fetchAllFolderDepths();
          _lastFolderDepthFetchTime = now;
        }
        if (_folderCompactPollActive) {
          // Fast: visible folder tracks only (tiny request, very responsive)
          if (now - _lastFolderCompactVisibleTime >= FOLDER_COMPACT_VISIBLE_MS) {
            fetchVisibleFolderCompact();
            _lastFolderCompactVisibleTime = now;
          }
          // Slow: all folder tracks (background sync for off-screen state)
          if (now - _lastFolderCompactAllTime >= FOLDER_COMPACT_ALL_MS) {
            var fcCount = Object.keys(State.get().trackFolderDepths).filter(function(k) { return State.get().trackFolderDepths[k] >= 1; }).length;
            if (_perfEnabled) console.log('[Perf] Fetching all folder compact (' + fcCount + ' folders)');
            fetchAllFolderCompact();
            _lastFolderCompactAllTime = now;
          }
        }
        _lastTrackCount = count;
        State.update({ trackCount: count });

      } else if (cmd === 'BEATPOS' && tok.length >= 2) {
        // BEATPOS\t<playstate>\t<position_seconds>\t...
        // playstate: 0=stopped, 1=playing, 2=paused, 5=recording, 6=record+paused
        var playstate = parseInt(tok[1]) || 0;
        if (_transportState.playstate !== playstate) {
          _transportState = { playstate: playstate };
          for (var ci = 0; ci < _transportCallbacks.length; ci++) {
            _transportCallbacks[ci](_transportState);
          }
        }

      } else if (cmd === 'PROJEXTSTATE' && tok.length >= 3) {
        _handleProjExtStateReply(tok);

      } else if (cmd === 'TRACK' && tok.length >= 6) {
        var idx = parseInt(tok[1]);
        var trackData = {
          name: tok[2] || '',
          flags: parseInt(tok[3]) || 0,
          volume: parseFloat(tok[4]) || 0,
          pan: parseFloat(tok[5]) || 0,
          meterPeak: tok.length > 6 ? parseInt(tok[6]) : -1000,
          meterPos: tok.length > 7 ? parseInt(tok[7]) : -1000,
          panWidth: tok.length > 8 ? parseFloat(tok[8]) : 1,
          panMode: tok.length > 9 ? parseInt(tok[9]) : 0,
          sendCnt: tok.length > 10 ? parseInt(tok[10]) : 0,
          recvCnt: tok.length > 11 ? parseInt(tok[11]) : 0,
          hwOutCnt: tok.length > 12 ? parseInt(tok[12]) : 0,
          color: tok.length > 13 ? tok[13] : '0',
          // autoMode is set separately via GET/TRACK/x/I_AUTOMODE
          autoMode: (_getExistingAutoMode(idx))
        };
        State.updateTrack(idx, trackData);

      } else if (cmd === 'SEND' && tok.length >= 7) {
        // SEND\ttrackIdx\tsendIdx\tflags\tvolume\tpan\totherTrackIndex
        var sendTrackIdx = parseInt(tok[1]);
        var sendIdx = parseInt(tok[2]);
        var sendData = {
          flags: parseInt(tok[3]) || 0,
          volume: parseFloat(tok[4]) || 0,
          pan: parseFloat(tok[5]) || 0,
          destTrackIndex: parseInt(tok[6])
        };
        State.updateSend(sendTrackIdx, sendIdx, sendData);

      } else if (cmd.indexOf('GET/TRACK/') === 0 && cmd.indexOf('/I_AUTOMODE') > 0) {
        // Response: GET/TRACK/x/I_AUTOMODE\tvalue
        var match = cmd.match(/GET\/TRACK\/(\d+)\/I_AUTOMODE/);
        if (match && tok.length > 1) {
          var trackIdx = parseInt(match[1]);
          var autoMode = parseInt(tok[1]);
          State.updateTrackAutoMode(trackIdx, autoMode);
        }

      } else if (cmd.indexOf('GET/TRACK/') === 0 && cmd.indexOf('/GUID') > 0) {
        // Response: GET/TRACK/x/GUID\tvalue
        var guidMatch = cmd.match(/GET\/TRACK\/(\d+)\/GUID/);
        if (guidMatch && tok.length > 1) {
          var guidTrackIdx = parseInt(guidMatch[1]);
          var guid = tok[1];
          if (State.updateTrackGuid(guidTrackIdx, guid)) {
            _guidBatchChanged = true;
          }
          _migrateGuidBanks();
          // Debounced: recalc banking once GUID batch settles (only if something changed)
          _scheduleGuidRecalc();
        }

      } else if (cmd.indexOf('GET/TRACK/') === 0 && cmd.indexOf('/I_FOLDERDEPTH') > 0) {
        // Response: GET/TRACK/x/I_FOLDERDEPTH\tvalue
        var fdMatch = cmd.match(/GET\/TRACK\/(\d+)\/I_FOLDERDEPTH/);
        if (fdMatch && tok.length > 1) {
          var fdTrackIdx = parseInt(fdMatch[1]);
          var fdValue = parseFloat(tok[1]);
          State.updateTrackFolderDepth(fdTrackIdx, fdValue);
          // Bootstrap: immediately fetch compact state for newly-discovered folders
          // so the initial view doesn't jump seconds later
          if (fdValue >= 1 && _folderCompactPollActive && fdTrackIdx <= 36) {
            wwr_req('GET/TRACK/' + fdTrackIdx + '/I_FOLDERCOMPACT');
          }
        }

      } else if (cmd.indexOf('GET/TRACK/') === 0 && cmd.indexOf('/I_FOLDERCOMPACT') > 0) {
        // Response: GET/TRACK/x/I_FOLDERCOMPACT\tvalue
        var fcMatch = cmd.match(/GET\/TRACK\/(\d+)\/I_FOLDERCOMPACT/);
        if (fcMatch && tok.length > 1) {
          var fcTrackIdx = parseInt(fcMatch[1]);
          var fcValue = parseInt(tok[1]) || 0;
          State.updateTrackFolderCompact(fcTrackIdx, fcValue);
        }
      }
    }
  }

  // Helper: preserve existing autoMode when updating track data
  function _getExistingAutoMode(trackIndex) {
    var existing = State.get().tracks[trackIndex];
    return existing ? (existing.autoMode || 0) : 0;
  }

  function _handleProjExtStateReply(tok) {
    var section = tok[1] || '';
    var key = tok[2] || '';
    if (section !== PROJEXT_SECTION || key !== PROJEXT_KEY_BANKS) return;

    // Response may omit value when key is not present.
    var rawValue = tok.length > 3 ? Utils.unescape(tok.slice(3).join('\t')) : '';
    _applyProjectBanksPayload(rawValue);
  }

  function _applyProjectBanksPayload(rawValue) {
    if (rawValue) {
      var parsed = _parseBanksPayload(rawValue);
      if (!parsed) return; // Corrupt payload: keep current in-memory state.
      State.update({ customBanks: parsed });
      _lastSavedBanksJson = JSON.stringify(parsed);
      _markLegacyMigrationDone();
      return;
    }

    // Project has no saved banks. Run one-time migration from legacy localStorage.
    if (!_isLegacyMigrationDone()) {
      var legacyBanks = _loadLegacyBanks();
      _markLegacyMigrationDone();
      if (legacyBanks.length > 0) {
        State.update({ customBanks: legacyBanks });
        saveCustomBanks(legacyBanks);
        return;
      }
    }

    // If we already have banks in memory AND our last save matches them,
    // this is likely a periodic re-fetch where save hasn't committed yet.
    // Don't wipe banks created this session. But if _lastSavedBanksJson is
    // null (cleared on project switch), trust the empty response.
    var current = State.get().customBanks;
    if (current.length > 0 && _lastSavedBanksJson !== null) {
      // Re-persist current banks to Reaper in case ExtState was lost
      saveCustomBanks(current);
      return;
    }

    State.update({ customBanks: [] });
    _lastSavedBanksJson = JSON.stringify([]);
  }

  function _parseBanksPayload(payload) {
    try {
      return _sanitizeBanks(JSON.parse(payload));
    } catch (e) {
      // Fallback for legacy payloads that may already be URL-encoded.
      try {
        return _sanitizeBanks(JSON.parse(decodeURIComponent(payload)));
      } catch (err) {
        return null;
      }
    }
  }

  function _sanitizeBanks(rawBanks) {
    if (!Array.isArray(rawBanks)) return [];

    // Use max of 12 to preserve all slot data regardless of current view
    var MAX_SLOTS = 12;

    var banks = [];
    for (var i = 0; i < rawBanks.length; i++) {
      var raw = rawBanks[i] || {};
      var rawIndices = Array.isArray(raw.trackIndices) ? raw.trackIndices : [];
      var indices = [];

      var slotCount = Math.max(rawIndices.length, MAX_SLOTS);
      for (var s = 0; s < slotCount; s++) {
        var idx = rawIndices[s];
        if (idx === null || idx === undefined || idx === '') {
          indices.push(null);
        } else {
          var parsedIdx = parseInt(idx);
          indices.push(parsedIdx > 0 ? parsedIdx : null);
        }
      }

      // Preserve trackGuids array if present
      var rawGuids = Array.isArray(raw.trackGuids) ? raw.trackGuids : [];
      var guids = [];
      for (var g = 0; g < slotCount; g++) {
        var guid = rawGuids[g];
        guids.push(typeof guid === 'string' && guid.length > 0 ? guid : null);
      }

      var bankObj = {
        id: String(raw.id || ('bank_' + i)),
        name: String(raw.name || ('Bank ' + (i + 1))),
        trackIndices: indices,
        trackGuids: guids
      };
      if (raw.size && typeof raw.size === 'number' && raw.size > 0) {
        bankObj.size = raw.size;
      }
      // Preserve per-bank collapsed folders map
      if (raw.collapsedFolders && typeof raw.collapsedFolders === 'object') {
        bankObj.collapsedFolders = raw.collapsedFolders;
      }
      banks.push(bankObj);
    }
    return banks;
  }

  function _loadLegacyBanks() {
    try {
      var data = localStorage.getItem(LEGACY_BANKS_KEY);
      if (!data) return [];
      var parsed = _parseBanksPayload(data);
      return parsed || [];
    } catch (e) {
      return [];
    }
  }

  function _isLegacyMigrationDone() {
    try {
      return localStorage.getItem(LEGACY_MIGRATION_KEY) === '1';
    } catch (e) {
      return false;
    }
  }

  function _markLegacyMigrationDone() {
    try {
      localStorage.setItem(LEGACY_MIGRATION_KEY, '1');
    } catch (e) {}
  }

  function _perfReport() {
    var gaps = _perfWindowGaps;
    _perfWindowGaps = [];
    if (gaps.length === 0) {
      console.warn('[Perf] No replies in last ' + (_perfReportIntervalMs / 1000) + 's');
      return;
    }
    gaps.sort(function(a, b) { return a - b; });
    var sum = 0;
    for (var i = 0; i < gaps.length; i++) sum += gaps[i];
    var avg = Math.round(sum / gaps.length);
    var maxGap = gaps[gaps.length - 1];
    var stalls = gaps.filter(function(g) { return g > 500; }).length;

    // Pressure: maxGap as % of offline timeout. >70% = warning territory.
    var pressure = Math.round((maxGap / OFFLINE_TIMEOUT_MS) * 100);
    var bar = '';
    var barLen = 20;
    var filled = Math.min(barLen, Math.round((pressure / 100) * barLen));
    for (var b = 0; b < barLen; b++) bar += b < filled ? '\u2588' : '\u2591';

    var label = pressure < 40 ? 'OK' : pressure < 70 ? 'BUSY' : pressure < 90 ? 'HIGH' : 'CRITICAL';
    var msg = '[Perf] ' + bar + ' ' + pressure + '% (' + label + ')  avg:' + avg + 'ms  max:' + maxGap + 'ms  replies:' + gaps.length;
    if (stalls > 0) msg += '  stalls:' + stalls;

    if (pressure >= 70) {
      console.warn(msg);
    } else {
      console.log(msg);
    }
  }

  return {
    init: init,
    updateTrackSubscription: updateTrackSubscription,
    fetchAllTracks: fetchAllTracks,
    fetchTrack: fetchTrack,
    requestProjectBanks: requestProjectBanks,
    saveCustomBanks: saveCustomBanks,
    setTrackVolume: setTrackVolume,
    setTrackPan: setTrackPan,
    toggleMute: toggleMute,
    toggleSolo: toggleSolo,
    setAutoMode: setAutoMode,
    setAllVisibleAutoMode: setAllVisibleAutoMode,
    setGlobalAutoMode: setGlobalAutoMode,
    clearAllSolo: clearAllSolo,
    isolateTrack: isolateTrack,
    selectTrack: selectTrack,
    toggleRecArm: toggleRecArm,
    cycleMonitor: cycleMonitor,
    play: play,
    pause: pause,
    stop: stop,
    toggleRecord: toggleRecord,
    startSelectionPoll: startSelectionPoll,
    stopSelectionPoll: stopSelectionPoll,
    startTransportPoll: startTransportPoll,
    stopTransportPoll: stopTransportPoll,
    getTransportState: getTransportState,
    onTransportChange: onTransportChange,
    offTransportChange: offTransportChange,
    onStatusChange: onStatusChange,
    isOnline: function() { return _isOnline; },
    updateSendSubscription: updateSendSubscription,
    cancelSendSubscription: cancelSendSubscription,
    setSendVolume: setSendVolume,
    setSendPan: setSendPan,
    toggleSendMute: toggleSendMute,
    fetchAllFolderDepths: fetchAllFolderDepths,
    fetchAllFolderCompact: fetchAllFolderCompact,
    setFolderCompact: setFolderCompact,
    startFolderCompactPoll: startFolderCompactPoll,
    stopFolderCompactPoll: stopFolderCompactPoll,
    fetchAllGuids: fetchAllGuids,

    // Performance monitor — call Comms.perf() in browser console to enable
    perf: function(enable) {
      if (enable === false) {
        _perfEnabled = false;
        if (_perfReportTimer) { clearInterval(_perfReportTimer); _perfReportTimer = null; }
        console.log('[Perf] Disabled');
        return;
      }
      _perfEnabled = true;
      _perfDropCount = 0;
      _perfStallCount = 0;
      _perfReplyCount = 0;
      _perfGaps = [];
      _perfWindowGaps = [];
      _perfLastReplyAt = 0;
      if (_perfReportTimer) clearInterval(_perfReportTimer);
      _perfReportTimer = setInterval(_perfReport, _perfReportIntervalMs);
      console.log('[Perf] Enabled — health report every ' + (_perfReportIntervalMs / 1000) + 's. Stalls (>500ms) logged immediately.');
    },
    perfStats: function() {
      if (!_perfGaps.length) return 'No data yet. Call Comms.perf() first.';
      var gaps = _perfGaps.slice();
      gaps.sort(function(a, b) { return a - b; });
      var sum = 0;
      for (var i = 0; i < gaps.length; i++) sum += gaps[i];
      var avg = Math.round(sum / gaps.length);
      var p50 = gaps[Math.floor(gaps.length * 0.5)];
      var p95 = gaps[Math.floor(gaps.length * 0.95)];
      var p99 = gaps[Math.floor(gaps.length * 0.99)];
      var max = gaps[gaps.length - 1];
      var stats = {
        trackCount: State.get().trackCount,
        replies: _perfReplyCount,
        drops: _perfDropCount,
        stalls: _perfStallCount,
        avgGapMs: avg,
        p50Ms: p50,
        p95Ms: p95,
        p99Ms: p99,
        maxGapMs: max,
        timeoutMs: OFFLINE_TIMEOUT_MS
      };
      console.table(stats);
      return stats;
    }
  };
})();
