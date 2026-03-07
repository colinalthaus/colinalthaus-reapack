// Application bootstrap: builds DOM, subscribes to state, initializes all modules
// Phase 8:  FINE mode toggle button in bank bar
// Phase 11: Custom bank buttons in second toolbar row
// Phase 12: Bigger navigation buttons + taller toolbar

(function() {
  'use strict';

  var _bankBarLabel = null;
  var _bankBarBtns = {};
  var _bankDropdown = null;
  var _fineModeBtn = null;
  var _muteLockBtn = null;
  var _soloClearBtn = null;
  var _globalAutoBtn = null;
  var _statusDot = null;
  var _bankButtonsBar = null;
  var _lastTrackCount = 0;
  var _autoModeDropdown = null;
  var _stripContainer = null;
  var _gearBtn = null;
  var _editBankBtn = null;
  var _transportGroup = null;    // Transport button group in top bar
  var _transportPlayBtn = null;
  var _transportPauseBtn = null;
  var _transportRecBtn = null;
  var _currentStripCount = 0;   // How many strip DOM elements currently exist
  var _followNavLastIdx = -1;    // Last track index navigated to (dedup)
  var _lastSofSendCnt = -1;     // Track send count changes during SOF
  var _selectionPollRunning = false; // Whether fast selection poll is active
  var _lastVisibleTrackCount = 0;   // Visible tracks (excluding collapsed children)

  var _bankScrollAreaEl = null;

  var _BOTTOM_BAR_HEIGHTS = { compact: '38px', normal: '48px', tall: '60px' };

  document.addEventListener('DOMContentLoaded', function() {
    var appContainer = document.getElementById('app');

    // Build toolbar rows and strip content in grid order
    _buildBankBar(appContainer);      // row 1: main nav

    // Build channel strip container (row 2)
    _stripContainer = document.createElement('div');
    _stripContainer.className = 'channel-strip-container';
    appContainer.appendChild(_stripContainer);

    _buildBankButtonsBar(appContainer); // row 3: custom banks bar (now at bottom)

    // Create channel strips based on setting
    var stripCount = Banking.getStripCount();
    document.documentElement.style.setProperty('--strip-count', stripCount);
    _currentStripCount = stripCount;
    for (var i = 0; i < stripCount; i++) {
      ChannelStrip.create(i, _stripContainer);
    }

    // Apply initial bottom bar height from setting
    var initBarHeight = _BOTTOM_BAR_HEIGHTS[Settings.get('bottomBarHeight')] || '48px';
    document.documentElement.style.setProperty('--custom-bar-height', initBarHeight);

    // Create bank manager overlay (hidden initially)
    BankManager.createOverlay(appContainer);

    // Build custom bank dropdown (hidden initially, accessed via BANKS button)
    _buildBankDropdown(appContainer);

    // Subscribe to state changes for rendering
    State.subscribe(function(state) {
      if (state.trackCount !== _lastTrackCount) {
        _lastTrackCount = state.trackCount;
        if (!state.sofActive) Banking.recalc();
      }

      // SOF: detect send count changes on source track
      if (state.sofActive && state.sofTrackIndex !== null) {
        var sofTrack = state.tracks[state.sofTrackIndex];
        var sofSendCnt = sofTrack ? (sofTrack.sendCnt || 0) : 0;
        if (sofSendCnt !== _lastSofSendCnt) {
          _lastSofSendCnt = sofSendCnt;
          SOF.refreshSendPolling();
        }
      } else {
        _lastSofSendCnt = -1;
      }

      // Manage fast selection poll: needed when navigate mode OR SOF+sofFollowSelection
      var needFastPoll = (Settings.get('followSelection') === 'navigate' && !state.sofActive) ||
                         (state.sofActive && Settings.get('sofFollowSelection'));
      if (needFastPoll && !_selectionPollRunning) {
        _selectionPollRunning = true;
        Comms.startSelectionPoll();
      } else if (!needFastPoll && _selectionPollRunning) {
        _selectionPollRunning = false;
        Comms.stopSelectionPoll();
      }

      _renderBankBar(state);
      _renderBankButtonsBar(state);
      _renderStrips(state);

      // Follow Reaper selection — navigate immediately (poll is the throttle)
      if (Settings.get('followSelection') === 'navigate' && !state.sofActive) {
        for (var navIdx in state.tracks) {
          if (state.tracks.hasOwnProperty(navIdx)) {
            if (state.tracks[navIdx].flags & Utils.FLAGS.SELECTED) {
              var selIdx = parseInt(navIdx);
              if (selIdx !== _followNavLastIdx) {
                _followNavLastIdx = selIdx;
                Banking.navigateToTrack(selIdx);
              }
              break;
            }
          }
        }
      }

      // SOF follows selection
      if (state.sofActive && Settings.get('sofFollowSelection')) {
        for (var tIdx in state.tracks) {
          if (state.tracks.hasOwnProperty(tIdx)) {
            if (state.tracks[tIdx].flags & Utils.FLAGS.SELECTED) {
              SOF.followSelection(parseInt(tIdx));
              break;
            }
          }
        }
      }

      // TCP mirror: sync Reaper's I_FOLDERCOMPACT into local collapsedFolders
      if (Settings.get('mirrorTcpFolders')) {
        var compact = state.trackFolderCompact;
        var collapsed = state.collapsedFolders;
        var tcpChanged = false;
        var now = Date.now();
        for (var tcpIdx in compact) {
          if (compact.hasOwnProperty(tcpIdx)) {
            // Skip tracks within grace period after local toggle
            var grace = State.getFolderToggleGrace(tcpIdx);
            if (grace && now - grace < 1000) continue;
            if (grace) State.clearFolderToggleGrace(tcpIdx);
            var isCompact = compact[tcpIdx] > 0;
            var isCollapsed = !!collapsed[tcpIdx];
            if (isCompact !== isCollapsed) {
              if (isCompact) {
                collapsed[tcpIdx] = true;
              } else {
                delete collapsed[tcpIdx];
              }
              tcpChanged = true;
            }
          }
        }
        if (tcpChanged) {
          Banking.recalc(true);
        }
      }

      if (state.bankManagerOpen) {
        BankManager.refresh();
      }
    });

    // Subscribe to settings changes
    Settings.subscribe(function(key, value) {
      if (key === 'fineMode' && _fineModeBtn) {
        _fineModeBtn.classList.toggle('active', value);
      }
      if (key === 'muteLock' && _muteLockBtn) {
        _muteLockBtn.classList.toggle('active', value);
      }
      if (key === 'stripCount') {
        // Preserve non-empty banks: freeze their current size so slots aren't lost
        var banks = State.get().customBanks;
        var changed = false;
        var updated = banks.slice();
        for (var bi = 0; bi < updated.length; bi++) {
          var b = updated[bi];
          if (b.size) continue; // already has explicit size
          var hasAssignment = false;
          var guids = b.trackGuids || [];
          var indices = b.trackIndices || [];
          for (var si = 0; si < Math.max(guids.length, indices.length); si++) {
            if ((guids[si] != null) || (indices[si] != null)) { hasAssignment = true; break; }
          }
          if (hasAssignment) {
            updated[bi] = Object.assign({}, b, { size: b.trackIndices.length });
            changed = true;
          }
        }
        if (changed) {
          State.update({ customBanks: updated });
          Comms.saveCustomBanks(updated);
        }
        _rebuildStrips();
      }
      if (key === 'bottomBarHeight') {
        var h = _BOTTOM_BAR_HEIGHTS[value] || '48px';
        document.documentElement.style.setProperty('--custom-bar-height', h);
        _refreshFaderLayout();
      }
      if (key === 'trackNameTop') {
        ChannelStrip.applyNamePosition(value);
        _refreshFaderLayout();
      }
      if (key === 'showRIButtons') {
        ChannelStrip.applyRIButtons(value);
        _refreshFaderLayout();
      }
      if (key === 'showTransport') {
        if (_transportGroup) {
          _transportGroup.style.display = value ? '' : 'none';
        }
        if (value) {
          Comms.startTransportPoll();
        } else {
          Comms.stopTransportPoll();
        }
      }
      if (key === 'showMeters') {
        if (value) {
          ChannelStrip.startMeterPoll();
        } else {
          ChannelStrip.stopMeterPoll();
        }
      }
      if (key === 'showTrackNumbers') {
        ChannelStrip.invalidateAll();
      }
      if (key === 'mirrorTcpFolders') {
        if (value) {
          Comms.startFolderCompactPoll();
        } else {
          Comms.stopFolderCompactPoll();
        }
      }
      if (key === 'darkMode') {
        document.documentElement.classList.toggle('dark-mode', value);
      }
    });

    // Subscribe to transport state changes
    Comms.onTransportChange(function(ts) {
      _updateTransportButtons(ts);
    });

    // Subscribe to connection status changes for the status dot
    Comms.onStatusChange(function(online) {
      if (_statusDot) {
        _statusDot.classList.toggle('online', online);
        _statusDot.classList.toggle('offline', !online);
        _statusDot.title = online ? 'Connected' : 'Offline';
      }
      if (_stripContainer) {
        _stripContainer.classList.toggle('disconnected', !online);
      }
    });

    // Start transport poll if setting is on
    if (Settings.get('showTransport')) {
      Comms.startTransportPoll();
    }

    // Apply dark mode if setting is on
    if (Settings.get('darkMode')) {
      document.documentElement.classList.add('dark-mode');
    }

    // Start MCP collapse mirror if setting is on
    if (Settings.get('mirrorTcpFolders')) {
      Comms.startFolderCompactPoll();
    }

    // Initialize communication with Reaper
    Comms.init();

    // Start lightweight meter indicator poll if enabled
    if (Settings.get('showMeters')) {
      ChannelStrip.startMeterPoll();
    }

    // Initialize banking
    Banking.init();

    // Prevent iOS Safari bounce/zoom
    document.addEventListener('touchmove', function(e) {
      if (e.target.closest) {
        if (e.target.closest('.bm-track-list') ||
            e.target.closest('.bm-bank-list') ||
            e.target.closest('.bm-general') ||
            e.target.closest('.bank-dropdown') ||
            e.target.closest('.bank-buttons-bar') ||
            e.target.closest('.scroll-touch-zone')) {
          return;
        }
      }
      e.preventDefault();
    }, { passive: false });

    // Prevent pinch-to-zoom (iOS 10+ ignores user-scalable=no)
    document.addEventListener('touchstart', function(e) {
      if (e.touches.length > 1) {
        e.preventDefault();
      }
    }, { passive: false });

    // Prevent double-tap zoom on iOS (400ms window catches accidental rapid taps)
    var lastTouchEnd = 0;
    document.addEventListener('touchend', function(e) {
      var now = Date.now();
      if (now - lastTouchEnd <= 400) {
        e.preventDefault();
      }
      lastTouchEnd = now;
    }, { passive: false });
  });

  // --- Main Bank Bar (Phase 12: bigger buttons) ---

  function _buildBankBar(containerEl) {
    var bar = document.createElement('div');
    bar.className = 'bank-bar';

    // Transport controls (far left, hidden unless showTransport setting)
    _transportGroup = document.createElement('div');
    _transportGroup.className = 'bank-bar__transport';
    _transportGroup.style.display = Settings.get('showTransport') ? '' : 'none';

    var stopBtn = document.createElement('button');
    stopBtn.className = 'bank-bar__transport-btn bank-bar__transport-btn--stop';
    stopBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" fill="currentColor" rx="1"/></svg>';
    stopBtn.title = 'Stop';
    stopBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); Comms.stop(); });
    _transportGroup.appendChild(stopBtn);

    _transportPlayBtn = document.createElement('button');
    _transportPlayBtn.className = 'bank-bar__transport-btn bank-bar__transport-btn--play';
    _transportPlayBtn.innerHTML = '<svg width="11" height="12" viewBox="0 0 11 12"><path d="M1 1l9 5-9 5z" fill="currentColor"/></svg>';
    _transportPlayBtn.title = 'Play';
    _transportPlayBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); Comms.play(); });
    _transportGroup.appendChild(_transportPlayBtn);

    _transportPauseBtn = document.createElement('button');
    _transportPauseBtn.className = 'bank-bar__transport-btn bank-bar__transport-btn--pause';
    _transportPauseBtn.title = 'Pause';
    // Two CSS bars matching the weight of ■ ▶ ●
    var pauseBarL = document.createElement('span');
    pauseBarL.className = 'bank-bar__pause-bar';
    var pauseBarR = document.createElement('span');
    pauseBarR.className = 'bank-bar__pause-bar';
    _transportPauseBtn.appendChild(pauseBarL);
    _transportPauseBtn.appendChild(pauseBarR);
    _transportPauseBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); Comms.pause(); });
    _transportGroup.appendChild(_transportPauseBtn);

    _transportRecBtn = document.createElement('button');
    _transportRecBtn.className = 'bank-bar__transport-btn bank-bar__transport-btn--rec';
    _transportRecBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="currentColor"/></svg>';
    _transportRecBtn.title = 'Record';
    _transportRecBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); Comms.toggleRecord(); });
    _transportGroup.appendChild(_transportRecBtn);

    bar.appendChild(_transportGroup);

    // Global auto mode button (top-left) — two-line: icon + mode label
    _globalAutoBtn = document.createElement('button');
    _globalAutoBtn.className = 'bank-bar__auto-btn';
    _globalAutoBtn.title = 'Global automation override';
    var autoIcon = document.createElement('span');
    autoIcon.className = 'bank-bar__auto-icon';
    autoIcon.textContent = 'AUTO';
    _globalAutoBtn.appendChild(autoIcon);
    var autoLabel = document.createElement('span');
    autoLabel.className = 'bank-bar__auto-label';
    autoLabel.textContent = 'NONE';
    _globalAutoBtn.appendChild(autoLabel);
    _globalAutoBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      _toggleAutoModeDropdown(_globalAutoBtn);
    });
    bar.appendChild(_globalAutoBtn);

    // Center label (tappable → opens dropdown)
    _bankBarLabel = document.createElement('div');
    _bankBarLabel.className = 'bank-bar__label';
    _bankBarLabel.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      _toggleBankDropdown();
    });
    _bankBarLabel.textContent = 'Connecting...';
    bar.appendChild(_bankBarLabel);

    // Solo clear button — left of FINE so layout shift doesn't move other buttons
    // Uses visibility:hidden (not display:none) to avoid layout shift
    _soloClearBtn = document.createElement('button');
    _soloClearBtn.className = 'bank-bar__solo-clear-btn';
    _soloClearBtn.textContent = 'CLR SOLO';
    _soloClearBtn.title = 'Clear all solos';
    _soloClearBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      Comms.clearAllSolo();
    });
    bar.appendChild(_soloClearBtn);

    // EDIT button — visible only when a custom bank is active
    _editBankBtn = document.createElement('button');
    _editBankBtn.className = 'bank-bar__edit-btn';
    _editBankBtn.textContent = 'EDIT BANK';
    _editBankBtn.title = 'Edit current custom bank';
    _editBankBtn.style.display = 'none';
    _editBankBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      BankManager.open('banks', State.get().currentCustomBankId);
    });
    bar.appendChild(_editBankBtn);

    // FINE mode toggle button
    _fineModeBtn = document.createElement('button');
    _fineModeBtn.className = 'bank-bar__fine-btn';
    _fineModeBtn.textContent = 'FINE';
    _fineModeBtn.title = 'Toggle fine fader mode (4x slower)';
    _fineModeBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      Settings.toggle('fineMode');
    });
    bar.appendChild(_fineModeBtn);

    // Mute lock button
    _muteLockBtn = document.createElement('button');
    _muteLockBtn.className = 'bank-bar__mute-lock-btn';
    _muteLockBtn.textContent = 'MUTE LOCK';
    _muteLockBtn.title = 'Lock/unlock mute buttons';
    _muteLockBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      Settings.toggle('muteLock');
    });
    bar.appendChild(_muteLockBtn);

    // Gear button → settings overlay
    _gearBtn = document.createElement('button');
    _gearBtn.className = 'bank-bar__gear-btn';
    _gearBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="shape-rendering:geometricPrecision"><g transform="rotate(22.5 12 12)"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></g></svg>';
    _gearBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      BankManager.open();
    });
    bar.appendChild(_gearBtn);

    // Connection status dot (far right)
    _statusDot = document.createElement('div');
    _statusDot.className = 'bank-bar__status-dot';
    _statusDot.title = 'Offline';
    bar.appendChild(_statusDot);

    containerEl.appendChild(bar);
  }

  var _scrollDragActive = false;

  function _buildScrollTouchZone(zone) {
    var dragPointerId = null;
    var zoneRect = null;

    // Get thumb width as fraction of zone (same formula as _renderBankButtonsBar)
    function _thumbFraction() {
      var state = State.get();
      var stripCount = Banking.getStripCount();
      var total;
      if (state.sofActive) {
        var sofTrack = state.tracks[state.sofTrackIndex];
        var sofSendCnt = sofTrack ? (sofTrack.sendCnt || 0) : 0;
        total = sofSendCnt;
      } else if (state.currentBankMode === 'sequential') {
        total = _lastVisibleTrackCount || state.trackCount;
      } else {
        total = Banking.getEffectiveStripCount();
      }
      if (total <= stripCount) return 1;
      return Math.max(0.05, Math.min(0.80, stripCount / total));
    }

    // Map finger X to scroll fraction (0–1), accounting for thumb width.
    // Drag range = zone minus thumb, like a real scrollbar track.
    function _xToFraction(clientX) {
      var thumbW = _thumbFraction() * zoneRect.width;
      var halfThumb = thumbW / 2;
      var pad = 12; // extra px inset so edges are easy to reach
      var left = zoneRect.left + halfThumb + pad;
      var usable = zoneRect.width - thumbW - pad * 2;
      if (usable <= 0) return 0;
      return Math.max(0, Math.min(1, (clientX - left) / usable));
    }

    function _applyScroll(clientX) {
      var frac = _xToFraction(clientX);
      var state = State.get();
      if (state.sofActive) {
        SOF.scrollToFraction(frac);
      } else {
        var maxOffset = Banking.getMaxOffset();
        if (maxOffset <= 0) return;
        Banking.scrollToOffset(Math.round(frac * maxOffset));
      }
    }

    zone.addEventListener('pointerdown', function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (Fader.hasActiveFaderTouch()) return;
      e.preventDefault();
      dragPointerId = e.pointerId;
      _scrollDragActive = true;
      zoneRect = zone.getBoundingClientRect();
      _applyScroll(e.clientX);
      zone.setPointerCapture(e.pointerId);
    });

    zone.addEventListener('pointermove', function(e) {
      if (e.pointerId !== dragPointerId) return;
      _applyScroll(e.clientX);
    });

    zone.addEventListener('pointerup', function(e) {
      if (e.pointerId === dragPointerId) {
        dragPointerId = null;
        _scrollDragActive = false;
      }
    });

    zone.addEventListener('pointercancel', function(e) {
      if (e.pointerId === dragPointerId) {
        dragPointerId = null;
        _scrollDragActive = false;
      }
    });

    zone.addEventListener('lostpointercapture', function(e) {
      if (e.pointerId === dragPointerId) {
        dragPointerId = null;
        _scrollDragActive = false;
      }
    });
  }

  // Phase 11: Second toolbar row — custom bank quick-switch buttons
  var _scrollTouchZoneEl = null;

  function _buildBankButtonsBar(containerEl) {
    _bankButtonsBar = document.createElement('div');
    _bankButtonsBar.className = 'bank-buttons-bar';
    containerEl.appendChild(_bankButtonsBar);

    // Build scroll touch zone once — re-appended after each render
    _scrollTouchZoneEl = document.createElement('div');
    _scrollTouchZoneEl.className = 'scroll-touch-zone';
    _buildScrollTouchZone(_scrollTouchZoneEl);
  }

  // Lightweight scroll thumb update (no DOM rebuild) for use during drag
  function _updateScrollThumb(state) {
    var thumb = _bankButtonsBar.querySelector('.bank-scroll-thumb');
    if (!thumb) return;
    var stripCount = Banking.getStripCount();
    var isSof = state.sofActive;
    var isSeq = state.currentBankMode === 'sequential';

    if (isSof) {
      var sofTrack = state.tracks[state.sofTrackIndex];
      var sofSendCnt = sofTrack ? (sofTrack.sendCnt || 0) : 0;
      var sendSlots = stripCount - 1;
      if (sofSendCnt > sendSlots) {
        var sofThumbW = Math.max(5, Math.min(80, (sendSlots / sofSendCnt) * 100));
        var sofFrac = state.sofSendOffset / Math.max(1, sofSendCnt - sendSlots);
        thumb.style.width = sofThumbW + '%';
        thumb.style.left = (sofFrac * (100 - sofThumbW)) + '%';
      }
    } else if (isSeq) {
      var trackCount = _lastVisibleTrackCount || state.trackCount;
      if (trackCount > stripCount) {
        var thumbW = Math.max(5, Math.min(80, (stripCount / trackCount) * 100));
        var frac = state.sequentialBankOffset / Math.max(1, trackCount - stripCount);
        thumb.style.width = thumbW + '%';
        thumb.style.left = (frac * (100 - thumbW)) + '%';
      }
    } else {
      var customTotal = Banking.getEffectiveStripCount();
      if (customTotal > stripCount) {
        var cThumbW = Math.max(5, Math.min(80, (stripCount / customTotal) * 100));
        var cMaxOff = customTotal - stripCount;
        var cFrac = (state.customBankOffset || 0) / Math.max(1, cMaxOff);
        thumb.style.width = cThumbW + '%';
        thumb.style.left = (cFrac * (100 - cThumbW)) + '%';
      }
    }
  }

  function _renderBankButtonsBar(state) {
    if (!_bankButtonsBar) return;
    // Don't destroy/recreate DOM while scroll touch zone is being dragged —
    // just update the scroll thumb position in-place
    if (_scrollDragActive) {
      _updateScrollThumb(state);
      // Update nav button disabled states without full DOM rebuild
      var navBtns = _bankButtonsBar.querySelectorAll('.bank-buttons-bar__nav-btn');
      if (navBtns.length === 4) {
        // Normal mode: bankLeft, nudgeLeft, nudgeRight, bankRight
        var canLeft = Banking.canBankLeft();
        var canRight = Banking.canBankRight();
        navBtns[0].disabled = !canLeft;
        navBtns[1].disabled = !canLeft;
        navBtns[2].disabled = !canRight;
        navBtns[3].disabled = !canRight;
      }
      return;
    }
    _bankButtonsBar.innerHTML = '';

    var isSeq = state.currentBankMode === 'sequential';
    var isSof = state.sofActive;

    // Left nav group (pinned)
    var leftNav = document.createElement('div');
    leftNav.className = 'bank-buttons-bar__nav-group';

    if (isSof) {
      // SOF mode: only < > (prev/next track) under the source strip
      var sofPrevBtn = _createBtn('\u2039', function() { SOF.selectPrevTrack(); }, 'Previous track');
      sofPrevBtn.className = 'bank-buttons-bar__nav-btn';
      sofPrevBtn.disabled = !SOF.canSelectPrevTrack();
      leftNav.appendChild(sofPrevBtn);

      var sofNextBtn = _createBtn('\u203A', function() { SOF.selectNextTrack(); }, 'Next track');
      sofNextBtn.className = 'bank-buttons-bar__nav-btn';
      sofNextBtn.disabled = !SOF.canSelectNextTrack();
      leftNav.appendChild(sofNextBtn);
    } else {
      var bankLeftBtn = _createBtn('\u00AB', function() { Banking.bankLeft(); }, 'Bank left');
      bankLeftBtn.className = 'bank-buttons-bar__nav-btn';
      bankLeftBtn.disabled = !Banking.canBankLeft();
      leftNav.appendChild(bankLeftBtn);

      var nudgeLeftBtn = _createBtn('\u2039', function() { Banking.nudgeLeft(); }, 'Nudge left');
      nudgeLeftBtn.className = 'bank-buttons-bar__nav-btn';
      nudgeLeftBtn.disabled = !Banking.canBankLeft();
      leftNav.appendChild(nudgeLeftBtn);
    }

    _bankButtonsBar.appendChild(leftNav);

    // Scrollable middle section
    var scrollArea = document.createElement('div');
    scrollArea.className = 'bank-buttons-bar__scroll';

    if (isSof) {
      // SOF mode: show EXIT SOF button only
      var exitSofBtn = document.createElement('button');
      exitSofBtn.className = 'bank-buttons-bar__btn bank-buttons-bar__btn--exit-sof';
      exitSofBtn.textContent = 'EXIT SOF';
      exitSofBtn.addEventListener('pointerdown', function() {
        SOF.exit();
      });
      scrollArea.appendChild(exitSofBtn);
    } else {
      // Normal mode: sequential + custom bank buttons
      // Sequential mode button (All)
      var seqBtn = document.createElement('button');
      seqBtn.className = 'bank-buttons-bar__btn';
      seqBtn.title = 'All tracks mode';
      seqBtn.textContent = 'All';
      if (isSeq) {
        seqBtn.classList.add('active');
      }
      seqBtn.addEventListener('pointerdown', function() {
        Banking.switchToSequential();
      });
      scrollArea.appendChild(seqBtn);

      // Custom bank buttons — tap to switch, hold to open settings
      _bankScrollAreaEl = scrollArea;
      for (var i = 0; i < state.customBanks.length; i++) {
        (function(bank) {
          var btn = document.createElement('button');
          btn.className = 'bank-buttons-bar__btn';
          btn.textContent = bank.name;
          btn.dataset.bankId = bank.id;
          if (state.currentBankMode === 'custom' && state.currentCustomBankId === bank.id) {
            btn.classList.add('active');
          }

          var ptrId = null;
          var holdTimer = null;
          var held = false;

          btn.addEventListener('pointerdown', function(e) {
            if (e.button !== undefined && e.button !== 0) return;
            ptrId = e.pointerId;
            held = false;
            holdTimer = setTimeout(function() {
              holdTimer = null;
              held = true;
              BankManager.open('banks', bank.id);
            }, 500);
          });

          btn.addEventListener('pointerup', function(e) {
            if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
            if (!held && e.pointerId === ptrId) {
              Banking.switchToCustomBank(bank.id);
            }
            ptrId = null;
            held = false;
          });

          btn.addEventListener('pointercancel', function() {
            if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
            ptrId = null;
            held = false;
          });

          scrollArea.appendChild(btn);
        })(state.customBanks[i]);
      }

      // "+" button to open bank manager
      var addBtn = document.createElement('button');
      addBtn.className = 'bank-buttons-bar__add-btn';
      addBtn.title = 'Manage custom banks';
      addBtn.textContent = '+';
      addBtn.addEventListener('pointerdown', function() {
        BankManager.open('banks');
      });
      scrollArea.appendChild(addBtn);
    }

    _bankButtonsBar.appendChild(scrollArea);

    // Right nav group (pinned) — not shown in SOF mode
    if (!isSof) {
      var rightNav = document.createElement('div');
      rightNav.className = 'bank-buttons-bar__nav-group';

      var nudgeRightBtn = _createBtn('\u203A', function() { Banking.nudgeRight(); }, 'Nudge right');
      nudgeRightBtn.className = 'bank-buttons-bar__nav-btn';
      nudgeRightBtn.disabled = !Banking.canBankRight();
      rightNav.appendChild(nudgeRightBtn);

      var bankRightBtn = _createBtn('\u00BB', function() { Banking.bankRight(); }, 'Bank right');
      bankRightBtn.className = 'bank-buttons-bar__nav-btn';
      bankRightBtn.disabled = !Banking.canBankRight();
      rightNav.appendChild(bankRightBtn);

      _bankButtonsBar.appendChild(rightNav);
    }

    // Scroll position indicator: thin bar at top of bank-buttons-bar
    var scrollTrack = document.createElement('div');
    scrollTrack.className = 'bank-scroll-track';
    var stripCount = Banking.getStripCount();

    if (isSof) {
      var sofTrack = state.tracks[state.sofTrackIndex];
      var sofSendCnt = sofTrack ? (sofTrack.sendCnt || 0) : 0;
      var sendSlots = stripCount - 1;
      if (sofSendCnt > sendSlots && sofSendCnt > 0) {
        var sofThumbWidthPct = Math.max(5, Math.min(80, (sendSlots / sofSendCnt) * 100));
        var sofFraction = state.sofSendOffset / Math.max(1, sofSendCnt - sendSlots);
        var sofThumbLeftPct = sofFraction * (100 - sofThumbWidthPct);
        var sofScrollThumb = document.createElement('div');
        sofScrollThumb.className = 'bank-scroll-thumb';
        sofScrollThumb.style.width = sofThumbWidthPct + '%';
        sofScrollThumb.style.left = sofThumbLeftPct + '%';
        scrollTrack.appendChild(sofScrollThumb);
      } else {
        scrollTrack.style.display = 'none';
      }
    } else if (isSeq) {
      var trackCount = _lastVisibleTrackCount || state.trackCount;
      if (trackCount > stripCount && trackCount > 0) {
        var thumbWidthPct = Math.max(5, Math.min(80, (stripCount / trackCount) * 100));
        var fraction = state.sequentialBankOffset / Math.max(1, trackCount - stripCount);
        var thumbLeftPct = fraction * (100 - thumbWidthPct);
        var scrollThumb = document.createElement('div');
        scrollThumb.className = 'bank-scroll-thumb';
        scrollThumb.style.width = thumbWidthPct + '%';
        scrollThumb.style.left = thumbLeftPct + '%';
        scrollTrack.appendChild(scrollThumb);
      } else {
        scrollTrack.style.display = 'none';
      }
    } else {
      var customTotal = Banking.getEffectiveStripCount();
      if (customTotal > stripCount) {
        var cThumbW = Math.max(5, Math.min(80, (stripCount / customTotal) * 100));
        var cMaxOff = customTotal - stripCount;
        var cFrac = (state.customBankOffset || 0) / Math.max(1, cMaxOff);
        var cThumbL = cFrac * (100 - cThumbW);
        var cThumb = document.createElement('div');
        cThumb.className = 'bank-scroll-thumb';
        cThumb.style.width = cThumbW + '%';
        cThumb.style.left = cThumbL + '%';
        scrollTrack.appendChild(cThumb);
      } else {
        scrollTrack.style.display = 'none';
      }
    }

    _bankButtonsBar.appendChild(scrollTrack);

    // Re-append persistent scroll touch zone
    if (_scrollTouchZoneEl) _bankButtonsBar.appendChild(_scrollTouchZoneEl);
  }

  function _toggleAutoModeDropdown(anchorBtn) {
    // Close if already open
    if (_autoModeDropdown) {
      _closeAutoModeDropdown();
      return;
    }

    var rect = anchorBtn.getBoundingClientRect();
    var dropdown = document.createElement('div');
    dropdown.className = 'auto-dropdown';
    // Position below the button (top-left corner)
    dropdown.style.position = 'fixed';
    dropdown.style.top = (rect.bottom + 4) + 'px';
    dropdown.style.left = rect.left + 'px';

    var currentOverride = State.get().globalAutoOverride;
    var modes = Utils.GLOBAL_AUTO_MODES;
    for (var i = 0; i < modes.length; i++) {
      (function(m) {
        var item = document.createElement('div');
        item.className = 'auto-dropdown__item';
        item.dataset.mode = m.css;
        item.textContent = m.label;
        if (m.value === currentOverride) item.classList.add('active');
        item.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          e.stopPropagation();
          Comms.setGlobalAutoMode(m.value);
          _closeAutoModeDropdown();
        });
        dropdown.appendChild(item);
      })(modes[i]);
    }

    document.body.appendChild(dropdown);
    _autoModeDropdown = dropdown;

    setTimeout(function() {
      document.addEventListener('pointerdown', _onAutoModeOutsideTap, { once: true, capture: true });
    }, 0);
  }

  function _updateGlobalAutoBtn() {
    if (!_globalAutoBtn) return;
    var overrideMode = State.get().globalAutoOverride;
    var mode = Utils.getGlobalAutoMode(overrideMode);
    var label = _globalAutoBtn.querySelector('.bank-bar__auto-label');
    if (label) {
      label.textContent = mode.label;
      label.style.color = 'var(--color-auto-' + mode.css.replace('auto--', '') + ')';
    }
  }

  function _onAutoModeOutsideTap(e) {
    if (_autoModeDropdown && !_autoModeDropdown.contains(e.target)) {
      _closeAutoModeDropdown();
    }
  }

  function _closeAutoModeDropdown() {
    if (_autoModeDropdown) {
      document.removeEventListener('pointerdown', _onAutoModeOutsideTap, true);
      if (_autoModeDropdown.parentNode) {
        _autoModeDropdown.parentNode.removeChild(_autoModeDropdown);
      }
      _autoModeDropdown = null;
    }
  }

  function _createBtn(text, handler, title) {
    var btn = document.createElement('button');
    btn.className = 'bank-bar__btn';
    btn.textContent = text;
    if (title) btn.title = title;
    btn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      handler();
    });
    return btn;
  }

  function _buildBankDropdown(containerEl) {
    _bankDropdown = document.createElement('div');
    _bankDropdown.className = 'bank-dropdown';
    _bankDropdown.style.display = 'none';
    containerEl.appendChild(_bankDropdown);

    // Close on outside tap
    document.addEventListener('pointerdown', function(e) {
      if (_bankDropdown.style.display !== 'none' &&
          !_bankDropdown.contains(e.target) &&
          !e.target.closest('.bank-bar__label')) {
        _bankDropdown.style.display = 'none';
      }
    });
  }

  function _toggleBankDropdown() {
    if (!_bankDropdown) return;
    if (_bankDropdown.style.display !== 'none') {
      _bankDropdown.style.display = 'none';
      return;
    }

    var state = State.get();
    _bankDropdown.innerHTML = '';

    // Sequential option
    var seqItem = document.createElement('div');
    seqItem.className = 'bank-dropdown__item';
    if (state.currentBankMode === 'sequential') seqItem.classList.add('active');
    seqItem.textContent = '\u2261 All Tracks';
    seqItem.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      Banking.switchToSequential();
      _bankDropdown.style.display = 'none';
    });
    _bankDropdown.appendChild(seqItem);

    // Custom banks in dropdown
    if (state.customBanks.length > 0) {
      var divider = document.createElement('div');
      divider.className = 'bank-dropdown__divider';
      _bankDropdown.appendChild(divider);

      for (var i = 0; i < state.customBanks.length; i++) {
        (function(bank) {
          var item = document.createElement('div');
          item.className = 'bank-dropdown__item';
          if (state.currentBankMode === 'custom' && state.currentCustomBankId === bank.id) {
            item.classList.add('active');
          }
          item.textContent = bank.name;
          item.addEventListener('pointerdown', function(e) {
            e.preventDefault();
            Banking.switchToCustomBank(bank.id);
            _bankDropdown.style.display = 'none';
          });
          _bankDropdown.appendChild(item);
        })(state.customBanks[i]);
      }
    }

    _bankDropdown.style.display = '';
  }

  // --- Render ---

  function _renderBankBar(state) {
    if (_bankBarLabel) {
      _bankBarLabel.textContent = state.sofActive ? SOF.getLabel() : Banking.getBankLabel();
    }

    // EDIT button: show when custom bank active, hide during SOF
    if (_editBankBtn) {
      var showEdit = !state.sofActive && state.currentBankMode === 'custom';
      _editBankBtn.style.display = showEdit ? '' : 'none';
    }

    // Transport button states
    _updateTransportButtons(Comms.getTransportState());

    // Reflect fine mode state
    if (_fineModeBtn) {
      _fineModeBtn.classList.toggle('active', Settings.get('fineMode'));
    }

    // Mute lock state
    if (_muteLockBtn) {
      _muteLockBtn.classList.toggle('active', Settings.get('muteLock'));
    }

    // Solo clear: only visible (via visibility, not display) when any track is soloed
    // state.tracks now includes all tracks from the slow NTRACK;TRACK poll
    if (_soloClearBtn) {
      var anySoloed = false;
      for (var key in state.tracks) {
        if (state.tracks.hasOwnProperty(key) && Utils.isSoloed(state.tracks[key].flags)) {
          anySoloed = true;
          break;
        }
      }
      _soloClearBtn.style.visibility = anySoloed ? 'visible' : 'hidden';
    }

    // Update global auto button
    _updateGlobalAutoBtn();

    // Connection status dot
    if (_statusDot) {
      var online = Comms.isOnline();
      _statusDot.classList.toggle('online', online);
      _statusDot.classList.toggle('offline', !online);
      _statusDot.title = online ? 'Connected' : 'Offline';
    }
  }

  function _updateTransportButtons(ts) {
    if (!_transportPlayBtn || !_transportRecBtn) return;
    var flags = ts ? ts.playstate : 0;
    // Bitwise flags (same as fancier.html reference):
    // bit 0 (& 1) = play, bit 1 (& 2) = pause, bit 2 (& 4) = record
    // When paused, both play AND pause bits are set
    _transportPlayBtn.classList.toggle('active', (flags & 1) !== 0);
    if (_transportPauseBtn) _transportPauseBtn.classList.toggle('active', (flags & 2) !== 0);
    _transportRecBtn.classList.toggle('active', (flags & 4) !== 0);
  }

  // Double-rAF to ensure CSS layout has settled, then refresh fader positions
  function _refreshFaderLayout() {
    requestAnimationFrame(function() {
      requestAnimationFrame(function() {
        ChannelStrip.invalidateAll();
        Fader.refreshLayout();
        _renderStrips(State.get());
      });
    });
  }

  // Cached folder tree — rebuilt when folder depths change
  var _cachedFolderTree = null;
  var _cachedFolderTreeKey = '';

  function _getFolderTree(state) {
    // Cache key includes depth values so structure changes invalidate
    var depths = state.trackFolderDepths;
    var parts = [state.trackCount];
    for (var di = 1; di <= state.trackCount; di++) {
      if (depths[di] !== undefined) parts.push(di + '=' + depths[di]);
    }
    var key = parts.join(',');
    if (key !== _cachedFolderTreeKey) {
      _cachedFolderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
      _cachedFolderTreeKey = key;
    }
    return _cachedFolderTree;
  }

  function _renderStrips(state) {
    var count = state.visibleSlots ? state.visibleSlots.length : Banking.getStripCount();
    if (count === 0) count = Banking.getStripCount();
    _ensureStripCount(count);

    var stripContainer = _stripContainer;
    var strips = stripContainer ? stripContainer.children : [];

    // Build folder tree once for this render pass
    var folderTree = _getFolderTree(state);

    for (var i = 0; i < count; i++) {
      var trackData = null;
      var isSofSource = false;
      var isSendStrip = false;
      var trackIdx = null;

      if (state.sofActive) {
        if (i === 0) {
          // Slot 0: source track
          isSofSource = true;
          trackIdx = state.sofTrackIndex;
          trackData = state.tracks[trackIdx] || null;
        } else {
          // Send slots — only mark as send strip if we have actual send data
          trackData = SOF.getSendDataForSlot(i);
          isSendStrip = !!trackData;
        }
      } else {
        trackIdx = state.visibleSlots[i];
        trackData = (trackIdx !== null && trackIdx !== undefined) ? state.tracks[trackIdx] : null;
      }

      // Augment trackData with folder metadata
      if (trackData && trackIdx !== null) {
        // Shallow copy to avoid mutating state
        trackData = Object.assign({}, trackData);
        trackData._trackNumber = trackIdx;
        trackData._isFolderStart = Utils.isFolder(trackData.flags);
        trackData._isFolderEnd = Utils.isFolderEnd(trackIdx, state.trackFolderDepths);
        trackData._folderCollapsed = state.currentBankMode === 'custom'
          ? Banking.isCustomBankFolderCollapsed(trackIdx)
          : State.isFolderCollapsed(trackIdx);
      } else if (trackData && isSendStrip) {
        // Send strips: no folder metadata
        trackData._trackNumber = null;
        trackData._isFolderStart = false;
        trackData._isFolderEnd = false;
        trackData._folderCollapsed = false;
      }

      // Apply SOF CSS classes BEFORE update so fader area height is correct
      // when Fader.updatePosition reads offsetHeight
      if (strips[i]) {
        strips[i].classList.toggle('channel-strip--sof-source', isSofSource);
        strips[i].classList.toggle('channel-strip--send', isSendStrip);
      }

      ChannelStrip.update(i, trackData);
    }
    // Clear any extra strip elements beyond current count
    ChannelStrip.clearAbove(count);

    // Update visible track count for scroll indicator
    _lastVisibleTrackCount = 0;
    if (state.trackCount > 0) {
      var visibleTracks = [];
      for (var vi = 1; vi <= state.trackCount; vi++) {
        var viParents = folderTree.parentMap[vi] || [];
        var hidden = false;
        for (var vp = 0; vp < viParents.length; vp++) {
          if (state.collapsedFolders[viParents[vp]]) { hidden = true; break; }
        }
        if (!hidden) _lastVisibleTrackCount++;
      }
    }
  }

  // Ensure at least n strip DOM elements exist; update CSS var if changed
  function _ensureStripCount(n) {
    if (n === _currentStripCount) return;
    document.documentElement.style.setProperty('--strip-count', n);
    if (n > _currentStripCount) {
      for (var i = _currentStripCount; i < n; i++) {
        ChannelStrip.create(i, _stripContainer);
      }
    }
    _currentStripCount = n;
  }

  function _rebuildStrips() {
    var count = Banking.getStripCount();
    document.documentElement.style.setProperty('--strip-count', count);

    // Destroy existing strips
    ChannelStrip.destroyAll();
    _stripContainer.innerHTML = '';
    _currentStripCount = 0;

    // Rebuild
    for (var i = 0; i < count; i++) {
      ChannelStrip.create(i, _stripContainer);
    }
    _currentStripCount = count;

    // Resize visibleSlots
    State.resizeVisibleSlots(count);
    Banking.recalc();
    ChannelStrip.invalidateAll();
  }

})();
