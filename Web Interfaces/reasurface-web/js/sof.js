// Sends on Fader (SOF) controller
// Manages SOF mode lifecycle: enter/exit, slot calculation, send data lookup, navigation

var SOF = (function() {
  'use strict';

  // Saved bank state for restore on exit
  var _savedBankMode = null;
  var _savedBankOffset = null;
  var _savedCustomBankId = null;

  // Last known selected track (for follow-selection)
  var _lastSelectedTrack = null;

  function enter(trackIndex) {
    var state = State.get();

    // Save current bank state for restore
    _savedBankMode = state.currentBankMode;
    _savedBankOffset = state.sequentialBankOffset;
    _savedCustomBankId = state.currentCustomBankId;

    // Snapshot Reaper's current selection so followSelection() ignores it.
    // This lets the tapped track stick until the user changes selection in Reaper.
    for (var ti in state.tracks) {
      if (state.tracks.hasOwnProperty(ti) && (state.tracks[ti].flags & Utils.FLAGS.SELECTED)) {
        _lastSelectedTrack = parseInt(ti);
        break;
      }
    }

    State.update({
      sofActive: true,
      sofTrackIndex: trackIndex,
      sofSendOffset: 0
    });

    // Start send polling
    var trackData = state.tracks[trackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    if (sendCnt > 0) {
      Comms.updateSendSubscription(trackIndex, sendCnt);
    }

    recalcSlots();
  }

  function exit() {
    Comms.cancelSendSubscription();
    State.clearSends();

    State.update({
      sofActive: false,
      sofTrackIndex: null,
      sofSendOffset: 0
    });

    // Restore saved bank state
    if (_savedBankMode === 'custom' && _savedCustomBankId) {
      Banking.switchToCustomBank(_savedCustomBankId);
    } else {
      if (_savedBankOffset !== null) {
        State.update({ sequentialBankOffset: _savedBankOffset });
      }
      Banking.switchToSequential();
    }

    _savedBankMode = null;
    _savedBankOffset = null;
    _savedCustomBankId = null;

    // Force full re-render so faders recalculate positions with new layout
    ChannelStrip.invalidateAll();
  }

  function recalcSlots() {
    var state = State.get();
    if (!state.sofActive) return;

    var stripCount = Banking.getStripCount();
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    var sendSlots = stripCount - 1; // slot 0 = source track
    var offset = state.sofSendOffset;

    var slots = [];
    // Slot 0: source track
    slots.push(state.sofTrackIndex);

    // Slots 1..N: null placeholders (send data comes from getSendDataForSlot)
    for (var i = 0; i < sendSlots; i++) {
      var sendIdx = offset + i;
      if (sendIdx < sendCnt) {
        // Use a sentinel value to indicate this is a send slot
        // We use null since channel-strip checks trackData from getSendDataForSlot
        slots.push(null);
      } else {
        slots.push(null);
      }
    }

    State.update({ visibleSlots: slots });
    ChannelStrip.invalidateAll();

    // Update track subscription to poll source track
    Comms.updateTrackSubscription([state.sofTrackIndex]);
  }

  // Build synthetic trackData-like object for a send slot
  function getSendDataForSlot(slotIndex) {
    if (slotIndex === 0) return null; // slot 0 is source track, handled normally

    var state = State.get();
    if (!state.sofActive) return null;

    var sendIndex = getSendIndexForSlot(slotIndex);
    if (sendIndex === null) return null;

    var key = state.sofTrackIndex + ':' + sendIndex;
    var sendData = state.sends[key];
    if (!sendData) return null;

    // Get destination track info
    var destName = 'HW Out';
    var destColor = '0';
    if (sendData.destTrackIndex >= 0) {
      var destTrack = state.tracks[sendData.destTrackIndex];
      if (destTrack) {
        destName = destTrack.name || ('Track ' + sendData.destTrackIndex);
        destColor = destTrack.color || '0';
      } else {
        destName = 'Track ' + sendData.destTrackIndex;
      }
    }

    return {
      name: destName,
      flags: sendData.flags,
      volume: sendData.volume,
      pan: sendData.pan,
      color: destColor,
      autoMode: -1,
      _isSend: true,
      _sendIndex: sendIndex,
      _sourceTrackIndex: state.sofTrackIndex
    };
  }

  function getSendIndexForSlot(slotIndex) {
    if (slotIndex <= 0) return null;
    var state = State.get();
    if (!state.sofActive) return null;

    var sendIndex = state.sofSendOffset + (slotIndex - 1);
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;

    return sendIndex < sendCnt ? sendIndex : null;
  }

  // Navigation
  function scrollLeft() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (!state.sofActive) return;
    var sendSlots = Banking.getStripCount() - 1;
    var newOffset = Math.max(0, state.sofSendOffset - sendSlots);
    State.update({ sofSendOffset: newOffset });
    recalcSlots();
  }

  function scrollRight() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (!state.sofActive) return;
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    var sendSlots = Banking.getStripCount() - 1;
    var maxOffset = Math.max(0, sendCnt - sendSlots);
    var newOffset = Math.min(maxOffset, state.sofSendOffset + sendSlots);
    State.update({ sofSendOffset: newOffset });
    recalcSlots();
  }

  function nudgeLeft() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (!state.sofActive) return;
    var newOffset = Math.max(0, state.sofSendOffset - 1);
    State.update({ sofSendOffset: newOffset });
    recalcSlots();
  }

  function nudgeRight() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (!state.sofActive) return;
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    var sendSlots = Banking.getStripCount() - 1;
    var maxOffset = Math.max(0, sendCnt - sendSlots);
    var newOffset = Math.min(maxOffset, state.sofSendOffset + 1);
    State.update({ sofSendOffset: newOffset });
    recalcSlots();
  }

  function scrollToFraction(fraction) {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (!state.sofActive) return;
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    var sendSlots = Banking.getStripCount() - 1;
    var maxOffset = Math.max(0, sendCnt - sendSlots);
    var f = Math.max(0, Math.min(1, fraction));
    State.update({ sofSendOffset: Math.round(f * maxOffset) });
    recalcSlots();
  }

  // Change SOF source track by selecting prev/next track
  function selectPrevTrack() {
    var state = State.get();
    if (!state.sofActive) return;
    var newIdx = state.sofTrackIndex - 1;
    if (newIdx < 1) return;
    if (Settings.get('sofFollowSelection')) {
      wwr_req('SET/TRACK/' + state.sofTrackIndex + '/SEL/0;SET/TRACK/' + newIdx + '/SEL/1');
    }
    _switchToTrack(newIdx);
  }

  function selectNextTrack() {
    var state = State.get();
    if (!state.sofActive) return;
    var newIdx = state.sofTrackIndex + 1;
    if (state.trackCount > 0 && newIdx > state.trackCount) return;
    if (Settings.get('sofFollowSelection')) {
      wwr_req('SET/TRACK/' + state.sofTrackIndex + '/SEL/0;SET/TRACK/' + newIdx + '/SEL/1');
    }
    _switchToTrack(newIdx);
  }

  function _switchToTrack(trackIndex) {
    var state = State.get();
    Comms.cancelSendSubscription();
    State.clearSends();
    State.update({ sofTrackIndex: trackIndex, sofSendOffset: 0 });
    // Immediately fetch this track's data so sendCnt arrives fast
    Comms.fetchTrack(trackIndex);
    var trackData = state.tracks[trackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    if (sendCnt > 0) {
      Comms.updateSendSubscription(trackIndex, sendCnt);
    }
    recalcSlots();
  }

  function canSelectPrevTrack() {
    var state = State.get();
    return state.sofActive && state.sofTrackIndex > 1;
  }

  function canSelectNextTrack() {
    var state = State.get();
    return state.sofActive && (state.trackCount === 0 || state.sofTrackIndex < state.trackCount);
  }

  function canScrollLeft() {
    var state = State.get();
    return state.sofActive && state.sofSendOffset > 0;
  }

  function canScrollRight() {
    var state = State.get();
    if (!state.sofActive) return false;
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    var sendSlots = Banking.getStripCount() - 1;
    return state.sofSendOffset + sendSlots < sendCnt;
  }

  function getLabel() {
    var state = State.get();
    if (!state.sofActive) return '';
    var trackData = state.tracks[state.sofTrackIndex];
    var trackName = trackData ? trackData.name : ('Track ' + state.sofTrackIndex);
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;

    if (sendCnt === 0) return 'SOF: ' + trackName + ' \u2014 no sends';

    var sendSlots = Banking.getStripCount() - 1;
    var first = state.sofSendOffset + 1;
    var last = Math.min(state.sofSendOffset + sendSlots, sendCnt);
    return 'SOF: ' + trackName + ' \u2014 Sends ' + first + '\u2013' + last + ' of ' + sendCnt;
  }

  function followSelection(trackIndex) {
    var state = State.get();
    if (!state.sofActive) return;
    if (trackIndex === state.sofTrackIndex) return;
    if (trackIndex === _lastSelectedTrack) return;
    _lastSelectedTrack = trackIndex;

    // Cancel old send polling, clear sends, re-enter with new track
    Comms.cancelSendSubscription();
    State.clearSends();

    State.update({
      sofTrackIndex: trackIndex,
      sofSendOffset: 0
    });

    // Immediately fetch this track's data so sendCnt arrives fast
    // (otherwise we wait up to 2s for the slow all-tracks poll)
    Comms.fetchTrack(trackIndex);

    var trackData = state.tracks[trackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;
    if (sendCnt > 0) {
      Comms.updateSendSubscription(trackIndex, sendCnt);
    }

    recalcSlots();
  }

  // Refresh send polling when send count changes
  function refreshSendPolling() {
    var state = State.get();
    if (!state.sofActive) return;
    var trackData = state.tracks[state.sofTrackIndex];
    var sendCnt = trackData ? (trackData.sendCnt || 0) : 0;

    // Clear stale send entries beyond new count
    var sends = state.sends;
    var prefix = state.sofTrackIndex + ':';
    for (var key in sends) {
      if (sends.hasOwnProperty(key) && key.indexOf(prefix) === 0) {
        var idx = parseInt(key.substring(prefix.length));
        if (idx >= sendCnt) {
          delete sends[key];
        }
      }
    }

    // Clamp offset if sends were removed
    var sendSlots = Banking.getStripCount() - 1;
    var maxOffset = Math.max(0, sendCnt - sendSlots);
    if (state.sofSendOffset > maxOffset) {
      State.update({ sofSendOffset: maxOffset });
    }

    Comms.cancelSendSubscription();
    if (sendCnt > 0) {
      Comms.updateSendSubscription(state.sofTrackIndex, sendCnt);
    }
    recalcSlots();
  }

  return {
    enter: enter,
    exit: exit,
    recalcSlots: recalcSlots,
    getSendDataForSlot: getSendDataForSlot,
    getSendIndexForSlot: getSendIndexForSlot,
    scrollLeft: scrollLeft,
    scrollRight: scrollRight,
    nudgeLeft: nudgeLeft,
    nudgeRight: nudgeRight,
    selectPrevTrack: selectPrevTrack,
    selectNextTrack: selectNextTrack,
    canSelectPrevTrack: canSelectPrevTrack,
    canSelectNextTrack: canSelectNextTrack,
    canScrollLeft: canScrollLeft,
    canScrollRight: canScrollRight,
    scrollToFraction: scrollToFraction,
    getLabel: getLabel,
    followSelection: followSelection,
    refreshSendPolling: refreshSendPolling
  };
})();
