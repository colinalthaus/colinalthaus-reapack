// Channel Strip component: creates and updates one mixer channel's DOM
// Phase 3: New layout order (top→bottom): auto-badge → pan+value → R|I row → S|M row → fader → dB → name → color-bar
// Phase 5: Track color overlay behind fader
// Phase 6: Automation mode dropdown (replaces cycle-tap)
// Batch 2: R/I buttons, follow-selection highlight, track name position

var ChannelStrip = (function() {
  'use strict';

  // _elements[slotIndex] = { root, colorBar, name, autoBadge, faderElements, faderBg,
  //                           dbReadout, panElements, soloBtn, muteBtn,
  //                           riButtons, recArmBtn, monBtn }
  var _elements = [];

  // Sentinel values for _prevData:
  //   undefined = never rendered / forced dirty (after invalidateAll)
  //   null      = currently showing empty (no re-render needed)
  //   object    = last rendered track data
  var _prevData = [];
  var _DIRTY = undefined;

  // Singleton dropdown for automation mode (one open at a time)
  var _autoDropdown = null;
  var _autoDropdownSlot = -1;

  function create(slotIndex, containerEl) {
    var root = document.createElement('div');
    root.className = 'channel-strip empty';
    root.dataset.slot = slotIndex;

    // ── Phase 3: New layout top→bottom ──

    // 0. Top color bar (only visible when trackNameTop is active; order:-2 in CSS puts it first)
    var colorBarTop = document.createElement('div');
    colorBarTop.className = 'channel-strip__color-bar-top';

    var folderTriangleTop = document.createElement('span');
    folderTriangleTop.className = 'channel-strip__folder-tri';
    folderTriangleTop.style.display = 'none';
    folderTriangleTop.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      _onFolderTriangleTap(slotIndex);
    });
    colorBarTop.appendChild(folderTriangleTop);

    var colorBarNumTop = document.createElement('span');
    colorBarNumTop.className = 'channel-strip__color-bar-num';
    colorBarTop.appendChild(colorBarNumTop);

    root.appendChild(colorBarTop);

    // 1. Automation mode badge (top)
    var autoBadgeWrap = document.createElement('div');
    autoBadgeWrap.className = 'channel-strip__auto-badge';
    var autoBadge = document.createElement('div');
    autoBadge.className = 'auto-badge auto--trim';
    autoBadge.textContent = 'TRIM';
    (function(si, badge) {
      var holdTimer = null;
      var held = false;

      badge.addEventListener('pointerdown', function(e) {
        e.preventDefault();
        e.stopPropagation();
        held = false;
        // Hold-to-reset to Trim (only when no global override)
        holdTimer = setTimeout(function() {
          holdTimer = null;
          held = true;
          var globalOverride = State.get().globalAutoOverride;
          if (globalOverride !== -1) return; // global override active, ignore hold
          var trackIndex = State.get().visibleSlots[si];
          if (trackIndex !== null && trackIndex !== undefined) {
            Comms.setAutoMode(trackIndex, 0); // 0 = Trim
          }
        }, 500);
      });

      badge.addEventListener('pointerup', function(e) {
        e.preventDefault();
        e.stopPropagation();
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        if (!held) {
          _onAutoBadgeTap(si, badge);
        }
        held = false;
      });

      badge.addEventListener('pointercancel', function() {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        held = false;
      });
    })(slotIndex, autoBadge);
    autoBadgeWrap.appendChild(autoBadge);
    root.appendChild(autoBadgeWrap);

    // 1b. SOF button (below auto badge, above pan knob)
    var sofBtnWrap = document.createElement('div');
    sofBtnWrap.className = 'channel-strip__sof-badge';
    var sofBtn = document.createElement('div');
    sofBtn.className = 'sof-badge';
    sofBtn.textContent = 'SOF';
    sofBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      var state = State.get();
      if (state.sofActive && slotIndex === 0) {
        SOF.exit();
      } else {
        var trackIndex = state.visibleSlots[slotIndex];
        if (trackIndex !== null && trackIndex !== undefined) {
          if (state.sofActive) SOF.exit();
          SOF.enter(trackIndex);
        }
      }
    });
    sofBtnWrap.appendChild(sofBtn);
    root.appendChild(sofBtnWrap);

    // 2. Pan area (rotary knob + value)
    var panArea = document.createElement('div');
    panArea.className = 'channel-strip__pan-area';
    var panElements = PanControl.create(slotIndex, panArea);
    root.appendChild(panArea);

    // 3. R/I buttons (record arm / monitor — optional, hidden by default)
    var riButtons = document.createElement('div');
    riButtons.className = 'channel-strip__ri-buttons';
    riButtons.style.display = 'none';

    var recArmBtn = document.createElement('button');
    recArmBtn.className = 'channel-strip__rec-btn';
    recArmBtn.textContent = 'R';

    var monBtn = document.createElement('button');
    monBtn.className = 'channel-strip__mon-btn';
    monBtn.textContent = 'i';

    riButtons.appendChild(recArmBtn);
    riButtons.appendChild(monBtn);
    root.appendChild(riButtons);

    // 4. Solo / Mute buttons (horizontal row)
    var buttons = document.createElement('div');
    buttons.className = 'channel-strip__buttons';

    var soloBtn = document.createElement('button');
    soloBtn.className = 'channel-strip__solo-btn';
    soloBtn.textContent = 'S';
    soloBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      _onSoloClick(slotIndex);
    });

    var muteBtn = document.createElement('button');
    muteBtn.className = 'channel-strip__mute-btn';
    muteBtn.textContent = 'M';
    muteBtn.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      _onMuteClick(slotIndex);
    });

    buttons.appendChild(soloBtn);
    buttons.appendChild(muteBtn);
    root.appendChild(buttons);

    // 4. dB readout — sits between S/M buttons and fader for quick reference
    var dbReadout = document.createElement('div');
    dbReadout.className = 'channel-strip__db-readout';
    dbReadout.textContent = '';
    root.appendChild(dbReadout);

    // 5. Fader area (fills remaining vertical space)
    var faderArea = document.createElement('div');
    faderArea.className = 'channel-strip__fader-area';

    // Phase 5: Track color overlay behind fader
    var faderBg = document.createElement('div');
    faderBg.className = 'channel-strip__fader-bg';
    faderArea.appendChild(faderBg);

    var faderElements = Fader.create(slotIndex, faderArea, dbReadout);
    root.appendChild(faderArea);

    // 6. Track name
    var name = document.createElement('div');
    name.className = 'channel-strip__name';
    name.textContent = '';
    root.appendChild(name);

    // 7. Color bar (very bottom)
    var colorBar = document.createElement('div');
    colorBar.className = 'channel-strip__color-bar';

    var folderTriangle = document.createElement('span');
    folderTriangle.className = 'channel-strip__folder-tri';
    folderTriangle.style.display = 'none';
    folderTriangle.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      e.stopPropagation();
      _onFolderTriangleTap(slotIndex);
    });
    colorBar.appendChild(folderTriangle);

    var colorBarNum = document.createElement('span');
    colorBarNum.className = 'channel-strip__color-bar-num';
    colorBar.appendChild(colorBarNum);

    root.appendChild(colorBar);

    containerEl.appendChild(root);

    // Apply initial settings
    if (Settings.get('trackNameTop')) {
      root.classList.add('channel-strip--name-top');
    }
    if (Settings.get('showRIButtons')) {
      riButtons.style.display = '';
    }

    var elements = {
      root: root,
      colorBar: colorBar,
      colorBarTop: colorBarTop,
      colorBarNum: colorBarNum,
      colorBarNumTop: colorBarNumTop,
      folderTriangle: folderTriangle,
      folderTriangleTop: folderTriangleTop,
      name: name,
      autoBadge: autoBadge,
      sofBtn: sofBtn,
      faderElements: faderElements,
      faderBg: faderBg,
      dbReadout: dbReadout,
      panElements: panElements,
      soloBtn: soloBtn,
      muteBtn: muteBtn,
      riButtons: riButtons,
      recArmBtn: recArmBtn,
      monBtn: monBtn
    };

    _elements[slotIndex] = elements;
    _prevData[slotIndex] = _DIRTY; // Force first full render

    return elements;
  }

  // Update a channel strip from track data
  function update(slotIndex, trackData) {
    var el = _elements[slotIndex];
    if (!el) return;

    var prev = _prevData[slotIndex];

    // Empty slot: clear if dirty or previously had data; skip if already cleanly empty
    if (!trackData) {
      if (prev !== null) {
        el.root.classList.add('empty');
        el.root.classList.remove('channel-strip--selected');
        el.root.classList.remove('channel-strip--sof-source');
        el.root.classList.remove('channel-strip--send');
        if (el.sofBtn) el.sofBtn.classList.remove('sof-badge--active');
        el.colorBar.style.backgroundColor = '';
        el.colorBar.classList.remove('color-bar--folder-start', 'color-bar--folder-end');
        if (el.colorBarTop) {
          el.colorBarTop.style.backgroundColor = '';
          el.colorBarTop.classList.remove('color-bar--folder-start', 'color-bar--folder-end');
        }
        if (el.colorBarNum) el.colorBarNum.textContent = '';
        if (el.colorBarNumTop) el.colorBarNumTop.textContent = '';
        if (el.folderTriangle) el.folderTriangle.style.display = 'none';
        if (el.folderTriangleTop) el.folderTriangleTop.style.display = 'none';
        el.name.textContent = '';
        el.name.style.color = '';
        el.autoBadge.textContent = '';
        el.autoBadge.className = 'auto-badge';
        el.dbReadout.textContent = '';
        el.dbReadout.style.background = 'transparent';
        el.dbReadout.style.color = '';
        el.dbReadout.style.setProperty('--meter-pulse-speed', '0s');
        el.dbReadout.style.setProperty('--meter-pulse-dim', '1');
        _clipHoldL[slotIndex] = 0;
        _clipHoldR[slotIndex] = 0;
        el.soloBtn.classList.remove('active');
        el.muteBtn.classList.remove('active');
        el.faderBg.style.backgroundColor = '';
        if (el.recArmBtn) el.recArmBtn.classList.remove('active');
        if (el.monBtn) { el.monBtn.textContent = 'i'; el.monBtn.className = 'channel-strip__mon-btn'; }
        _prevData[slotIndex] = null;
      }
      return;
    }

    el.root.classList.remove('empty');

    // Track name
    if (!prev || prev.name !== trackData.name) {
      el.name.textContent = trackData.name;
    }

    // Track color → color bar, name text, fader background overlay
    if (!prev || prev.color !== trackData.color) {
      var color = Utils.parseReaperColor(trackData.color);
      if (color) {
        el.colorBar.style.backgroundColor = color;
        if (el.colorBarTop) el.colorBarTop.style.backgroundColor = color;
        el.name.style.color = color;
        // Phase 5: semi-transparent track color behind fader
        el.faderBg.style.backgroundColor = Utils.dimColor(
          trackData.color,
          Settings.get('trackColorOverlay')
        );
      } else {
        el.colorBar.style.backgroundColor = '';
        if (el.colorBarTop) el.colorBarTop.style.backgroundColor = '';
        el.name.style.color = '';
        el.faderBg.style.backgroundColor = '';
      }
    }

    // Track number in color bar
    var showNumbers = Settings.get('showTrackNumbers');
    if (!prev || prev._trackNumber !== trackData._trackNumber || prev._showNumbers !== showNumbers) {
      var numText = showNumbers && trackData._trackNumber ? '' + trackData._trackNumber : '';
      if (el.colorBarNum) el.colorBarNum.textContent = numText;
      if (el.colorBarNumTop) el.colorBarNumTop.textContent = numText;
    }

    // Folder triangle
    if (!prev || prev._isFolderStart !== trackData._isFolderStart ||
        prev._folderCollapsed !== trackData._folderCollapsed) {
      var isFolder = trackData._isFolderStart;
      var triText = trackData._folderCollapsed ? '\u25BC' : '\u25B6';
      if (el.folderTriangle) {
        el.folderTriangle.style.display = isFolder ? '' : 'none';
        el.folderTriangle.textContent = triText;
      }
      if (el.folderTriangleTop) {
        el.folderTriangleTop.style.display = isFolder ? '' : 'none';
        el.folderTriangleTop.textContent = triText;
      }
    }

    // Bracket shapes on folder boundaries
    if (!prev || prev._isFolderStart !== trackData._isFolderStart || prev._isFolderEnd !== trackData._isFolderEnd) {
      el.colorBar.classList.toggle('color-bar--folder-start', !!trackData._isFolderStart);
      el.colorBar.classList.toggle('color-bar--folder-end', !!trackData._isFolderEnd);
      if (el.colorBarTop) {
        el.colorBarTop.classList.toggle('color-bar--folder-start', !!trackData._isFolderStart);
        el.colorBarTop.classList.toggle('color-bar--folder-end', !!trackData._isFolderEnd);
      }
    }

    // Automation mode badge (hidden for sends via autoMode === -1)
    var globalOverride = State.get().globalAutoOverride;
    if (!prev || prev.autoMode !== trackData.autoMode || prev._globalOverride !== globalOverride) {
      if (trackData.autoMode === -1) {
        el.autoBadge.textContent = '';
        el.autoBadge.className = 'auto-badge';
      } else if (globalOverride !== -1) {
        // Global override active: show override mode with "G" indicator
        var gMode = Utils.getGlobalAutoMode(globalOverride);
        el.autoBadge.textContent = 'G:' + gMode.label;
        el.autoBadge.className = 'auto-badge ' + gMode.css + ' auto-badge--override';
      } else {
        var mode = Utils.getAutoMode(trackData.autoMode);
        el.autoBadge.textContent = mode.label;
        el.autoBadge.className = 'auto-badge ' + mode.css;
      }
    }

    // SOF button state
    if (el.sofBtn) {
      var sofState = State.get();
      var isSofSource = sofState.sofActive && slotIndex === 0;
      el.sofBtn.classList.toggle('sof-badge--active', isSofSource);
      // Dim highlight when track has sends (but not during active SOF)
      var hasSends = !isSofSource && trackData.sendCnt > 0;
      el.sofBtn.classList.toggle('sof-badge--has-sends', hasSends);
    }

    // Volume / fader position — skip if this fader is actively being touched
    if (!Fader.isSlotActive(slotIndex)) {
      if (!prev || prev.volume !== trackData.volume) {
        Fader.updatePosition(el.faderElements, trackData.volume);
        el.dbReadout.textContent = Utils.volToDb(trackData.volume);
      }
    }

    // Pan knob
    if (!prev || prev.pan !== trackData.pan) {
      PanControl.updatePosition(el.panElements, trackData.pan);
    }

    // Solo
    var wasSoloed = prev ? Utils.isSoloed(prev.flags) : false;
    var isSoloed  = Utils.isSoloed(trackData.flags);
    if (!prev || wasSoloed !== isSoloed) {
      el.soloBtn.classList.toggle('active', isSoloed);
    }

    // Mute
    var wasMuted = prev ? Utils.isMuted(prev.flags) : false;
    var isMuted  = Utils.isMuted(trackData.flags);
    if (!prev || wasMuted !== isMuted) {
      el.muteBtn.classList.toggle('active', isMuted);
    }

    // Follow Reaper selection highlight
    var followSel = Settings.get('followSelection');
    var isSelected = !!(trackData.flags & Utils.FLAGS.SELECTED);
    var wasSelected = prev ? !!(prev.flags & Utils.FLAGS.SELECTED) : false;
    if (!prev || wasSelected !== isSelected || followSel !== (prev._followSel || 'off')) {
      el.root.classList.toggle('channel-strip--selected', followSel !== 'off' && isSelected);
    }

    // R/I buttons
    if (el.riButtons) {
      var showRI = Settings.get('showRIButtons');
      el.riButtons.style.display = showRI ? '' : 'none';

      if (showRI) {
        // Bind handlers once
        if (!el._riBound) {
          el._riBound = true;
          (function(si) {
            el.recArmBtn.addEventListener('pointerdown', function(e) {
              e.preventDefault();
              e.stopPropagation();
              var trackIndex = State.get().visibleSlots[si];
              if (trackIndex !== null && trackIndex !== undefined) {
                Comms.toggleRecArm(trackIndex);
              }
            });
            el.monBtn.addEventListener('pointerdown', function(e) {
              e.preventDefault();
              e.stopPropagation();
              var state = State.get();
              var trackIndex = state.visibleSlots[si];
              if (trackIndex !== null && trackIndex !== undefined) {
                var td = state.tracks[trackIndex];
                Comms.cycleMonitor(trackIndex, td ? td.flags : 0);
              }
            });
          })(slotIndex);
        }

        // Update R button
        var isArmed = !!(trackData.flags & Utils.FLAGS.REC_ARM);
        var wasArmed = prev ? !!(prev.flags & Utils.FLAGS.REC_ARM) : false;
        if (!prev || wasArmed !== isArmed) {
          el.recArmBtn.classList.toggle('active', isArmed);
        }

        // Update I (monitor) button
        var isMon = !!(trackData.flags & Utils.FLAGS.MON_ON);
        var isMonAuto = !!(trackData.flags & Utils.FLAGS.MON_AUTO);
        var wasMon = prev ? !!(prev.flags & Utils.FLAGS.MON_ON) : false;
        var wasMonAuto = prev ? !!(prev.flags & Utils.FLAGS.MON_AUTO) : false;
        if (!prev || wasMon !== isMon || wasMonAuto !== isMonAuto) {
          if (isMonAuto) {
            el.monBtn.textContent = 'A';
            el.monBtn.className = 'channel-strip__mon-btn active auto';
          } else if (isMon) {
            el.monBtn.textContent = 'I';
            el.monBtn.className = 'channel-strip__mon-btn active';
          } else {
            el.monBtn.textContent = 'i';
            el.monBtn.className = 'channel-strip__mon-btn';
          }
        }
      }
    }

    _prevData[slotIndex] = {
      name: trackData.name,
      color: trackData.color,
      autoMode: trackData.autoMode,
      volume: trackData.volume,
      pan: trackData.pan,
      flags: trackData.flags,
      _followSel: followSel,
      _globalOverride: globalOverride,
      _trackNumber: trackData._trackNumber,
      _isFolderStart: trackData._isFolderStart,
      _isFolderEnd: trackData._isFolderEnd,
      _folderCollapsed: trackData._folderCollapsed,
      _showNumbers: showNumbers
    };
  }

  // --- Meter indicator: continuous color-coded stereo dB readout ---
  // Uses meterPeak (left) and meterPos (right) as stereo pair.
  // Continuous RGB interpolation: dark → dim green → bright green → yellow → red → clip white.
  var _METER_GATE = -600;         // below -60dB = no light
  var _METER_CLIP = 0;            //   0dB+      = clip
  var _METER_CLIP_HOLD_MS = 2000;

  // Per-slot clip hold timestamps
  var _clipHoldL = [];
  var _clipHoldR = [];

  // Convert dB*10 value to an RGBA color string with continuous interpolation.
  // Returns 'transparent' below gate, then dim green → bright green → yellow → red.
  function _meterDbToColor(dbTenths) {
    if (dbTenths === undefined || dbTenths === null || dbTenths <= _METER_GATE) {
      return 'transparent';
    }
    // Normalize: 0 = gate (-40dB), 1 = clip (0dB)
    var t = (dbTenths - _METER_GATE) / (_METER_CLIP - _METER_GATE);
    t = Math.max(0, Math.min(1, t));

    // Color stops: dim green(0) → bright green(0.5) → yellow(0.75) → red(1.0)
    var r, g, b, a;
    if (t < 0.5) {
      // dim green → bright green: ramp up green intensity + alpha
      var p = t / 0.5; // 0..1
      r = 20;
      g = 140 + p * 80;  // 140 → 220
      b = 50 + p * 20;   // 50 → 70
      a = 0.08 + p * 0.20; // 0.08 → 0.28
    } else if (t < 0.75) {
      // bright green → yellow: green stays, red ramps up
      var p = (t - 0.5) / 0.25; // 0..1
      r = Math.round(20 + p * 221);   // 20 → 241
      g = Math.round(220 - p * 24);   // 220 → 196
      b = Math.round(70 - p * 55);    // 70 → 15
      a = 0.28 + p * 0.05; // 0.28 → 0.33
    } else {
      // yellow → red: green drops, stays red
      var p = (t - 0.75) / 0.25; // 0..1
      r = Math.round(241 - p * 10);   // 241 → 231
      g = Math.round(196 - p * 120);  // 196 → 76
      b = Math.round(15 + p * 45);    // 15 → 60
      a = 0.33 + p * 0.12; // 0.33 → 0.45
    }

    return 'rgba(' + Math.round(r) + ',' + Math.round(g) + ',' + Math.round(b) + ',' + a.toFixed(3) + ')';
  }

  // Get text color for a dB level (brighter version of the background)
  function _meterDbToTextColor(dbTenths) {
    if (dbTenths === undefined || dbTenths === null || dbTenths <= _METER_GATE) {
      return '';  // default --text-secondary
    }
    var t = (dbTenths - _METER_GATE) / (_METER_CLIP - _METER_GATE);
    t = Math.max(0, Math.min(1, t));

    if (t < 0.5) {
      var p = t / 0.5;
      // dim gray-green → bright green
      var g = Math.round(130 + p * 74); // 130 → 204
      return 'rgb(46,' + g + ',80)';
    } else if (t < 0.75) {
      var p = (t - 0.5) / 0.25;
      // green → yellow
      var r = Math.round(46 + p * 195);  // 46 → 241
      var g = Math.round(204 - p * 8);   // 204 → 196
      return 'rgb(' + r + ',' + g + ',15)';
    } else {
      var p = (t - 0.75) / 0.25;
      // yellow → red
      var g = Math.round(196 - p * 120);
      return 'rgb(231,' + g + ',60)';
    }
  }

  // Derive stereo L/R levels from mono peak + pan position.
  // pan: -1 = full left, 0 = center, +1 = full right.
  // Returns [dbL, dbR] in dB*10, attenuating the quieter side.
  function _panSplitMeter(peakDb, pan) {
    if (pan === undefined || pan === null) pan = 0;
    // Equal-power-ish: full side gets full level, opposite side attenuated
    // At center (pan=0), both get full level. At hard L (pan=-1), R gets gate.
    var attenuationDb = 400; // how much to attenuate the quiet side (40dB in dB*10)
    var rAtten = pan < 0 ? Math.abs(pan) * attenuationDb : 0;
    var lAtten = pan > 0 ? pan * attenuationDb : 0;
    return [peakDb - lAtten, peakDb - rAtten];
  }

  // Predictive meter offset: when fader moves, estimate meter change immediately
  // Key: trackIndex, Value: offset in dB*10
  var _meterOffsetDb10 = {};

  function applyMeterOffset(trackIndex, oldVol, newVol) {
    if (!oldVol || oldVol < 0.00001 || !newVol || newVol < 0.00001) {
      _meterOffsetDb10[trackIndex] = -10000; // effectively mute
      return;
    }
    var dbDelta = Math.log(newVol / oldVol) * 86.8588963806; // 20*log10 * 10 = ln * 8.686 * 10
    _meterOffsetDb10[trackIndex] = Math.round(dbDelta);
  }

  function clearMeterOffset(trackIndex) {
    delete _meterOffsetDb10[trackIndex];
  }

  function _clearMeter(slotIndex, el) {
    el.dbReadout.style.background = 'transparent';
    el.dbReadout.style.color = '';
    el.dbReadout.style.setProperty('--meter-pulse-speed', '0s');
    el.dbReadout.style.setProperty('--meter-pulse-dim', '1');
    _clipHoldL[slotIndex] = 0;
    _clipHoldR[slotIndex] = 0;
  }

  function _updateMeterIndicator(slotIndex, el, meterPeak, meterPos, pan, flags) {
    var noPeak = (meterPeak === undefined || meterPeak === null || meterPeak <= -1000);

    // Kill meter immediately when: no data, transport stopped, or muted (unless soloed)
    if (noPeak) {
      _clearMeter(slotIndex, el);
      return;
    }

    // Transport stopped — go dark
    var transport = Comms.getTransportState();
    if (transport && transport.playstate === 0) {
      _clearMeter(slotIndex, el);
      return;
    }

    // Muted but not soloed — go dark
    if (flags !== undefined) {
      var isMuted = !!(flags & Utils.FLAGS.MUTED);
      var isSoloed = !!(flags & (Utils.FLAGS.SOLOED | Utils.FLAGS.SOLO_IP));
      if (isMuted && !isSoloed) {
        _clearMeter(slotIndex, el);
        return;
      }
    }

    // Use the higher of peak/pos as the overall level
    var level = meterPeak;
    if (meterPos !== undefined && meterPos !== null && meterPos > -1000) {
      level = Math.max(meterPeak, meterPos);
    }

    // Split mono level into stereo using pan
    var lr = _panSplitMeter(level, pan);
    var dbL = lr[0];
    var dbR = lr[1];

    var now = Date.now();

    // Clip detection with hold (per channel)
    if (dbL >= _METER_CLIP) _clipHoldL[slotIndex] = now;
    if (dbR >= _METER_CLIP) _clipHoldR[slotIndex] = now;

    var clipL = _clipHoldL[slotIndex] && (now - _clipHoldL[slotIndex]) < _METER_CLIP_HOLD_MS;
    var clipR = _clipHoldR[slotIndex] && (now - _clipHoldR[slotIndex]) < _METER_CLIP_HOLD_MS;

    // Compute colors
    var colorL = clipL ? 'rgba(231,76,60,0.6)' : _meterDbToColor(dbL);
    var colorR = clipR ? 'rgba(231,76,60,0.6)' : _meterDbToColor(dbR);

    // Two solid blocks: left half, right half
    el.dbReadout.style.background = 'linear-gradient(to right, ' + colorL + ' 50%, ' + colorR + ' 50%)';

    // Text color: use whichever channel is louder
    var louder = Math.max(dbL, dbR);
    if (clipL || clipR) {
      el.dbReadout.style.color = '#ffffff';
    } else {
      var textCol = _meterDbToTextColor(louder);
      el.dbReadout.style.color = textCol || '';
    }

    // Pulse animation: louder = faster + deeper pulse, below gate = no pulse
    if (louder <= _METER_GATE) {
      el.dbReadout.style.setProperty('--meter-pulse-speed', '0s');
      el.dbReadout.style.setProperty('--meter-pulse-dim', '1');
    } else {
      // Normalize 0..1 from gate to clip
      var t = (louder - _METER_GATE) / (_METER_CLIP - _METER_GATE);
      t = Math.max(0, Math.min(1, t));
      // Speed: 3.5s (quiet) → 1.6s (loud) — slow, smooth breathing
      var speed = 3.5 - t * 1.9;
      // Depth: 0.97 (whisper) → 0.90 (gentle)
      var dim = 0.97 - t * 0.07;
      el.dbReadout.style.setProperty('--meter-pulse-speed', speed.toFixed(2) + 's');
      el.dbReadout.style.setProperty('--meter-pulse-dim', dim.toFixed(3));
    }
  }

  // --- Event handlers ---

  function _onFolderTriangleTap(slotIndex) {
    var state = State.get();
    var trackIndex = state.visibleSlots[slotIndex];
    if (trackIndex === null || trackIndex === undefined) return;
    var trackData = state.tracks[trackIndex];
    if (!trackData || !Utils.isFolder(trackData.flags)) return;

    if (state.currentBankMode === 'custom') {
      // Custom bank: toggle this bank's own collapse map
      Banking.toggleCustomBankCollapse(state.currentCustomBankId, trackIndex);
      // Mirror TCP if enabled
      if (Settings.get('mirrorTcpFolders')) {
        var bank = _findBank(state, state.currentCustomBankId);
        var isNowCollapsed = bank && bank.collapsedFolders && bank.collapsedFolders[trackIndex];
        Comms.setFolderCompact(trackIndex, isNowCollapsed ? 2 : 0);
      }
      Banking.recalc();
      return;
    }

    // Sequential mode: use global collapse state
    var wasCollapsed = State.isFolderCollapsed(trackIndex);
    State.toggleFolderCollapse(trackIndex);

    // If mirroring TCP, also set I_FOLDERCOMPACT in Reaper (2 = fully collapsed)
    if (Settings.get('mirrorTcpFolders')) {
      var newCompact = State.isFolderCollapsed(trackIndex) ? 2 : 0;
      Comms.setFolderCompact(trackIndex, newCompact);
    }

    // When expanding in sequential mode, keep folder at its screen position
    if (wasCollapsed) {
      var folderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
      var visible = [];
      for (var i = 1; i <= state.trackCount; i++) {
        var parents = folderTree.parentMap[i];
        var hidden = false;
        if (parents) {
          for (var p = 0; p < parents.length; p++) {
            if (State.isFolderCollapsed(parents[p])) { hidden = true; break; }
          }
        }
        if (!hidden) visible.push(i);
      }
      var folderVisIdx = visible.indexOf(trackIndex);
      if (folderVisIdx >= 0) {
        var newOffset = Math.max(0, folderVisIdx - slotIndex);
        var maxOffset = Math.max(0, visible.length - Banking.getStripCount());
        newOffset = Math.min(newOffset, maxOffset);
        State.update({ sequentialBankOffset: newOffset });
      }
    }

    Banking.recalc();
  }

  function _findBank(state, bankId) {
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === bankId) return state.customBanks[i];
    }
    return null;
  }

  function _onSoloClick(slotIndex) {
    var state = State.get();
    // No solo on send strips
    if (state.sofActive && slotIndex > 0) return;
    var trackIndex = state.visibleSlots[slotIndex];
    if (trackIndex !== null && trackIndex !== undefined) {
      Comms.toggleSolo(trackIndex);
    }
  }

  function _onMuteClick(slotIndex) {
    if (Settings.get('muteLock')) return;
    var state = State.get();

    // SOF send mute
    if (state.sofActive && slotIndex > 0) {
      var sendIndex = SOF.getSendIndexForSlot(slotIndex);
      if (sendIndex !== null) {
        Comms.toggleSendMute(state.sofTrackIndex, sendIndex);
      }
      return;
    }

    var trackIndex = state.visibleSlots[slotIndex];
    if (trackIndex !== null && trackIndex !== undefined) {
      Comms.toggleMute(trackIndex);
    }
  }

  // Phase 6: Automation mode dropdown
  var _autoDropdownJustClosed = false;

  function _onAutoBadgeTap(slotIndex, badgeEl) {
    // Guard: if the outside-tap handler just closed the dropdown this same event cycle, bail
    if (_autoDropdownJustClosed) {
      _autoDropdownJustClosed = false;
      return;
    }

    var state = State.get();
    var trackIndex = state.visibleSlots[slotIndex];
    if (trackIndex === null || trackIndex === undefined) return;

    // Toggle: close if already open for this slot
    if (_autoDropdown && _autoDropdownSlot === slotIndex) {
      _closeAutoDropdown();
      return;
    }

    _closeAutoDropdown();

    var rect = badgeEl.getBoundingClientRect();
    var dropdown = document.createElement('div');
    dropdown.className = 'auto-dropdown';

    // Position below the badge; clamp to viewport
    var left = Math.max(4, Math.min(rect.left, window.innerWidth - 140));
    dropdown.style.left = left + 'px';
    dropdown.style.top = (rect.bottom + 4) + 'px';

    var modes = Utils.AUTO_MODES;
    for (var i = 0; i < modes.length; i++) {
      (function(m) {
        var item = document.createElement('div');
        item.className = 'auto-dropdown__item';
        item.dataset.mode = m.css;
        item.textContent = m.label;
        item.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          e.stopPropagation();
          Comms.setAutoMode(trackIndex, m.value);
          _closeAutoDropdown();
        });
        dropdown.appendChild(item);
      })(modes[i]);
    }

    document.body.appendChild(dropdown);
    _autoDropdown = dropdown;
    _autoDropdownSlot = slotIndex;

    // Close on outside tap (deferred so this tap doesn't immediately close it)
    setTimeout(function() {
      document.addEventListener('pointerdown', _onOutsideTap, { once: true, capture: true });
    }, 0);
  }

  function _onOutsideTap(e) {
    if (_autoDropdown && !_autoDropdown.contains(e.target)) {
      // Check if the tap target is an auto-badge (i.e. re-tapping the same badge)
      var isBadgeTap = e.target.closest && e.target.closest('.channel-strip__auto-badge');
      _closeAutoDropdown();
      if (isBadgeTap) {
        _autoDropdownJustClosed = true;
      }
    }
  }

  function _closeAutoDropdown() {
    if (_autoDropdown) {
      document.removeEventListener('pointerdown', _onOutsideTap, true);
      if (_autoDropdown.parentNode) {
        _autoDropdown.parentNode.removeChild(_autoDropdown);
      }
      _autoDropdown = null;
      _autoDropdownSlot = -1;
    }
  }

  // --- Meter poll: lightweight timer reads meter data directly from state ---
  // Runs independently of the main state→subscriber→render pipeline.
  var _meterTimerId = null;
  var _METER_POLL_INTERVAL = 150; // ms

  function _meterTransportCb(transport) {
    if (transport.playstate === 0) {
      for (var i = 0; i < _elements.length; i++) {
        if (_elements[i]) _clearMeter(i, _elements[i]);
      }
    } else {
      _meterPollTick();
    }
  }

  function startMeterPoll() {
    if (_meterTimerId) return;
    _meterTimerId = setInterval(_meterPollTick, _METER_POLL_INTERVAL);
    Comms.onTransportChange(_meterTransportCb);
  }

  function stopMeterPoll() {
    if (_meterTimerId) {
      clearInterval(_meterTimerId);
      _meterTimerId = null;
    }
    Comms.offTransportChange(_meterTransportCb);
    // Clear all meters
    for (var i = 0; i < _elements.length; i++) {
      if (_elements[i]) _clearMeter(i, _elements[i]);
    }
  }

  function _meterPollTick() {
    if (!Settings.get('showMeters')) return;
    var state = State.get();
    if (!state.visibleSlots) return;

    for (var i = 0; i < _elements.length; i++) {
      var el = _elements[i];
      if (!el) continue;

      var trackIdx = state.visibleSlots[i];
      var trackData = null;

      // SOF: slot 0 is source track, slots 1+ are sends (no meter for sends)
      if (state.sofActive && i > 0) {
        trackData = null; // sends don't have meter data
      } else if (trackIdx !== null && trackIdx !== undefined) {
        trackData = state.tracks[trackIdx];
      }

      if (trackData) {
        var peak = trackData.meterPeak;
        var pos = trackData.meterPos;
        // Apply predictive fader offset if active
        var offset = _meterOffsetDb10[trackIdx];
        if (offset !== undefined) {
          if (peak !== undefined && peak !== null && peak > -1000) peak = peak + offset;
          if (pos !== undefined && pos !== null && pos > -1000) pos = pos + offset;
        }
        _updateMeterIndicator(i, el, peak, pos, trackData.pan, trackData.flags);
      } else {
        _clearMeter(i, el);
      }
    }
  }

  // Force full re-render of all strips (called when banking changes)
  // Sets all slots to _DIRTY (undefined) so next update() ignores prev and fully redraws
  function invalidateAll() {
    for (var i = 0; i < _prevData.length; i++) {
      _prevData[i] = _DIRTY;
    }
  }

  function destroyAll() {
    _elements = [];
    _prevData = [];
  }

  // Clear strips above index n (used when effective strip count shrinks)
  function clearAbove(n) {
    for (var i = n; i < _elements.length; i++) {
      update(i, null);
    }
  }

  // Apply track name position to all existing strips
  function applyNamePosition(isTop) {
    for (var i = 0; i < _elements.length; i++) {
      if (_elements[i] && _elements[i].root) {
        _elements[i].root.classList.toggle('channel-strip--name-top', isTop);
      }
    }
    invalidateAll();
  }

  // Show/hide R/I row on all existing strips
  function applyRIButtons(show) {
    for (var i = 0; i < _elements.length; i++) {
      if (_elements[i] && _elements[i].riButtons) {
        _elements[i].riButtons.style.display = show ? '' : 'none';
      }
    }
    invalidateAll();
  }

  return {
    create: create,
    update: update,
    invalidateAll: invalidateAll,
    destroyAll: destroyAll,
    clearAbove: clearAbove,
    applyNamePosition: applyNamePosition,
    applyRIButtons: applyRIButtons,
    startMeterPoll: startMeterPoll,
    stopMeterPoll: stopMeterPoll,
    applyMeterOffset: applyMeterOffset,
    clearMeterOffset: clearMeterOffset
  };
})();
