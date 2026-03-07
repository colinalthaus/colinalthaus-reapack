// Banking system: sequential (track offset) and custom (pinned) banks

var Banking = (function() {
  'use strict';

  function getStripCount() {
    return Settings.get('stripCount');
  }

  // Get visible slot count for the active custom bank (after filtering collapsed children)
  function _getCustomBankSlotCount() {
    var state = State.get();
    if (state.currentBankMode !== 'custom') return 0;
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === state.currentCustomBankId) {
        return _countVisibleCustomSlots(state.customBanks[i], state);
      }
    }
    return 0;
  }

  // Count how many slots remain visible after filtering collapsed children
  // and trimming trailing empty slots (so banks with few tracks don't show
  // a scrollbar due to inflated size from the strip-count freeze logic).
  function _countVisibleCustomSlots(bank, state) {
    var totalSlots = bank.size || getStripCount();
    var bankCollapsed = bank.collapsedFolders || {};
    var folderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
    var hasGuids = Array.isArray(bank.trackGuids);

    // Build visible slot list (null = empty slot, number = resolved track)
    var visible = [];
    for (var s = 0; s < totalSlots; s++) {
      var resolved = null;
      var slotGuid = hasGuids ? bank.trackGuids[s] : null;
      if (slotGuid) {
        resolved = State.resolveGuid(slotGuid);
      } else {
        var idx = bank.trackIndices[s];
        resolved = (idx !== undefined && idx !== null) ? idx : null;
      }
      if (resolved === null) {
        visible.push(null);
      } else if (_isTrackHidden(resolved, folderTree, bankCollapsed)) {
        // skip — hidden by collapsed folder
      } else {
        visible.push(resolved);
      }
    }

    // Trim trailing empty (null) slots — they don't contribute to scrollable content
    while (visible.length > 0 && visible[visible.length - 1] === null) {
      visible.pop();
    }

    return visible.length;
  }

  function _getCustomMaxOffset() {
    var total = _getCustomBankSlotCount();
    return Math.max(0, total - getStripCount());
  }

  // Check if a track is hidden by a collapsed parent folder
  function _isTrackHidden(trackIdx, folderTree, collapsedFolders) {
    var parents = folderTree.parentMap[trackIdx];
    if (!parents) return false;
    for (var i = 0; i < parents.length; i++) {
      if (collapsedFolders[parents[i]]) return true;
    }
    return false;
  }

  // Count visible tracks (not hidden by collapsed folders)
  function _countVisibleTracks(state) {
    if (!state.trackCount) return 0;
    var folderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
    var count = 0;
    for (var i = 1; i <= state.trackCount; i++) {
      if (!_isTrackHidden(i, folderTree, state.collapsedFolders)) count++;
    }
    return count;
  }

  // Build array of visible track indices (skipping collapsed children)
  function _getVisibleTrackList(state) {
    var folderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
    var visible = [];
    for (var i = 1; i <= state.trackCount; i++) {
      if (!_isTrackHidden(i, folderTree, state.collapsedFolders)) {
        visible.push(i);
      }
    }
    return visible;
  }

  function _seqMaxOffset(state) {
    var visibleCount = _countVisibleTracks(state);
    return Math.max(0, visibleCount - getStripCount());
  }

  function bankLeft() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var newOffset = Math.max(0, state.sequentialBankOffset - getStripCount());
      State.update({ sequentialBankOffset: newOffset });
    } else {
      var newOff = Math.max(0, state.customBankOffset - getStripCount());
      State.update({ customBankOffset: newOff });
    }
    _recalcVisibleSlots();
  }

  function bankRight() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var maxOffset = _seqMaxOffset(state);
      var newOffset = Math.min(maxOffset, state.sequentialBankOffset + getStripCount());
      State.update({ sequentialBankOffset: newOffset });
    } else {
      var maxOff = _getCustomMaxOffset();
      var newOff = Math.min(maxOff, state.customBankOffset + getStripCount());
      State.update({ customBankOffset: newOff });
    }
    _recalcVisibleSlots();
  }

  function nudgeLeft() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var newOffset = Math.max(0, state.sequentialBankOffset - 1);
      State.update({ sequentialBankOffset: newOffset });
    } else {
      var newOff = Math.max(0, state.customBankOffset - 1);
      State.update({ customBankOffset: newOff });
    }
    _recalcVisibleSlots();
  }

  function nudgeRight() {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var maxOffset = _seqMaxOffset(state);
      var newOffset = Math.min(maxOffset, state.sequentialBankOffset + 1);
      State.update({ sequentialBankOffset: newOffset });
    } else {
      var maxOff = _getCustomMaxOffset();
      var newOff = Math.min(maxOff, state.customBankOffset + 1);
      State.update({ customBankOffset: newOff });
    }
    _recalcVisibleSlots();
  }

  function getCurrentFraction() {
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var maxOffset = _seqMaxOffset(state);
      return maxOffset > 0 ? state.sequentialBankOffset / maxOffset : 0;
    } else {
      var maxOff = _getCustomMaxOffset();
      return maxOff > 0 ? (state.customBankOffset || 0) / maxOff : 0;
    }
  }

  // Scroll to a position given as a 0–1 fraction of the scrollable range
  function scrollToFraction(fraction) {
    if (Fader.hasActiveFaderTouch()) return;
    var f = Math.max(0, Math.min(1, fraction));
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var maxOffset = _seqMaxOffset(state);
      State.update({ sequentialBankOffset: Math.round(f * maxOffset) });
    } else {
      var maxOff = _getCustomMaxOffset();
      State.update({ customBankOffset: Math.round(f * maxOff) });
    }
    _recalcVisibleSlots();
  }

  // Scroll to an exact integer offset (used by float-accumulator scroll)
  function scrollToOffset(offset) {
    if (Fader.hasActiveFaderTouch()) return;
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var maxOffset = _seqMaxOffset(state);
      var clamped = Math.max(0, Math.min(maxOffset, offset));
      if (clamped !== state.sequentialBankOffset) {
        State.update({ sequentialBankOffset: clamped });
        _recalcVisibleSlots();
      }
    } else {
      var maxOff = _getCustomMaxOffset();
      var clampedC = Math.max(0, Math.min(maxOff, offset));
      if (clampedC !== (state.customBankOffset || 0)) {
        State.update({ customBankOffset: clampedC });
        _recalcVisibleSlots();
      }
    }
  }

  // Get current max scrollable offset (for scroll touch zone)
  function getMaxOffset() {
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      return _seqMaxOffset(state);
    }
    return _getCustomMaxOffset();
  }

  function switchToCustomBank(bankId) {
    var state = State.get();
    var bank = null;
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === bankId) {
        bank = state.customBanks[i];
        break;
      }
    }
    if (!bank) return;
    State.update({
      currentBankMode: 'custom',
      currentCustomBankId: bankId,
      customBankOffset: 0
    });
    _recalcVisibleSlots();
  }

  function switchToSequential() {
    State.update({ currentBankMode: 'sequential' });
    _recalcVisibleSlots();
  }

  // Get effective strip count considering variable bank sizes and collapsed folders
  function getEffectiveStripCount() {
    var state = State.get();
    if (state.currentBankMode !== 'custom') return getStripCount();
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === state.currentCustomBankId) {
        return _countVisibleCustomSlots(state.customBanks[i], state);
      }
    }
    return getStripCount();
  }

  function _recalcVisibleSlots(anchorToCurrentView) {
    var state = State.get();
    var slots = [];

    if (state.currentBankMode === 'sequential') {
      // Build list of visible tracks (skipping collapsed folder children)
      var visibleTracks = _getVisibleTrackList(state);
      var offset = state.sequentialBankOffset;

      // When triggered by folder collapse/expand, anchor to the first
      // currently-visible track that's still in the new visible list.
      // This prevents the view from jumping when a remote folder collapses.
      if (anchorToCurrentView && state.visibleSlots) {
        for (var a = 0; a < state.visibleSlots.length; a++) {
          var anchor = state.visibleSlots[a];
          if (anchor !== null && anchor !== undefined) {
            var anchorPos = visibleTracks.indexOf(anchor);
            if (anchorPos >= 0) {
              offset = anchorPos;
              break;
            }
          }
        }
      }

      // Clamp offset and write back to state if changed
      var seqMaxOff = Math.max(0, visibleTracks.length - getStripCount());
      if (offset > seqMaxOff) {
        offset = seqMaxOff;
      }
      if (offset !== state.sequentialBankOffset) {
        State.update({ sequentialBankOffset: offset });
      }
      for (var i = 0; i < getStripCount(); i++) {
        var vIdx = offset + i;
        slots.push(vIdx < visibleTracks.length ? visibleTracks[vIdx] : null);
      }
    } else {
      var bank = null;
      for (var j = 0; j < state.customBanks.length; j++) {
        if (state.customBanks[j].id === state.currentCustomBankId) {
          bank = state.customBanks[j];
          break;
        }
      }
      if (!bank) {
        slots = new Array(getStripCount()).fill(null);
      } else {
        // Resolve all slots, then filter out children of collapsed folders
        var totalSlots = bank.size || getStripCount();
        var hasGuids = Array.isArray(bank.trackGuids);
        var allResolved = [];
        for (var k = 0; k < totalSlots; k++) {
          var resolved = null;
          var slotGuid = hasGuids ? bank.trackGuids[k] : null;
          if (slotGuid) {
            resolved = State.resolveGuid(slotGuid);
          } else {
            var idx = bank.trackIndices[k];
            resolved = (idx !== undefined && idx !== null) ? idx : null;
          }
          allResolved.push(resolved);
        }

        // Filter: skip tracks hidden by this bank's collapsed folders
        var bankCollapsed = bank.collapsedFolders || {};
        var folderTree = Utils.buildFolderTree(state.trackCount, state.trackFolderDepths);
        var visible = [];
        for (var v = 0; v < allResolved.length; v++) {
          var trackIdx = allResolved[v];
          if (trackIdx === null) {
            visible.push(null);
          } else if (_isTrackHidden(trackIdx, folderTree, bankCollapsed)) {
            // Skip — hidden by bank-local collapse
          } else {
            visible.push(trackIdx);
          }
        }

        // Trim trailing empty (null) slots — consistent with _countVisibleCustomSlots
        while (visible.length > 0 && visible[visible.length - 1] === null) {
          visible.pop();
        }

        var stripCount = getStripCount();
        var offset = state.customBankOffset || 0;
        // Clamp offset and write back to state if changed
        var maxOff = Math.max(0, visible.length - stripCount);
        if (offset > maxOff) {
          offset = maxOff;
          State.update({ customBankOffset: offset });
        }
        for (var d = 0; d < stripCount; d++) {
          var vi = offset + d;
          slots.push(vi < visible.length ? visible[vi] : null);
        }
      }
    }

    State.update({ visibleSlots: slots });

    // Invalidate channel strip cache so they fully re-render
    ChannelStrip.invalidateAll();

    // Update polling to only fetch visible tracks
    Comms.updateTrackSubscription(slots);
  }

  // Get display label for current bank
  function getBankLabel() {
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      if (state.trackCount === 0) return Comms.isOnline() ? 'No Tracks' : 'Connecting\u2026';
      // Show position in visible track list
      var visibleTracks = _getVisibleTrackList(state);
      var offset = state.sequentialBankOffset;
      var firstTrack = visibleTracks[offset] || 1;
      var lastIdx = Math.min(offset + getStripCount() - 1, visibleTracks.length - 1);
      var lastTrack = visibleTracks[lastIdx] || firstTrack;
      return 'Tracks ' + firstTrack + '\u2013' + lastTrack;
    } else {
      var bank = null;
      for (var i = 0; i < state.customBanks.length; i++) {
        if (state.customBanks[i].id === state.currentCustomBankId) {
          bank = state.customBanks[i];
          break;
        }
      }
      return bank ? bank.name : 'No Bank';
    }
  }

  // Check if we can bank in a direction
  function canBankLeft() {
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      return state.sequentialBankOffset > 0;
    }
    return (state.customBankOffset || 0) > 0;
  }

  function canBankRight() {
    var state = State.get();
    if (state.currentBankMode === 'sequential') {
      var visibleCount = _countVisibleTracks(state);
      return state.sequentialBankOffset + getStripCount() < visibleCount;
    }
    return (state.customBankOffset || 0) < _getCustomMaxOffset();
  }

  // Navigate sequential mode to show trackIndex
  function navigateToTrack(trackIndex) {
    var state = State.get();
    if (state.currentBankMode !== 'sequential') return;

    // Already visible?
    for (var i = 0; i < state.visibleSlots.length; i++) {
      if (state.visibleSlots[i] === trackIndex) return;
    }

    // Find position in visible track list
    var visibleTracks = _getVisibleTrackList(state);
    var visibleIdx = visibleTracks.indexOf(trackIndex);
    if (visibleIdx < 0) return; // track is hidden by collapsed folder

    var stripCount = getStripCount();
    var maxOffset = Math.max(0, visibleTracks.length - stripCount);
    var newOffset = Math.min(maxOffset, Math.max(0, visibleIdx));
    State.update({ sequentialBankOffset: newOffset });
    _recalcVisibleSlots();
  }

  // Reorder a custom bank: move fromId to the position of toId
  function reorderBank(fromId, toId) {
    if (fromId === toId) return;
    var banks = State.get().customBanks.slice();
    var fromIdx = -1, toIdx = -1;
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === fromId) fromIdx = i;
      if (banks[i].id === toId) toIdx = i;
    }
    if (fromIdx < 0 || toIdx < 0) return;
    var moved = banks.splice(fromIdx, 1)[0];
    banks.splice(toIdx, 0, moved);
    State.update({ customBanks: banks });
    Comms.saveCustomBanks(banks);
  }

  // Toggle collapse state for a folder within a specific custom bank
  function toggleCustomBankCollapse(bankId, trackIndex) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        var bank = Object.assign({}, banks[i]);
        var cf = Object.assign({}, bank.collapsedFolders || {});
        if (cf[trackIndex]) {
          delete cf[trackIndex];
        } else {
          cf[trackIndex] = true;
        }
        bank.collapsedFolders = cf;
        banks[i] = bank;
        State.update({ customBanks: banks });
        Comms.saveCustomBanks(banks);
        return;
      }
    }
  }

  // Check if a folder is collapsed in the current custom bank
  function isCustomBankFolderCollapsed(trackIndex) {
    var state = State.get();
    if (state.currentBankMode !== 'custom') return false;
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === state.currentCustomBankId) {
        var cf = state.customBanks[i].collapsedFolders;
        return cf ? !!cf[trackIndex] : false;
      }
    }
    return false;
  }

  // Initialize: recalc from current state
  function init() {
    _recalcVisibleSlots();
  }

  // Expose for external callers. Pass anchorToCurrentView=true when
  // recalculating due to folder state changes (not user navigation).
  function recalc(anchorToCurrentView) {
    _recalcVisibleSlots(anchorToCurrentView);
  }

  return {
    bankLeft: bankLeft,
    bankRight: bankRight,
    nudgeLeft: nudgeLeft,
    nudgeRight: nudgeRight,
    switchToCustomBank: switchToCustomBank,
    switchToSequential: switchToSequential,
    getBankLabel: getBankLabel,
    canBankLeft: canBankLeft,
    canBankRight: canBankRight,
    navigateToTrack: navigateToTrack,
    reorderBank: reorderBank,
    getEffectiveStripCount: getEffectiveStripCount,
    toggleCustomBankCollapse: toggleCustomBankCollapse,
    isCustomBankFolderCollapsed: isCustomBankFolderCollapsed,
    init: init,
    recalc: recalc,
    getStripCount: getStripCount,
    scrollToFraction: scrollToFraction,
    scrollToOffset: scrollToOffset,
    getMaxOffset: getMaxOffset,
    getCurrentFraction: getCurrentFraction
  };
})();
