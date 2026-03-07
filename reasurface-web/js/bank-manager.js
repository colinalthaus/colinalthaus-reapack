// Custom Bank Manager: CRUD for custom fader banks with project persistence
// Phase 9: Reversed workflow — tap SLOT first, then tap TRACK to assign

var BankManager = (function() {
  'use strict';

  function _getStripCount() { return Banking.getStripCount(); }
  var TAP_MOVE_THRESHOLD_PX = 8;

  var _overlayEl = null;
  var _editingBankId = null;
  var _trackListScrollTop = 0;
  var _activeTab = 'general'; // 'general' | 'banks'

  // Phase 9: slot-first workflow — which slot index is waiting for a track assignment
  var _selectedSlotForAssign = null; // null = no slot selected

  // Drag-reorder state
  var _dragBankId = null;
  var _dragOverBankId = null;
  var _lastSwapY = 0;           // Y position of last swap (hysteresis)
  var _SWAP_THRESHOLD_PX = 20;  // min pointer movement between swaps
  var _autoMapPickerOpen = false; // whether folder-track picker is showing

  // Slot drag-reorder state
  var _slotDragIdx = null;
  var _slotDragPointerId = null;
  var _slotDragActive = false;
  var _slotLastSwapX = 0;
  var _slotLastSwapY = 0;
  var _generalScrollTop = 0;     // preserved scroll position for General tab

  // Resolve a single slot: GUID is authoritative, index fallback only if no GUID
  function _resolveSlot(bank, slotIdx) {
    var guid = Array.isArray(bank.trackGuids) ? bank.trackGuids[slotIdx] : null;
    if (guid) {
      // GUID exists — it's the source of truth. Don't fall back to stale index.
      return State.resolveGuid(guid);
    }
    // No GUID for this slot (pre-migration or empty)
    var idx = bank.trackIndices[slotIdx];
    return (idx !== null && idx !== undefined) ? idx : null;
  }

  // Resolve all slots for a bank (used for "assigned" highlights)
  function _resolvedIndices(bank) {
    var result = [];
    var slotCount = bank.trackIndices.length;
    for (var i = 0; i < slotCount; i++) {
      result.push(_resolveSlot(bank, i));
    }
    return result;
  }

  function _persist() {
    Comms.saveCustomBanks(State.get().customBanks);
  }

  function createOverlay(containerEl) {
    _overlayEl = document.createElement('div');
    _overlayEl.className = 'bank-manager-overlay';
    _overlayEl.style.display = 'none';
    containerEl.appendChild(_overlayEl);
  }

  function open(tab, bankId) {
    if (!_overlayEl) return;
    State.update({ bankManagerOpen: true });
    Comms.fetchAllTracks();
    Comms.fetchAllGuids();
    Comms.requestProjectBanks(true);
    _editingBankId = bankId || null;
    _selectedSlotForAssign = null;
    _trackListScrollTop = 0;
    _activeTab = tab || 'general';
    _render();
    _overlayEl.style.display = '';
  }

  function close() {
    if (!_overlayEl) return;
    State.update({ bankManagerOpen: false });
    _overlayEl.style.display = 'none';
    _editingBankId = null;
    _selectedSlotForAssign = null;
    Banking.recalc();
  }

  function createBank(name) {
    var banks = State.get().customBanks.slice();
    var newBank = {
      id: Utils.uid(),
      name: name || ('Bank ' + (banks.length + 1)),
      trackIndices: new Array(_getStripCount()).fill(null),
      trackGuids: new Array(_getStripCount()).fill(null)
    };
    banks.push(newBank);
    State.update({ customBanks: banks });
    _persist();
    _editingBankId = newBank.id;
    _render();
  }

  function deleteBank(bankId) {
    var banks = State.get().customBanks.filter(function(b) { return b.id !== bankId; });
    State.update({ customBanks: banks });
    if (State.get().currentCustomBankId === bankId) {
      Banking.switchToSequential();
    }
    if (_editingBankId === bankId) _editingBankId = null;
    _persist();
    _render();
  }

  function renameBank(bankId, newName) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        banks[i] = Object.assign({}, banks[i], { name: newName });
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _render();
  }

  function assignTrackToSlot(bankId, slotIndex, trackIndex) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        var indices = banks[i].trackIndices.slice();
        indices[slotIndex] = trackIndex;
        var guids = (banks[i].trackGuids || []).slice();
        while (guids.length <= slotIndex) guids.push(null);
        guids[slotIndex] = trackIndex !== null ? State.getTrackGuid(trackIndex) : null;
        banks[i] = Object.assign({}, banks[i], { trackIndices: indices, trackGuids: guids });
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _render();
  }

  function clearSlot(bankId, slotIndex) {
    assignTrackToSlot(bankId, slotIndex, null);
  }

  function clearBank(bankId) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        banks[i] = Object.assign({}, banks[i], {
          trackIndices: new Array(_getStripCount()).fill(null),
          trackGuids: new Array(_getStripCount()).fill(null)
        });
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _render();
  }

  function swapSlots(bankId, slotA, slotB) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        var indices = banks[i].trackIndices.slice();
        var tmp = indices[slotA];
        indices[slotA] = indices[slotB];
        indices[slotB] = tmp;
        var guids = (banks[i].trackGuids || []).slice();
        var tmpG = guids[slotA];
        guids[slotA] = guids[slotB];
        guids[slotB] = tmpG;
        banks[i] = Object.assign({}, banks[i], { trackIndices: indices, trackGuids: guids });
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _render();
  }

  function setBankSize(bankId, size) {
    var banks = State.get().customBanks.slice();
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) {
        var bankCopy = Object.assign({}, banks[i]);
        if (size) {
          bankCopy.size = size;
          // Extend trackIndices and trackGuids if needed
          if (bankCopy.trackIndices.length < size) {
            bankCopy.trackIndices = bankCopy.trackIndices.slice();
            while (bankCopy.trackIndices.length < size) bankCopy.trackIndices.push(null);
          }
          var guids = (bankCopy.trackGuids || []).slice();
          while (guids.length < size) guids.push(null);
          bankCopy.trackGuids = guids;
        } else {
          delete bankCopy.size;
        }
        banks[i] = bankCopy;
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _render();
  }

  // Live reorder during drag: move bank in state + DOM without full re-render
  function _liveReorderBanks(fromId, toId) {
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
    _persist();

    // Move DOM element to match new order
    var bankList = _overlayEl ? _overlayEl.querySelector('.bm-bank-list') : null;
    if (!bankList) return;
    var items = bankList.querySelectorAll('.bm-bank-item');
    var fromEl = null, toEl = null;
    for (var d = 0; d < items.length; d++) {
      if (items[d].dataset.bankId === fromId) fromEl = items[d];
      if (items[d].dataset.bankId === toId) toEl = items[d];
    }
    if (fromEl && toEl) {
      if (fromIdx < toIdx) {
        bankList.insertBefore(fromEl, toEl.nextSibling);
      } else {
        bankList.insertBefore(fromEl, toEl);
      }
    }
  }

  function _liveReorderSlots(bankId, fromIdx, toIdx) {
    if (fromIdx === toIdx) return;
    var banks = State.get().customBanks.slice();
    var bank = null;
    for (var i = 0; i < banks.length; i++) {
      if (banks[i].id === bankId) { bank = banks[i]; break; }
    }
    if (!bank) return;

    // Splice (remove + insert) in trackIndices — shifts everything between
    if (Array.isArray(bank.trackIndices)) {
      var movedI = bank.trackIndices.splice(fromIdx, 1)[0];
      bank.trackIndices.splice(toIdx, 0, movedI);
    }
    // Splice in trackGuids
    if (Array.isArray(bank.trackGuids)) {
      var movedG = bank.trackGuids.splice(fromIdx, 1)[0];
      bank.trackGuids.splice(toIdx, 0, movedG);
    }

    State.update({ customBanks: banks });
    _persist();

    // Move DOM element — insertBefore shifts siblings naturally
    var slotsContainer = _overlayEl ? _overlayEl.querySelector('.bm-slots') : null;
    if (slotsContainer) {
      var slotEls = slotsContainer.querySelectorAll('.bm-slot');
      var fromEl = slotEls[fromIdx];
      var toEl = slotEls[toIdx];
      if (fromEl && toEl) {
        if (fromIdx < toIdx) {
          slotsContainer.insertBefore(fromEl, toEl.nextSibling);
        } else {
          slotsContainer.insertBefore(fromEl, toEl);
        }
      }
      // Re-number all data-slot-idx attributes to match new order
      var updated = slotsContainer.querySelectorAll('.bm-slot');
      for (var u = 0; u < updated.length; u++) {
        updated[u].dataset.slotIdx = '' + u;
      }
    }

    // Keep _selectedSlotForAssign tracking the moved slot
    if (_selectedSlotForAssign === fromIdx) {
      _selectedSlotForAssign = toIdx;
    } else if (_selectedSlotForAssign !== null) {
      // Shift selected slot if it was between from and to
      if (fromIdx < toIdx && _selectedSlotForAssign > fromIdx && _selectedSlotForAssign <= toIdx) {
        _selectedSlotForAssign--;
      } else if (fromIdx > toIdx && _selectedSlotForAssign >= toIdx && _selectedSlotForAssign < fromIdx) {
        _selectedSlotForAssign++;
      }
    }
  }

  function _reorderBanks(fromId, toId) {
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
    _persist();
    _render();
  }

  function _autoMapGroup(bankId, folderTrackIndex) {
    var state = State.get();
    var bank = null;
    for (var i = 0; i < state.customBanks.length; i++) {
      if (state.customBanks[i].id === bankId) { bank = state.customBanks[i]; break; }
    }
    if (!bank) return;

    // Collect child tracks using I_FOLDERDEPTH for accurate nesting
    var slotCount = bank.size || _getStripCount();
    var indices = [];
    // Include parent folder track if setting is on
    if (Settings.get('autoMapIncludeParent')) {
      indices.push(folderTrackIndex);
    }
    var depths = state.trackFolderDepths;
    var depth = 1; // folder start is depth 1
    for (var t = folderTrackIndex + 1; t <= state.trackCount && indices.length < slotCount; t++) {
      var fd = depths[t];
      if (fd === undefined) {
        // Fallback: if folder depths not loaded, stop at next folder flag
        var td = state.tracks[t];
        if (td && Utils.isFolder(td.flags)) break;
      } else {
        // fd: 0=normal, 1=folder start (nested), -N=close N levels
        // Add depth BEFORE deciding: a track with fd=-1 is still a child, it just closes the level
        if (fd >= 1) {
          // Nested folder: include it but increase depth
          depth += fd;
        } else if (fd < 0) {
          depth += fd; // fd is negative, so this decreases depth
          if (depth <= 0) {
            // This track closes our folder level — include it then stop
            indices.push(t);
            break;
          }
        }
        // fd === 0: normal child, depth unchanged
      }
      indices.push(t);
    }

    // Set bank name to the folder track's name
    var folderTrackData = state.tracks[folderTrackIndex];
    var folderName = folderTrackData ? folderTrackData.name : null;

    var banks = state.customBanks.slice();
    for (var b = 0; b < banks.length; b++) {
      if (banks[b].id === bankId) {
        var newIndices = banks[b].trackIndices.slice();
        var newGuids = (banks[b].trackGuids || []).slice();
        while (newGuids.length < newIndices.length) newGuids.push(null);
        for (var s = 0; s < newIndices.length; s++) {
          newIndices[s] = s < indices.length ? indices[s] : null;
          newGuids[s] = s < indices.length ? State.getTrackGuid(indices[s]) : null;
        }
        var updates = { trackIndices: newIndices, trackGuids: newGuids };
        if (folderName) updates.name = folderName;
        banks[b] = Object.assign({}, banks[b], updates);
        break;
      }
    }
    State.update({ customBanks: banks });
    _persist();
    _autoMapPickerOpen = false;
    _render();
  }

  // Track list interaction helper:
  // Drag moves are treated as scroll gestures, only still taps execute assignment.
  function _bindTapAssign(el, onTap) {
    var pointerId = null;
    var startX = 0;
    var startY = 0;
    var moved = false;

    el.addEventListener('pointerdown', function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
    });

    el.addEventListener('pointermove', function(e) {
      if (e.pointerId !== pointerId) return;
      if (Math.abs(e.clientX - startX) > TAP_MOVE_THRESHOLD_PX ||
          Math.abs(e.clientY - startY) > TAP_MOVE_THRESHOLD_PX) {
        moved = true;
      }
    });

    el.addEventListener('pointerup', function(e) {
      if (e.pointerId !== pointerId) return;
      pointerId = null;
      if (moved) return;
      e.preventDefault();
      onTap();
    });

    el.addEventListener('pointercancel', function(e) {
      if (e.pointerId === pointerId) {
        pointerId = null;
      }
    });
  }

  // --- Rendering ---

  function _render() {
    if (!_overlayEl) return;
    var state = State.get();
    var existingTrackList = _overlayEl.querySelector('.bm-track-list');
    if (existingTrackList) {
      _trackListScrollTop = existingTrackList.scrollTop;
    }
    var existingGeneral = _overlayEl.querySelector('.bm-general');
    if (existingGeneral) {
      _generalScrollTop = existingGeneral.scrollTop;
    }

    _overlayEl.innerHTML = '';

    // Header with tabs
    var header = document.createElement('div');
    header.className = 'bm-header';

    var tabs = document.createElement('div');
    tabs.className = 'bm-header__tabs';

    var generalTab = document.createElement('button');
    generalTab.className = 'bm-header__tab';
    generalTab.textContent = 'General';
    if (_activeTab === 'general') generalTab.classList.add('active');
    generalTab.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      _activeTab = 'general';
      _render();
    });
    tabs.appendChild(generalTab);

    var banksTab = document.createElement('button');
    banksTab.className = 'bm-header__tab';
    banksTab.textContent = 'Custom Banks';
    if (_activeTab === 'banks') banksTab.classList.add('active');
    banksTab.addEventListener('pointerdown', function(e) {
      e.preventDefault();
      _activeTab = 'banks';
      _render();
    });
    tabs.appendChild(banksTab);

    header.appendChild(tabs);

    var closeBtn = document.createElement('button');
    closeBtn.className = 'bm-header__close';
    closeBtn.textContent = '\u2715';
    closeBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); close(); });
    header.appendChild(closeBtn);
    _overlayEl.appendChild(header);

    // Route to tab content
    if (_activeTab === 'general') {
      _renderGeneralTab();
      return;
    }

    // --- Custom Banks tab ---
    var body = document.createElement('div');
    body.className = 'bm-body';

    // Left: bank list
    var left = document.createElement('div');
    left.className = 'bm-bank-list';

    for (var i = 0; i < state.customBanks.length; i++) {
      (function(bank) {
        var item = document.createElement('div');
        item.className = 'bm-bank-item';
        item.dataset.bankId = bank.id;
        if (bank.id === _editingBankId) item.classList.add('active');
        if (bank.id === _dragBankId) item.classList.add('dragging');

        // Drag handle (visual only — whole item is draggable)
        var handle = document.createElement('span');
        handle.className = 'bm-bank-item__handle';
        handle.textContent = '\u2261';

        var nameEl = document.createElement('div');
        nameEl.className = 'bm-bank-item__name';
        nameEl.textContent = bank.name;

        var delBtn = document.createElement('button');
        delBtn.className = 'bm-bank-item__delete';
        delBtn.textContent = '\u2715';
        delBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          e.stopPropagation();
          deleteBank(bank.id);
        });

        // Whole item: tap to edit, hold to drag-reorder
        var dragPointerId = null;
        var dragHoldTimer = null;
        var dragActive = false;
        var moved = false;

        item.addEventListener('pointerdown', function(e) {
          if (e.button !== undefined && e.button !== 0) return;
          // Don't capture if tapping the delete button
          if (e.target.closest && e.target.closest('.bm-bank-item__delete')) return;
          e.preventDefault();
          dragPointerId = e.pointerId;
          dragActive = false;
          moved = false;
          dragHoldTimer = setTimeout(function() {
            dragHoldTimer = null;
            dragActive = true;
            _dragBankId = bank.id;
            _dragOverBankId = null;
            _lastSwapY = 0; // reset hysteresis
            item.classList.add('dragging');
            try { item.setPointerCapture(dragPointerId); } catch (err) {}
          }, 400);
        });

        item.addEventListener('pointermove', function(e) {
          if (e.pointerId !== dragPointerId) return;
          moved = true;
          if (!dragActive) return;

          // Hysteresis: require pointer to move enough since last swap
          if (_lastSwapY && Math.abs(e.clientY - _lastSwapY) < _SWAP_THRESHOLD_PX) return;

          // Find which bank item we're over using elementFromPoint
          // Release capture momentarily to let elementFromPoint work
          try { item.releasePointerCapture(e.pointerId); } catch (err) {}
          var el = document.elementFromPoint(e.clientX, e.clientY);
          try { item.setPointerCapture(e.pointerId); } catch (err) {}
          var targetItem = el ? (el.dataset && el.dataset.bankId ? el : (el.closest ? el.closest('[data-bank-id]') : null)) : null;
          var overId = targetItem ? targetItem.dataset.bankId : null;
          if (overId && overId !== _dragBankId) {
            _dragOverBankId = overId;
            _lastSwapY = e.clientY;
            // Perform live reorder: move dragged bank to the position of overId
            _liveReorderBanks(_dragBankId, overId);
          }
        });

        item.addEventListener('pointerup', function(e) {
          if (e.pointerId !== dragPointerId) return;
          if (dragHoldTimer) { clearTimeout(dragHoldTimer); dragHoldTimer = null; }
          item.classList.remove('dragging');
          if (dragActive) {
            // Drag completed — persist (live reorder already applied)
            _dragBankId = null;
            _dragOverBankId = null;
            dragActive = false;
            _render();
          } else if (!moved) {
            // Tap (no drag, no move) — select bank for editing
            _editingBankId = bank.id;
            _selectedSlotForAssign = null;
            _autoMapPickerOpen = false;
            _render();
          }
          dragPointerId = null;
        });

        item.addEventListener('pointercancel', function(e) {
          if (dragHoldTimer) { clearTimeout(dragHoldTimer); dragHoldTimer = null; }
          _dragBankId = null;
          _dragOverBankId = null;
          dragActive = false;
          dragPointerId = null;
          item.classList.remove('dragging');
          _render();
        });

        item.appendChild(handle);
        item.appendChild(nameEl);
        item.appendChild(delBtn);
        left.appendChild(item);
      })(state.customBanks[i]);
    }

    // "+ New Bank" button
    var addBtn = document.createElement('button');
    addBtn.className = 'bm-add-btn';
    addBtn.textContent = '+ New Bank';
    addBtn.addEventListener('pointerdown', function(e) { e.preventDefault(); createBank(); });
    left.appendChild(addBtn);

    body.appendChild(left);

    // Right: bank editor
    var right = document.createElement('div');
    right.className = 'bm-editor';

    if (_editingBankId) {
      var editingBank = null;
      for (var b = 0; b < state.customBanks.length; b++) {
        if (state.customBanks[b].id === _editingBankId) {
          editingBank = state.customBanks[b];
          break;
        }
      }

      if (editingBank) {
        // Top row: name input + Clear Bank + Use button
        var topRow = document.createElement('div');
        topRow.className = 'bm-editor__top-row';

        var nameInput = document.createElement('input');
        nameInput.className = 'bm-editor__name-input';
        nameInput.type = 'text';
        nameInput.value = editingBank.name;
        nameInput.addEventListener('change', function() { renameBank(_editingBankId, nameInput.value); });
        nameInput.addEventListener('blur',   function() { renameBank(_editingBankId, nameInput.value); });
        topRow.appendChild(nameInput);

        var useBtn = document.createElement('button');
        useBtn.className = 'bm-editor__use-btn';
        useBtn.textContent = 'Use This Bank';
        useBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          Banking.switchToCustomBank(_editingBankId);
          close();
        });
        topRow.appendChild(useBtn);

        // Clear Bank button — now in editor panel (right side)
        var clearBankBtn = document.createElement('button');
        clearBankBtn.className = 'bm-clear-bank-btn';
        clearBankBtn.textContent = 'Clear Bank';
        clearBankBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          _selectedSlotForAssign = null;
          clearBank(_editingBankId);
        });
        topRow.appendChild(clearBankBtn);

        right.appendChild(topRow);

        // Bank Size row — spinner (−/+)
        var sizeRow = document.createElement('div');
        sizeRow.className = 'bm-editor__size-row';
        var sizeLabel = document.createElement('span');
        sizeLabel.className = 'bm-editor__size-label';
        sizeLabel.textContent = 'Bank Size:';
        sizeRow.appendChild(sizeLabel);

        var globalStripCount = Banking.getStripCount();
        var currentSize = editingBank.size || globalStripCount;

        var sizeDecBtn = document.createElement('button');
        sizeDecBtn.className = 'bm-editor__size-spinner-btn';
        sizeDecBtn.textContent = '\u2212';
        sizeDecBtn.disabled = currentSize <= 1;
        sizeDecBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          var newSize = Math.max(1, currentSize - 1);
          setBankSize(_editingBankId, newSize === globalStripCount ? null : newSize);
        });
        sizeRow.appendChild(sizeDecBtn);

        var sizeValueEl = document.createElement('span');
        sizeValueEl.className = 'bm-editor__size-value';
        sizeValueEl.textContent = currentSize;
        sizeRow.appendChild(sizeValueEl);

        var sizeIncBtn = document.createElement('button');
        sizeIncBtn.className = 'bm-editor__size-spinner-btn';
        sizeIncBtn.textContent = '+';
        sizeIncBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          var newSize = currentSize + 1;
          setBankSize(_editingBankId, newSize === globalStripCount ? null : newSize);
        });
        sizeRow.appendChild(sizeIncBtn);

        right.appendChild(sizeRow);

        // Instructions — Phase 9: slot-first wording
        var instructions = document.createElement('div');
        instructions.className = 'bm-instructions';
        if (_selectedSlotForAssign !== null) {
          instructions.textContent = 'Slot ' + (_selectedSlotForAssign + 1) + ' selected — tap a track below to assign it';
          instructions.classList.add('bm-instructions--active');
        } else {
          instructions.textContent = 'Tap a slot to select it, then tap a track below to assign';
        }
        right.appendChild(instructions);

        // Clear Slot button — always present above slots, enabled only when an occupied slot is selected
        var clearSlotBtn = document.createElement('button');
        clearSlotBtn.className = 'bm-clear-slot-btn';
        var selectedOccupied = _selectedSlotForAssign !== null &&
          _resolveSlot(editingBank, _selectedSlotForAssign) !== null;
        if (selectedOccupied) {
          clearSlotBtn.textContent = 'Clear Slot ' + (_selectedSlotForAssign + 1);
          clearSlotBtn.addEventListener('pointerdown', function(e) {
            e.preventDefault();
            var slotToClear = _selectedSlotForAssign;
            _selectedSlotForAssign = null;
            clearSlot(_editingBankId, slotToClear);
          });
        } else {
          clearSlotBtn.textContent = 'Clear Slot';
          clearSlotBtn.disabled = true;
          clearSlotBtn.classList.add('disabled');
        }
        right.appendChild(clearSlotBtn);

        // Slot grid (Phase 9: slots are tappable first)
        var slotsRow = document.createElement('div');
        slotsRow.className = 'bm-slots';

        // Slot drag state scoped to this render pass (container-level listeners)
        var _slotHoldTimer = null;
        var _slotMoved = false;
        var _slotDragEl = null; // the actual DOM element being dragged

        var bankSlotCount = editingBank.size || _getStripCount();
        for (var s = 0; s < bankSlotCount; s++) {
          (function(slotIdx) {
            var slotEl = document.createElement('div');
            slotEl.className = 'bm-slot';
            slotEl.dataset.slotIdx = '' + slotIdx;
            var trackIdx = _resolveSlot(editingBank, slotIdx);

            // Highlight the currently selected slot (orange)
            if (_selectedSlotForAssign === slotIdx) {
              slotEl.classList.add('selected');
            }

            if (trackIdx !== null && trackIdx !== undefined) {
              var trackData = state.tracks[trackIdx];
              var slotName = (trackData && trackData.name) ? trackData.name : ('#' + trackIdx);
              var slotColor = trackData ? Utils.parseReaperColor(trackData.color) : null;

              slotEl.classList.add('occupied');
              slotEl.textContent = slotName;
              if (slotColor) slotEl.style.borderColor = slotColor;
            } else {
              slotEl.classList.add('empty');
              slotEl.textContent = (slotIdx + 1);
            }

            slotsRow.appendChild(slotEl);
          })(s);
        }

        // --- Container-level pointer events for slot tap + hold-to-drag ---
        // Suppress any pointerdown that fires during elementFromPoint release/re-capture
        slotsRow.addEventListener('pointerdown', function(e) {
          if (_slotDragActive) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        }, true); // capturing phase — runs first

        slotsRow.addEventListener('pointerdown', function(e) {
          if (e.button !== undefined && e.button !== 0) return;
          if (_slotDragActive || _slotDragPointerId !== null) return;
          var target = e.target.closest ? e.target.closest('[data-slot-idx]') : null;
          if (!target) return;
          e.preventDefault();
          _slotDragPointerId = e.pointerId;
          _slotDragActive = false;
          _slotMoved = false;
          _slotDragEl = target;

          _slotHoldTimer = setTimeout(function() {
            _slotHoldTimer = null;
            _slotDragActive = true;
            _slotDragIdx = parseInt(_slotDragEl.dataset.slotIdx, 10);
            _slotLastSwapX = 0;
            _slotLastSwapY = 0;
            _slotDragEl.classList.add('dragging');
            try { slotsRow.setPointerCapture(_slotDragPointerId); } catch (err) {}
          }, 250);
        });

        slotsRow.addEventListener('pointermove', function(e) {
          if (e.pointerId !== _slotDragPointerId) return;
          _slotMoved = true;
          if (!_slotDragActive) {
            if (_slotHoldTimer) { clearTimeout(_slotHoldTimer); _slotHoldTimer = null; }
            return;
          }

          // Hysteresis
          if (_slotLastSwapX && Math.abs(e.clientX - _slotLastSwapX) < _SWAP_THRESHOLD_PX && Math.abs(e.clientY - _slotLastSwapY) < _SWAP_THRESHOLD_PX) return;

          // Release capture on container momentarily for elementFromPoint
          try { slotsRow.releasePointerCapture(e.pointerId); } catch (err) {}
          var el = document.elementFromPoint(e.clientX, e.clientY);
          try { slotsRow.setPointerCapture(e.pointerId); } catch (err) {}

          var targetSlot = el ? (el.dataset && el.dataset.slotIdx !== undefined ? el : (el.closest ? el.closest('[data-slot-idx]') : null)) : null;
          if (targetSlot) {
            var overIdx = parseInt(targetSlot.dataset.slotIdx, 10);
            if (!isNaN(overIdx) && overIdx !== _slotDragIdx) {
              _slotLastSwapX = e.clientX;
              _slotLastSwapY = e.clientY;
              var fromIdx = _slotDragIdx;
              _slotDragIdx = overIdx;
              _liveReorderSlots(_editingBankId, fromIdx, overIdx);
            }
          }
        });

        slotsRow.addEventListener('pointerup', function(e) {
          if (e.pointerId !== _slotDragPointerId) return;
          if (_slotHoldTimer) { clearTimeout(_slotHoldTimer); _slotHoldTimer = null; }
          if (_slotDragEl) _slotDragEl.classList.remove('dragging');
          if (_slotDragActive) {
            _slotDragIdx = null;
            _slotDragActive = false;
            _slotDragPointerId = null;
            _slotDragEl = null;
            _render();
          } else if (!_slotMoved && _slotDragEl) {
            // Tap — select/deselect
            var currentIdx = parseInt(_slotDragEl.dataset.slotIdx, 10);
            if (_selectedSlotForAssign === currentIdx) {
              _selectedSlotForAssign = null;
            } else {
              _selectedSlotForAssign = currentIdx;
            }
            _slotDragPointerId = null;
            _slotDragEl = null;
            _render();
          } else {
            _slotDragPointerId = null;
            _slotDragEl = null;
          }
        });

        slotsRow.addEventListener('pointercancel', function(e) {
          if (_slotHoldTimer) { clearTimeout(_slotHoldTimer); _slotHoldTimer = null; }
          if (_slotDragEl) _slotDragEl.classList.remove('dragging');
          _slotDragIdx = null;
          _slotDragActive = false;
          _slotDragPointerId = null;
          _slotDragEl = null;
        });

        right.appendChild(slotsRow);

        // Auto-map Group button
        var autoMapRow = document.createElement('div');
        autoMapRow.className = 'bm-editor__automap-row';

        var autoMapBtn = document.createElement('button');
        autoMapBtn.className = 'bm-editor__automap-btn';
        autoMapBtn.textContent = _autoMapPickerOpen ? 'Cancel Auto-Map' : 'Auto-Map from Folder\u2026';
        autoMapBtn.addEventListener('pointerdown', function(e) {
          e.preventDefault();
          _autoMapPickerOpen = !_autoMapPickerOpen;
          if (_autoMapPickerOpen) {
            Comms.fetchAllTracks();
            Comms.fetchAllFolderDepths();
          }
          _render();
        });
        autoMapRow.appendChild(autoMapBtn);

        // "Include Parent" toggle — persistent global setting
        var parentToggle = document.createElement('label');
        parentToggle.className = 'bm-editor__automap-toggle';
        var parentCb = document.createElement('input');
        parentCb.type = 'checkbox';
        parentCb.checked = Settings.get('autoMapIncludeParent');
        parentCb.addEventListener('change', function() {
          Settings.set('autoMapIncludeParent', parentCb.checked);
        });
        parentToggle.appendChild(parentCb);
        var parentSpan = document.createElement('span');
        parentSpan.textContent = 'Include parent track';
        parentToggle.appendChild(parentSpan);
        autoMapRow.appendChild(parentToggle);

        right.appendChild(autoMapRow);

        if (_autoMapPickerOpen) {
          // Auto-map mode: replace track list with scrollable folder list
          var folderList = document.createElement('div');
          folderList.className = 'bm-track-list';

          var hasFolders = false;
          for (var ft = 1; ft <= state.trackCount; ft++) {
            (function(folderIdx) {
              var ftd = state.tracks[folderIdx];
              if (!ftd || !Utils.isFolder(ftd.flags)) return;
              hasFolders = true;
              var folderItem = document.createElement('div');
              folderItem.className = 'bm-track-item';
              folderItem.textContent = folderIdx + '. ' + (ftd.name || 'Track ' + folderIdx);
              var fc = Utils.parseReaperColor(ftd.color);
              if (fc) folderItem.style.borderLeftColor = fc;
              _bindTapAssign(folderItem, function() {
                _autoMapGroup(_editingBankId, folderIdx);
              });
              folderList.appendChild(folderItem);
            })(ft);
          }

          if (!hasFolders) {
            var noFolders = document.createElement('div');
            noFolders.className = 'bm-track-item';
            noFolders.style.opacity = '0.5';
            noFolders.textContent = 'No folder tracks found in current project';
            folderList.appendChild(noFolders);
          }

          right.appendChild(folderList);
        } else {
          // Normal mode: scrollable track list for slot assignment
          var trackList = document.createElement('div');
          trackList.className = 'bm-track-list';
          trackList.addEventListener('scroll', function() {
            _trackListScrollTop = trackList.scrollTop;
          }, { passive: true });

          var resolvedSlots = _resolvedIndices(editingBank);
          for (var t = 1; t <= state.trackCount; t++) {
            (function(trackIdx) {
              var trackData = state.tracks[trackIdx];
              var trackItem = document.createElement('div');
              trackItem.className = 'bm-track-item';

              // Highlight if already assigned in this bank (GUID-resolved)
              if (resolvedSlots.indexOf(trackIdx) >= 0) {
                trackItem.classList.add('assigned');
              }

              var trackColor = trackData ? Utils.parseReaperColor(trackData.color) : null;
              if (trackColor) trackItem.style.borderLeftColor = trackColor;

              var trackName = trackData ? trackData.name : ('Track ' + trackIdx);
              trackItem.textContent = trackIdx + '. ' + trackName;

              _bindTapAssign(trackItem, function() {
                if (_selectedSlotForAssign !== null) {
                  // Assign track to selected slot; keep slot selected so Clear Slot activates immediately
                  assignTrackToSlot(_editingBankId, _selectedSlotForAssign, trackIdx);
                }
                // If no slot selected, tapping a track does nothing (user must tap slot first)
              });

              trackList.appendChild(trackItem);
            })(t);
          }

          right.appendChild(trackList);
          requestAnimationFrame(function() {
            trackList.scrollTop = _trackListScrollTop;
          });
        }
      }
    } else {
      var placeholder = document.createElement('div');
      placeholder.className = 'bm-placeholder';
      placeholder.textContent = state.customBanks.length > 0
        ? 'Select a bank to edit'
        : 'Create a bank to get started';
      right.appendChild(placeholder);
    }

    body.appendChild(right);
    _overlayEl.appendChild(body);
  }

  function _mkSection(labelText, descText) {
    var section = document.createElement('div');
    section.className = 'bm-general__section';
    var label = document.createElement('div');
    label.className = 'bm-general__label';
    label.textContent = labelText;
    section.appendChild(label);
    if (descText) {
      var desc = document.createElement('div');
      desc.className = 'bm-general__desc';
      desc.textContent = descText;
      section.appendChild(desc);
    }
    return section;
  }

  function _mkBtnGroup(options, currentValue, settingKey) {
    var group = document.createElement('div');
    group.className = 'bm-general__btn-group';
    options.forEach(function(opt) {
      var btn = document.createElement('button');
      btn.className = 'bm-general__count-btn';
      btn.textContent = opt.label;
      if (opt.value === currentValue) btn.classList.add('active');
      btn.addEventListener('pointerdown', function(e) {
        e.preventDefault();
        e.stopPropagation();
        Settings.set(settingKey, opt.value);
        _render();
      });
      group.appendChild(btn);
    });
    return group;
  }

  function _renderGeneralTab() {
    var content = document.createElement('div');
    content.className = 'bm-general';

    // 2-column grid — sections lay out in pairs
    // Fader Count
    var s1 = _mkSection('Fader Count', 'Channel strips');
    s1.appendChild(_mkBtnGroup(
      [{ label: '8', value: 8 }, { label: '10', value: 10 }, { label: '12', value: 12 }, { label: '14', value: 14 }, { label: '16', value: 16 }],
      Settings.get('stripCount'), 'stripCount'
    ));
    content.appendChild(s1);

    // Bottom Bar Size (Normal and Tall only — Compact removed)
    var s2 = _mkSection('Bottom Bar Size', 'Bank bar height');
    s2.appendChild(_mkBtnGroup(
      [{ label: 'Normal', value: 'normal' }, { label: 'Tall', value: 'tall' }],
      Settings.get('bottomBarHeight'), 'bottomBarHeight'
    ));
    content.appendChild(s2);

    // Track Name Position
    var s3 = _mkSection('Track Name', 'Name position on strip');
    s3.appendChild(_mkBtnGroup(
      [{ label: 'Top', value: true }, { label: 'Bottom', value: false }],
      Settings.get('trackNameTop'), 'trackNameTop'
    ));
    content.appendChild(s3);

    // Record/Monitor Buttons
    var s4 = _mkSection('R/I Buttons', 'Record arm & monitor');
    s4.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('showRIButtons'), 'showRIButtons'
    ));
    content.appendChild(s4);

    // Transport Bar
    var s5 = _mkSection('Transport', 'Play/stop/record in top bar');
    s5.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('showTransport'), 'showTransport'
    ));
    content.appendChild(s5);

    // Level Meters
    var s5b = _mkSection('Level Meters', 'Color on dB readout');
    s5b.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('showMeters'), 'showMeters'
    ));
    content.appendChild(s5b);

    // Follow Reaper Selection
    var s6 = _mkSection('Follow Selection', 'React to Reaper track selection');
    s6.appendChild(_mkBtnGroup(
      [
        { label: 'Off', value: 'off' },
        { label: 'Highlight', value: 'highlight' },
        { label: 'H+Nav', value: 'navigate' }
      ],
      Settings.get('followSelection'), 'followSelection'
    ));
    content.appendChild(s6);

    // SOF Follows Selection
    var s7 = _mkSection('SOF Follow Sel', 'Auto-switch SOF target');
    s7.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('sofFollowSelection'), 'sofFollowSelection'
    ));
    content.appendChild(s7);

    // Track Numbers
    var s8a = _mkSection('Track Numbers', 'Numbers in color bar');
    s8a.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('showTrackNumbers'), 'showTrackNumbers'
    ));
    content.appendChild(s8a);

    // Mirror TCP Folders
    var s9 = _mkSection('Mirror TCP Folders', 'Sync folder collapse with Reaper TCP');
    s9.appendChild(_mkBtnGroup(
      [{ label: 'Off', value: false }, { label: 'On', value: true }],
      Settings.get('mirrorTcpFolders'), 'mirrorTcpFolders'
    ));
    content.appendChild(s9);

    // Dark Mode — hidden from UI for now; setting + CSS class still wired up in app.js
    // To re-enable, uncomment the block below:
    // var s10 = _mkSection('Dark Mode', 'Lower contrast for dim lighting');
    // s10.appendChild(_mkBtnGroup(
    //   [{ label: 'Off', value: false }, { label: 'On', value: true }],
    //   Settings.get('darkMode'), 'darkMode'
    // ));
    // content.appendChild(s10);

    // Touch Anywhere Fader
    var s11 = _mkSection('Fader Touch', 'Drag anywhere on strip to move fader');
    s11.appendChild(_mkBtnGroup(
      [{ label: 'Cap Only', value: false }, { label: 'Anywhere', value: true }],
      Settings.get('faderTouchAnywhere'), 'faderTouchAnywhere'
    ));
    content.appendChild(s11);

    _overlayEl.appendChild(content);

    // Restore scroll position after DOM settles
    requestAnimationFrame(function() {
      content.scrollTop = _generalScrollTop;
    });
  }

  // Debounced refresh for when state updates while overlay is open
  var _refreshTimer = null;
  function refresh() {
    if (!_overlayEl || _overlayEl.style.display === 'none') return;
    if (_dragBankId) return; // Don't re-render during active drag
    // Don't re-render while user is typing in an input (kills keyboard focus)
    var active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
    if (_refreshTimer) return;
    _refreshTimer = setTimeout(function() {
      _refreshTimer = null;
      _render();
    }, 200);
  }

  return {
    createOverlay: createOverlay,
    open: open,
    close: close,
    createBank: createBank,
    deleteBank: deleteBank,
    renameBank: renameBank,
    assignTrackToSlot: assignTrackToSlot,
    refresh: refresh
  };
})();
