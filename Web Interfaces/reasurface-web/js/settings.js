// Settings: persistent key/value store with subscribe/notify
// localStorage key: reasurface_settings

var Settings = (function() {
  'use strict';

  var STORAGE_KEY = 'reasurface_settings';
  var LEGACY_KEY = 'reaper_ipad_faders_settings';

  var _defaults = {
    fineMode: false,
    fineSensitivity: 0.25,    // 1.0 = normal, 0.25 = 4x finer
    trackColorOverlay: 0.12,  // opacity of track color behind fader (0=off, 1=full)
    muteLock: false,           // when true, mute buttons are disabled
    stripCount: 10,            // number of fader strips: 8, 10, 12, 14, or 16
    bottomBarHeight: 'tall',   // 'normal' (48px) | 'tall' (60px)
    trackNameTop: true,        // when true, track name appears at top of strip
    showRIButtons: false,      // when true, record arm / monitor row is shown
    showTransport: true,       // when true, transport buttons appear in top bar
    showMeters: true,          // when true, dB readout shows level meter colors
    followSelection: 'highlight', // 'off' | 'highlight' | 'navigate'
    sofFollowSelection: false,    // when true, SOF re-targets to newly selected track
    showTrackNumbers: true,       // track numbers in color bar
    mirrorTcpFolders: false,      // sync folder collapse with Reaper TCP
    darkMode: false,              // lower contrast theme for dimly lit environments
    faderTouchAnywhere: false,    // touch anywhere on fader area to move (not just near cap)
    autoMapIncludeParent: false   // include parent folder track in Auto-Map from Folder
  };

  var _settings = {};
  var _listeners = [];

  // Initialize: start from defaults, overlay with localStorage
  (function _init() {
    for (var key in _defaults) {
      if (_defaults.hasOwnProperty(key)) {
        _settings[key] = _defaults[key];
      }
    }
    try {
      var data = localStorage.getItem(STORAGE_KEY);
      // Migrate from legacy key if new key doesn't exist yet
      if (!data) {
        data = localStorage.getItem(LEGACY_KEY);
        if (data) {
          localStorage.setItem(STORAGE_KEY, data);
          localStorage.removeItem(LEGACY_KEY);
        }
      }
      if (data) {
        var saved = JSON.parse(data);
        for (var k in saved) {
          if (saved.hasOwnProperty(k) && _defaults.hasOwnProperty(k)) {
            _settings[k] = saved[k];
          }
        }
      }
    } catch (e) {
      // Ignore corrupt data
    }
    // Sync loaded settings to native bridge so they persist across WiFi/USB origins
    _persist();
  })();

  function get(key) {
    return _settings.hasOwnProperty(key) ? _settings[key] : _defaults[key];
  }

  function set(key, value) {
    if (_settings[key] === value) return;
    _settings[key] = value;
    _persist();
    _notify(key, value);
  }

  function toggle(key) {
    set(key, !get(key));
  }

  // Subscribe to all setting changes: fn(key, newValue)
  function subscribe(fn) {
    _listeners.push(fn);
  }

  function _persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(_settings));
    } catch (e) {
      // Storage full or unavailable
    }
    // Bridge settings to native app for backup/restore
    try {
      if (window.webkit && window.webkit.messageHandlers &&
          window.webkit.messageHandlers.settingsBridge) {
        window.webkit.messageHandlers.settingsBridge.postMessage(_settings);
      }
    } catch (e) {}
  }

  function _notify(key, value) {
    for (var i = 0; i < _listeners.length; i++) {
      _listeners[i](key, value);
    }
  }

  return {
    get: get,
    set: set,
    toggle: toggle,
    subscribe: subscribe
  };
})();
