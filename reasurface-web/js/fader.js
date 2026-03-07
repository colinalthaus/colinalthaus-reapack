// Multi-touch fader with pointer events and command coalescing
// Phase 1: Immediate local thumb movement during drag (no Reaper roundtrip wait)
// Phase 4: SSL-style bigger thumb (44x36px)
// Phase 8: Fine mode with tunable sensitivity
// Phase 13: Console-style taller thumb (44x72px), proximity touch, swipe-to-scroll banks

var Fader = (function() {
  'use strict';

  // Active touch tracking: { pointerId: { slotIndex, trackIndex, offset, rect, faderHeight,
  //                                        thumbEl, dbReadoutEl, lastTouchPos, currentPos } }
  var _activeTouches = {};

  // Command coalescing: store latest desired volume per-track, flush once per rAF
  var _pendingVolumes = {};
  var _pendingSendVolumes = {};  // keyed "trackIdx:sendIdx"
  var _flushScheduled = false;

  // Touch keepalive for automation mode (re-send volume while finger is still)
  // Uses rAF loop (~16ms) for maximum SET command rate in Touch automation
  var _keepAliveRunning = false;
  var _lastSentVol = {};  // trackIndex → last volume sent (non-send faders only)

  // Double-tap detection
  var _lastTapTime = {};
  var DOUBLE_TAP_MS = 300;

  // After a double-tap reset, briefly ignore poll updates so Reaper has time to process
  var _doubleTapCooldown = {};  // slotIndex → timestamp
  var DOUBLE_TAP_COOLDOWN_MS = 400;

  // Phase 4/13: Thumb constants
  var PADDING = 8;
  var THUMB_HEIGHT = 80;    // matches CSS height for portrait SVG cap
  var PROXIMITY_PX = 28;    // Phase 13: extra px beyond half-thumb to accept fader drag
  var NUDGE_STEP_PX = 44;   // Phase 13: horizontal px per sequential bank nudge

  // Store fader elements per slot for quick access
  var _faderEls = [];

  // Create fader DOM inside a container element.
  // dbReadoutEl: the dB readout element from channel-strip (updated locally during drag)
  function create(slotIndex, containerEl, dbReadoutEl) {
    var fader = document.createElement('div');
    fader.className = 'fader';
    fader.dataset.slot = slotIndex;

    var track = document.createElement('div');
    track.className = 'fader__track';

    // Unity gain tick mark
    var unityTick = document.createElement('div');
    unityTick.className = 'fader__unity-tick';

    var thumb = document.createElement('div');
    thumb.className = 'fader__thumb';

    fader.appendChild(track);
    fader.appendChild(unityTick);
    fader.appendChild(thumb);

    containerEl.appendChild(fader);

    fader.addEventListener('pointerdown', function(e) { _onPointerDown(e, slotIndex); });
    fader.addEventListener('pointermove', function(e) { _onPointerMove(e, slotIndex); });
    fader.addEventListener('pointerup',   function(e) { _onPointerUp(e, slotIndex); });
    fader.addEventListener('pointercancel', function(e) { _onPointerUp(e, slotIndex); });

    var elements = {
      fader: fader,
      track: track,
      thumb: thumb,
      dbReadoutEl: dbReadoutEl  // Phase 1: ref for immediate dB update
    };
    _faderEls[slotIndex] = elements;

    // Position unity tick and default thumb (deferred until layout is available)
    requestAnimationFrame(function() {
      _positionUnityTick(fader, unityTick);
      var faderHeight = fader.offsetHeight;
      if (faderHeight > 0) {
        thumb.style.top = (faderHeight - PADDING - THUMB_HEIGHT) + 'px';
      }
    });

    return elements;
  }

  function _positionUnityTick(faderEl, tickEl) {
    var faderHeight = faderEl.offsetHeight;
    if (faderHeight <= 0) return;
    var travel = faderHeight - PADDING * 2 - THUMB_HEIGHT;
    var unityPos = Utils.volToPosition(1.0);
    var topPx = PADDING + travel * (1 - unityPos) + THUMB_HEIGHT / 2;
    tickEl.style.top = topPx + 'px';
  }

  // Convert a Y coordinate within the fader to a normalized position (0=bottom, 1=top)
  function _yToPosition(clientY, rect, faderHeight) {
    var travel = faderHeight - PADDING * 2 - THUMB_HEIGHT;
    var relY = clientY - rect.top;
    var pos = 1 - (relY - PADDING - THUMB_HEIGHT / 2) / travel;
    return Math.max(0, Math.min(1, pos));
  }

  // Unclamped version — used for fine mode delta so dragging beyond fader bounds still registers
  function _yToPositionRaw(clientY, rect, faderHeight) {
    var travel = faderHeight - PADDING * 2 - THUMB_HEIGHT;
    var relY = clientY - rect.top;
    return 1 - (relY - PADDING - THUMB_HEIGHT / 2) / travel;
  }

  // Move thumb to the given normalized position (0=bottom, 1=top) immediately
  function _setThumbPosition(thumbEl, pos, faderHeight) {
    var travel = faderHeight - PADDING * 2 - THUMB_HEIGHT;
    thumbEl.style.top = (PADDING + travel * (1 - pos)) + 'px';
  }

  // Update thumb position from Reaper track data (called by channel-strip polling)
  function updatePosition(elements, volume) {
    if (volume === undefined || volume === null) return;
    var faderHeight = elements.fader.offsetHeight;
    if (faderHeight <= 0) return;
    var pos = Utils.volToPosition(volume);
    _setThumbPosition(elements.thumb, pos, faderHeight);

    // Keep unity tick in sync — reposition when fader height changes
    // (e.g. entering/exiting SOF mode changes strip layout)
    if (elements._lastHeight !== faderHeight) {
      elements._lastHeight = faderHeight;
      var tick = elements.fader.querySelector('.fader__unity-tick');
      if (tick) _positionUnityTick(elements.fader, tick);
    }
  }

  // Safety: clean up any stale touches older than 10 seconds
  function _cleanStaleTouches() {
    var now = Date.now();
    for (var pid in _activeTouches) {
      if (_activeTouches.hasOwnProperty(pid)) {
        var touch = _activeTouches[pid];
        if (touch._startTime && (now - touch._startTime) > 10000) {
          if (touch.thumbEl) touch.thumbEl.classList.remove('active');
          if (touch.stripEl) touch.stripEl.classList.remove('channel-strip--touched');
          delete _activeTouches[pid];
        }
      }
    }
  }

  // Promote a pending touch to fader mode (touch-anywhere vertical gesture)
  function _promotePendingToFader(touch, e) {
    var slotIndex = touch._slotIndex;
    var el = _faderEls[slotIndex];
    if (!el) { touch.mode = 'dead'; return; }

    var currentPos = Utils.volToPosition(touch._currentVol);
    var touchPos = _yToPosition(e.clientY, touch._rect, touch._faderHeight);

    var stripEl = el.fader.closest('.channel-strip');
    if (stripEl) stripEl.classList.add('channel-strip--touched');

    // H+Nav selection
    if (!touch._isSend && Settings.get('followSelection') === 'navigate') {
      if (_hasActiveFaderTouch()) {
        Comms.selectTrack(touch._trackIndex);
      } else {
        Comms.isolateTrack(touch._trackIndex);
      }
    }

    touch.mode = 'fader';
    touch.slotIndex = slotIndex;
    touch.trackIndex = touch._trackIndex;
    touch.isSend = touch._isSend;
    touch.sendIndex = touch._sendIndex;
    touch.sourceTrackIndex = touch._sourceTrackIndex;
    touch.offset = touchPos - currentPos;
    touch.rect = touch._rect;
    touch.faderHeight = touch._faderHeight;
    touch.thumbEl = el.thumb;
    touch.dbReadoutEl = el.dbReadoutEl;
    touch.lastTouchPos = touchPos;
    touch.currentPos = currentPos;
    touch.stripEl = stripEl;
    touch.origVol = touch._isSend ? null : touch._currentVol;

    if (!touch.isSend) {
      var initVol = Utils.positionToVol(currentPos);
      Comms.setTrackVolume(touch.trackIndex, initVol);
      _lastSentVol[touch.trackIndex] = initVol;
      _startKeepAlive();
    }

    el.thumb.classList.add('active');
  }

  function _onPointerDown(e, slotIndex) {
    e.preventDefault();
    e.stopPropagation();

    _cleanStaleTouches();

    var state = State.get();
    var isSendSlot = state.sofActive && slotIndex > 0;
    var trackIndex = state.visibleSlots[slotIndex];

    // For send slots, we don't need a valid trackIndex in visibleSlots
    // (they are null placeholders — volume comes from SOF.getSendDataForSlot)
    if (!isSendSlot && (trackIndex === null || trackIndex === undefined)) return;

    var el = _faderEls[slotIndex];
    if (!el) return;

    var faderHeight = el.fader.offsetHeight;
    var rect = el.fader.getBoundingClientRect();

    // Determine current volume for proximity check
    var currentVol = 0;
    var sendIndex = null;
    var sourceTrackIndex = null;

    if (isSendSlot) {
      sendIndex = SOF.getSendIndexForSlot(slotIndex);
      if (sendIndex === null) return;
      sourceTrackIndex = state.sofTrackIndex;
      var sendData = SOF.getSendDataForSlot(slotIndex);
      currentVol = sendData ? sendData.volume : 0;
    } else {
      var trackData = state.tracks[trackIndex];
      currentVol = trackData ? trackData.volume : 0;
    }

    // Phase 13: Proximity check — only engage fader drag if touch is near the cap
    var currentPos = Utils.volToPosition(currentVol);
    var travel = faderHeight - PADDING * 2 - THUMB_HEIGHT;
    var thumbCenterY = rect.top + PADDING + travel * (1 - currentPos) + THUMB_HEIGHT / 2;
    var threshold = THUMB_HEIGHT / 2 + PROXIMITY_PX;
    var withinProximity = Math.abs(e.clientY - thumbCenterY) <= threshold;

    if (!withinProximity) {
      var touchAnywhere = Settings.get('faderTouchAnywhere');
      // Outside proximity — enter pending gesture state to distinguish scroll vs fader
      if (_hasActiveFaderTouch() && !touchAnywhere) return;
      var canSwipe = state.sofActive || state.currentBankMode === 'sequential' ||
        (state.currentBankMode === 'custom' && (Banking.canBankLeft() || Banking.canBankRight()));
      if (canSwipe || touchAnywhere) {
        e.target.setPointerCapture(e.pointerId);
        _activeTouches[e.pointerId] = {
          mode: 'pending',
          _startTime: Date.now(),
          startX: e.clientX,
          startY: e.clientY,
          lastNudgeX: e.clientX,
          touchAnywhere: touchAnywhere,  // resolve vertical to fader instead of dead
          // Pre-store fader context for deferred activation
          _slotIndex: slotIndex,
          _trackIndex: trackIndex,
          _isSend: isSendSlot,
          _sendIndex: sendIndex,
          _sourceTrackIndex: sourceTrackIndex,
          _currentVol: currentVol,
          _rect: rect,
          _faderHeight: faderHeight
        };
      }
      return;
    }

    // Within proximity: normal fader drag
    e.target.setPointerCapture(e.pointerId);

    // Check for double-tap to reset to 0dB
    var now = Date.now();
    if (_lastTapTime[slotIndex] && (now - _lastTapTime[slotIndex]) < DOUBLE_TAP_MS) {
      _lastTapTime[slotIndex] = 0;
      if (isSendSlot) {
        Comms.setSendVolume(sourceTrackIndex, sendIndex, 1.0);
      } else {
        Comms.setTrackVolume(trackIndex, 1.0);
      }
      _setThumbPosition(el.thumb, Utils.volToPosition(1.0), faderHeight);
      if (el.dbReadoutEl) el.dbReadoutEl.textContent = Utils.volToDb(1.0);
      // Set cooldown so poll doesn't immediately overwrite
      _doubleTapCooldown[slotIndex] = Date.now();
      return;
    }
    _lastTapTime[slotIndex] = now;

    var touchPos = _yToPosition(e.clientY, rect, faderHeight);
    var offset = touchPos - currentPos;

    // Add touch highlight to channel strip
    var stripEl = el.fader.closest('.channel-strip');
    if (stripEl) stripEl.classList.add('channel-strip--touched');

    // In H+Nav mode, update Reaper's track selection to match touched faders.
    // First touch: isolate (deselect all, select this one).
    // Additional simultaneous touch: add to selection.
    if (!isSendSlot && Settings.get('followSelection') === 'navigate') {
      if (_hasActiveFaderTouch()) {
        Comms.selectTrack(trackIndex);
      } else {
        Comms.isolateTrack(trackIndex);
      }
    }

    // Store original volume for predictive meter offset
    var origVol = isSendSlot ? null : (trackData ? trackData.volume : null);

    _activeTouches[e.pointerId] = {
      mode: 'fader',
      _startTime: Date.now(),
      slotIndex: slotIndex,
      trackIndex: trackIndex,
      isSend: isSendSlot,
      sendIndex: sendIndex,
      sourceTrackIndex: sourceTrackIndex,
      offset: offset,
      rect: rect,
      faderHeight: faderHeight,
      thumbEl: el.thumb,
      dbReadoutEl: el.dbReadoutEl,
      lastTouchPos: touchPos,
      currentPos: currentPos,
      stripEl: stripEl,
      origVol: origVol
    };

    // Immediate volume SET signals touch-start to Reaper (prevents automation fight in Touch mode)
    if (!isSendSlot) {
      var initVol = Utils.positionToVol(currentPos);
      Comms.setTrackVolume(trackIndex, initVol);
      _lastSentVol[trackIndex] = initVol;
      _startKeepAlive();
    }

    el.thumb.classList.add('active');
  }

  function _onPointerMove(e, slotIndex) {
    var touch = _activeTouches[e.pointerId];
    if (!touch) return;
    e.preventDefault();
    e.stopPropagation();

    // Phase 13: Handle pending (gesture detection) and scroll modes
    if (touch.mode === 'pending') {
      var dx = e.clientX - touch.startX;
      var dy = e.clientY - touch.startY;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        touch.mode = 'scroll';
      } else if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        if (touch.touchAnywhere) {
          // Touch-anywhere: vertical gesture activates fader drag (relative grab)
          _promotePendingToFader(touch, e);
        } else {
          touch.mode = 'dead';
        }
      }
      return;
    }

    if (touch.mode === 'scroll') {
      var scrollAccum = e.clientX - touch.lastNudgeX;
      // Drag right → nudge left (earlier tracks), drag left → nudge right (later tracks)
      var sofActive = State.get().sofActive;
      if (scrollAccum >= NUDGE_STEP_PX) {
        sofActive ? SOF.nudgeLeft() : Banking.nudgeLeft();
        touch.lastNudgeX += NUDGE_STEP_PX;
      } else if (scrollAccum <= -NUDGE_STEP_PX) {
        sofActive ? SOF.nudgeRight() : Banking.nudgeRight();
        touch.lastNudgeX -= NUDGE_STEP_PX;
      }
      return;
    }

    if (touch.mode === 'dead') return;

    // mode === 'fader': normal fader drag
    var adjustedPos;

    // Phase 8: Fine mode uses relative delta; normal uses absolute+offset (no-jump)
    if (Settings.get('fineMode')) {
      // Use unclamped position for delta so dragging beyond fader bounds still registers
      var rawPos = _yToPositionRaw(e.clientY, touch.rect, touch.faderHeight);
      var sensitivity = Settings.get('fineSensitivity');
      touch.currentPos += (rawPos - touch.lastTouchPos) * sensitivity;
      touch.currentPos = Math.max(0, Math.min(1, touch.currentPos));
      adjustedPos = touch.currentPos;
      touch.lastTouchPos = rawPos;
    } else {
      // Use unclamped position so dragging beyond fader bounds still tracks
      var touchPos = _yToPositionRaw(e.clientY, touch.rect, touch.faderHeight);
      adjustedPos = touchPos - touch.offset;
      adjustedPos = Math.max(0, Math.min(1, adjustedPos));
      touch.currentPos = adjustedPos;
      touch.lastTouchPos = touchPos;
    }

    var vol = Utils.positionToVol(adjustedPos);

    // Phase 1: Immediately update thumb and dB readout — no waiting for Reaper
    _setThumbPosition(touch.thumbEl, adjustedPos, touch.faderHeight);
    if (touch.dbReadoutEl) {
      touch.dbReadoutEl.textContent = Utils.volToDb(vol);
    }

    // Predictive meter: estimate meter change from fader movement
    if (!touch.isSend && touch.origVol != null) {
      ChannelStrip.applyMeterOffset(touch.trackIndex, touch.origVol, vol);
    }

    // Coalesce: store latest volume, flush once per rAF
    if (touch.isSend) {
      _pendingSendVolumes[touch.sourceTrackIndex + ':' + touch.sendIndex] = vol;
    } else {
      _pendingVolumes[touch.trackIndex] = vol;
    }
    _scheduleFlush();
  }

  function _onPointerUp(e, slotIndex) {
    var touch = _activeTouches[e.pointerId];
    if (!touch) return;

    if (touch.mode === 'fader') {
      if (touch.isSend) {
        // Send fader release
        var sendKey = touch.sourceTrackIndex + ':' + touch.sendIndex;
        if (_pendingSendVolumes.hasOwnProperty(sendKey)) {
          Comms.setSendVolume(touch.sourceTrackIndex, touch.sendIndex, _pendingSendVolumes[sendKey], true);
          delete _pendingSendVolumes[sendKey];
        } else {
          var sendVol = Utils.positionToVol(touch.currentPos);
          Comms.setSendVolume(touch.sourceTrackIndex, touch.sendIndex, sendVol, true);
        }
      } else {
        // Normal track fader release
        if (_pendingVolumes.hasOwnProperty(touch.trackIndex)) {
          Comms.setTrackVolume(touch.trackIndex, _pendingVolumes[touch.trackIndex], true);
          delete _pendingVolumes[touch.trackIndex];
        } else {
          var vol = Utils.positionToVol(touch.currentPos);
          Comms.setTrackVolume(touch.trackIndex, vol, true);
        }
      }

      var el = _faderEls[touch.slotIndex];
      if (el) el.thumb.classList.remove('active');

      // Clear predictive meter offset — real meter data will take over
      if (!touch.isSend) {
        ChannelStrip.clearMeterOffset(touch.trackIndex);
      }

      // Read mode snap-back: after release, let Reaper reassert the automated value
      // (only for normal tracks, not sends)
      if (!touch.isSend) {
        var trackData = State.get().tracks[touch.trackIndex];
        if (trackData && trackData.autoMode === 1) {
          (function(slotIdx, trkIdx) {
            setTimeout(function() {
              var data = State.get().tracks[trkIdx];
              if (data && !Fader.isSlotActive(slotIdx)) {
                var elRef = _faderEls[slotIdx];
                if (elRef) {
                  var pos = Utils.volToPosition(data.volume);
                  _setThumbPosition(elRef.thumb, pos, elRef.fader.offsetHeight);
                  if (elRef.dbReadoutEl) elRef.dbReadoutEl.textContent = Utils.volToDb(data.volume);
                }
              }
            }, 150);
          })(touch.slotIndex, touch.trackIndex);
        }
      }

      // Remove touch highlight from channel strip
      if (touch.stripEl) touch.stripEl.classList.remove('channel-strip--touched');

      // Clean up keepalive for non-send faders
      if (!touch.isSend) {
        delete _lastSentVol[touch.trackIndex];
      }
    }
    // pending / scroll / dead: no volume flush needed

    // Delete touch BEFORE checking idle so _stopKeepAliveIfIdle sees accurate state
    delete _activeTouches[e.pointerId];

    // Check if keepalive should stop (after removing this touch)
    if (touch.mode === 'fader' && !touch.isSend) {
      _stopKeepAliveIfIdle();
    }
  }

  function _scheduleFlush() {
    if (_flushScheduled) return;
    _flushScheduled = true;
    requestAnimationFrame(_flush);
  }

  function _flush() {
    _flushScheduled = false;
    for (var trackIdx in _pendingVolumes) {
      if (_pendingVolumes.hasOwnProperty(trackIdx)) {
        var vol = _pendingVolumes[trackIdx];
        Comms.setTrackVolume(parseInt(trackIdx), vol);
        _lastSentVol[parseInt(trackIdx)] = vol;
      }
    }
    _pendingVolumes = {};

    for (var sendKey in _pendingSendVolumes) {
      if (_pendingSendVolumes.hasOwnProperty(sendKey)) {
        var parts = sendKey.split(':');
        Comms.setSendVolume(parseInt(parts[0]), parseInt(parts[1]), _pendingSendVolumes[sendKey]);
      }
    }
    _pendingSendVolumes = {};
  }

  // Check if ANY fader is actively being touched (for banking lock)
  function _hasActiveFaderTouch() {
    for (var pid in _activeTouches) {
      if (_activeTouches.hasOwnProperty(pid) && _activeTouches[pid].mode === 'fader') {
        return true;
      }
    }
    return false;
  }

  // Check if a given slot has an active touch (prevents polling from overwriting local position)
  function isSlotActive(slotIndex) {
    // Check double-tap cooldown
    if (_doubleTapCooldown[slotIndex] &&
        (Date.now() - _doubleTapCooldown[slotIndex]) < DOUBLE_TAP_COOLDOWN_MS) {
      return true;
    }
    delete _doubleTapCooldown[slotIndex];

    for (var pid in _activeTouches) {
      if (_activeTouches.hasOwnProperty(pid) && _activeTouches[pid].slotIndex === slotIndex) {
        return true;
      }
    }
    return false;
  }

  // --- Touch keepalive: re-send current volume on every rAF frame ---
  // rAF fires at ~60fps (16ms), ensuring Reaper always has fresh SET commands
  // to maintain "touched" state in Touch automation mode.

  function _keepAliveLoop() {
    if (!_keepAliveRunning) return;
    for (var tIdx in _lastSentVol) {
      if (_lastSentVol.hasOwnProperty(tIdx)) {
        Comms.setTrackVolume(parseInt(tIdx), _lastSentVol[tIdx]);
      }
    }
    requestAnimationFrame(_keepAliveLoop);
  }

  function _startKeepAlive() {
    if (_keepAliveRunning) return;
    _keepAliveRunning = true;
    requestAnimationFrame(_keepAliveLoop);
  }

  function _stopKeepAliveIfIdle() {
    // Check if any active non-send fader touches remain
    for (var pid in _activeTouches) {
      if (_activeTouches.hasOwnProperty(pid)) {
        var t = _activeTouches[pid];
        if (t.mode === 'fader' && !t.isSend) return;
      }
    }
    // No active non-send touches — stop keepalive
    _keepAliveRunning = false;
    _lastSentVol = {};
  }

  // Recalculate unity ticks and thumb positions after layout changes
  function refreshLayout() {
    for (var i = 0; i < _faderEls.length; i++) {
      var el = _faderEls[i];
      if (!el || !el.fader) continue;
      // Reposition unity tick
      var tick = el.fader.querySelector('.fader__unity-tick');
      if (tick) _positionUnityTick(el.fader, tick);
    }
  }

  return {
    create: create,
    updatePosition: updatePosition,
    isSlotActive: isSlotActive,
    hasActiveFaderTouch: _hasActiveFaderTouch,
    refreshLayout: refreshLayout
  };
})();
