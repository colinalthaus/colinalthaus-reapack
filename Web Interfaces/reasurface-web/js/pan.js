// Rotary pan knob with SVG highlight arc
// 270-degree sweep: pan=-1 → 135deg, pan=0 → 270deg (top), pan=1 → 405deg (=45deg)
// Interaction: vertical drag (up=right, down=left), double-tap to center

var PanControl = (function() {
  'use strict';

  var _activeTouches = {};
  var _lastTapTime = {};
  var DOUBLE_TAP_MS = 300;
  var _panEls = [];

  // SVG geometry constants (viewBox 0 0 40 40)
  var CX = 20, CY = 20, R = 14;
  var MIN_DEG = 135;    // pan = -1 (full left)
  var CENTER_DEG = 270; // pan = 0  (center, 12 o'clock)
  var MAX_DEG = 405;    // pan = +1 (full right, wraps to 45deg SVG)

  // Vertical pixels needed to sweep from -1 to +1 (full pan range); larger = less sensitive
  var PAN_DRAG_PIXELS = 192;

  // Convert polar coordinates to Cartesian (SVG convention: 0=right, CW)
  function _polarToCart(angleDeg) {
    var rad = angleDeg * Math.PI / 180;
    return {
      x: CX + R * Math.cos(rad),
      y: CY + R * Math.sin(rad)
    };
  }

  // Generate SVG arc path string from startDeg to endDeg (always clockwise)
  function _arcPath(startDeg, endDeg) {
    var sweep = ((endDeg - startDeg) % 360 + 360) % 360;
    if (sweep < 0.5) return ''; // Degenerate arc
    var largeArc = sweep > 180 ? 1 : 0;
    var s = _polarToCart(startDeg);
    var e = _polarToCart(endDeg);
    return ['M', s.x.toFixed(2), s.y.toFixed(2),
            'A', R, R, 0, largeArc, 1, e.x.toFixed(2), e.y.toFixed(2)].join(' ');
  }

  // Map pan (-1..1) to SVG angle in degrees
  function _panToAngle(pan) {
    // pan=-1 → 135, pan=0 → 270, pan=1 → 405
    return CENTER_DEG + pan * (MAX_DEG - CENTER_DEG);
  }

  function _makeSvg() {
    var ns = 'http://www.w3.org/2000/svg';

    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 40 40');
    svg.setAttribute('width', '41');
    svg.setAttribute('height', '41');
    svg.style.overflow = 'visible';
    svg.style.touchAction = 'none';
    svg.style.cursor = 'pointer';
    svg.style.flexShrink = '0';

    // Background arc (full 270-degree track)
    var bgArc = document.createElementNS(ns, 'path');
    bgArc.setAttribute('fill', 'none');
    bgArc.setAttribute('stroke', '#252525');
    bgArc.setAttribute('stroke-width', '3.5');
    bgArc.setAttribute('stroke-linecap', 'round');
    bgArc.setAttribute('d', _arcPath(MIN_DEG, MAX_DEG));

    // Fill/highlight arc (center to current pan position)
    var fillArc = document.createElementNS(ns, 'path');
    fillArc.setAttribute('fill', 'none');
    fillArc.setAttribute('stroke', '#e67e22');
    fillArc.setAttribute('stroke-width', '3.5');
    fillArc.setAttribute('stroke-linecap', 'round');
    fillArc.setAttribute('d', '');

    // Indicator dot at current position
    var dot = document.createElementNS(ns, 'circle');
    dot.setAttribute('r', '2.5');
    dot.setAttribute('fill', '#c0c0c0');

    // Center dot (subtle axis reference)
    var centerDot = document.createElementNS(ns, 'circle');
    centerDot.setAttribute('cx', CX);
    centerDot.setAttribute('cy', CY);
    centerDot.setAttribute('r', '1.5');
    centerDot.setAttribute('fill', '#404040');

    svg.appendChild(bgArc);
    svg.appendChild(centerDot);
    svg.appendChild(fillArc);
    svg.appendChild(dot);

    return { svg: svg, fillArc: fillArc, dot: dot };
  }

  function create(slotIndex, containerEl) {
    var wrapper = document.createElement('div');
    wrapper.className = 'pan-knob-wrapper';
    wrapper.dataset.slot = slotIndex;

    var svgEls = _makeSvg();

    // Value label (e.g. "C", "45L", "72R")
    var valueLabel = document.createElement('div');
    valueLabel.className = 'pan-knob__value';
    valueLabel.textContent = 'C';

    wrapper.appendChild(svgEls.svg);
    wrapper.appendChild(valueLabel);
    containerEl.appendChild(wrapper);

    // Pointer events on SVG
    svgEls.svg.addEventListener('pointerdown', function(e) { _onPointerDown(e, slotIndex); });
    svgEls.svg.addEventListener('pointermove', function(e) { _onPointerMove(e, slotIndex); });
    svgEls.svg.addEventListener('pointerup',   function(e) { _onPointerUp(e, slotIndex); });
    svgEls.svg.addEventListener('pointercancel', function(e) { _onPointerUp(e, slotIndex); });

    var elements = {
      wrapper: wrapper,
      svg: svgEls.svg,
      fillArc: svgEls.fillArc,
      dot: svgEls.dot,
      valueLabel: valueLabel
    };
    _panEls[slotIndex] = elements;

    // Initialize display at center
    _updateDisplay(elements, 0);

    return elements;
  }

  // Update the SVG arc, dot position, and value label
  function _updateDisplay(elements, pan) {
    var angle = _panToAngle(pan);

    // Fill arc: from center to current angle
    var fillD;
    if (Math.abs(pan) < 0.005) {
      fillD = ''; // No fill arc at center
    } else if (pan > 0) {
      fillD = _arcPath(CENTER_DEG, angle);
    } else {
      fillD = _arcPath(angle, CENTER_DEG);
    }
    elements.fillArc.setAttribute('d', fillD);

    // Indicator dot at current angle
    var dotPos = _polarToCart(angle);
    elements.dot.setAttribute('cx', dotPos.x.toFixed(2));
    elements.dot.setAttribute('cy', dotPos.y.toFixed(2));

    // Value label
    elements.valueLabel.textContent = Utils.panToStr(pan);
  }

  // Update from Reaper state (called by channel-strip.js polling)
  function updatePosition(elements, pan) {
    if (pan === undefined || pan === null) return;
    _updateDisplay(elements, pan);
  }

  function _onPointerDown(e, slotIndex) {
    e.preventDefault();
    e.stopPropagation();

    var state = State.get();
    var isSendSlot = state.sofActive && slotIndex > 0;
    var trackIndex = state.visibleSlots[slotIndex];

    if (!isSendSlot && (trackIndex === null || trackIndex === undefined)) return;

    var sendIndex = null;
    var sourceTrackIndex = null;
    var startPan = 0;

    if (isSendSlot) {
      sendIndex = SOF.getSendIndexForSlot(slotIndex);
      if (sendIndex === null) return;
      sourceTrackIndex = state.sofTrackIndex;
      var sendData = SOF.getSendDataForSlot(slotIndex);
      startPan = sendData ? sendData.pan : 0;
    } else {
      var trackData = state.tracks[trackIndex];
      startPan = trackData ? trackData.pan : 0;
    }

    e.target.setPointerCapture(e.pointerId);

    // Double-tap to center pan
    var now = Date.now();
    if (_lastTapTime[slotIndex] && (now - _lastTapTime[slotIndex]) < DOUBLE_TAP_MS) {
      _lastTapTime[slotIndex] = 0;
      var el = _panEls[slotIndex];
      if (el) _updateDisplay(el, 0);
      if (isSendSlot) {
        Comms.setSendPan(sourceTrackIndex, sendIndex, 0);
      } else {
        Comms.setTrackPan(trackIndex, 0);
      }
      return;
    }
    _lastTapTime[slotIndex] = now;

    // Add touch highlight to channel strip
    var stripEl = _panEls[slotIndex] ? _panEls[slotIndex].wrapper.closest('.channel-strip') : null;
    if (stripEl) stripEl.classList.add('channel-strip--touched');

    _activeTouches[e.pointerId] = {
      slotIndex: slotIndex,
      trackIndex: trackIndex,
      isSend: isSendSlot,
      sendIndex: sendIndex,
      sourceTrackIndex: sourceTrackIndex,
      startY: e.clientY,
      startPan: startPan,
      stripEl: stripEl
    };
  }

  function _onPointerMove(e, slotIndex) {
    var touch = _activeTouches[e.pointerId];
    if (!touch) return;
    e.preventDefault();
    e.stopPropagation();

    var dy = e.clientY - touch.startY;
    // Vertical drag: up (negative dy) = pan right (+), down = pan left (-)
    var panDelta = -(dy / PAN_DRAG_PIXELS) * 2;
    var newPan = Math.max(-1, Math.min(1, touch.startPan + panDelta));

    // Immediate local update
    var el = _panEls[touch.slotIndex];
    if (el) _updateDisplay(el, newPan);

    if (touch.isSend) {
      Comms.setSendPan(touch.sourceTrackIndex, touch.sendIndex, newPan);
    } else {
      Comms.setTrackPan(touch.trackIndex, newPan);
    }
  }

  function _onPointerUp(e, slotIndex) {
    var touch = _activeTouches[e.pointerId];
    if (touch && touch.stripEl) {
      touch.stripEl.classList.remove('channel-strip--touched');
    }
    delete _activeTouches[e.pointerId];
  }

  return {
    create: create,
    updatePosition: updatePosition
  };
})();
