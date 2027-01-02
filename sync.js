(function (global) {
  'use strict';

  const PROFILE_KEY = 'newborn_playbook_profile_v1';
  const SYNC_CONFIG_KEY = 'newborn_playbook_sync_v1';
  const DELETED_KEY = 'newborn_playbook_deleted_v1';
  const SYNC_META_KEY = 'newborn_playbook_sync_meta_v1';
  const PUSH_ENABLED_KEY = 'newborn_playbook_push_v1';
  const TRACKER_LOGS_KEY = 'baby_tracker_logs_v1';
  const TRACKER_SETTINGS_KEY = 'baby_tracker_settings_v1';
  const CHECKLIST_KEY = 'newborn_playbook_checklist_v2';
  const WATCHED_KEY = 'newborn_playbook_watched_v1';
  const STARRED_KEY = 'newborn_playbook_starred_v1';

  const DEFAULT_SYNC_SERVER = 'https://newborn-sync-api-production.up.railway.app';
  const MAX_TOMBSTONES = 200;
  const POLL_INTERVAL_MS = 15000;

  const ROOM_ADJECTIVES = [
    'sunny', 'cozy', 'calm', 'gentle', 'happy', 'warm',
    'sweet', 'bright', 'mellow', 'snug', 'soft', 'golden'
  ];
  const ROOM_NOUNS = [
    'cedar', 'panda', 'otter', 'koala', 'bunny', 'robin',
    'acorn', 'cloud', 'pebble', 'sprout', 'clover', 'meadow'
  ];

  let eventSource = null;
  let pollTimer = null;
  let listenGeneration = 0;

  let status = {
    state: 'disconnected',
    message: 'Not connected',
    lastSyncedAt: null
  };

  // ---------- Safe Storage Helpers ----------
  function readJson(key, fallback) {
    try {
      const raw = global.localStorage && global.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (_) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(key, JSON.stringify(value));
      }
    } catch (_) {
      // Ignore quota / private browsing errors gracefully
    }
  }

  function removeKey(key) {
    try {
      if (global.localStorage) {
        global.localStorage.removeItem(key);
      }
    } catch (_) {
      // Ignore storage errors gracefully
    }
  }

  function dispatch(eventName, detail) {
    try {
      if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(
          detail === undefined
            ? new global.CustomEvent(eventName)
            : new global.CustomEvent(eventName, { detail: detail })
        );
      }
    } catch (_) {
      // Ignore event dispatch errors in non-DOM environments
    }
  }

  // ---------- Sync Metadata (Last Push/Merge Timestamp) ----------
  function getLastAppliedAt() {
    const meta = readJson(SYNC_META_KEY, null);
    if (meta && typeof meta.lastAppliedAt === 'number' && !isNaN(meta.lastAppliedAt)) {
      return meta.lastAppliedAt;
    }
    return 0;
  }

  function setLastAppliedAt(ts) {
    if (typeof ts !== 'number' || isNaN(ts)) return;
    writeJson(SYNC_META_KEY, { lastAppliedAt: ts });
  }

  // ---------- Status Management ----------
  function getStatus() {
    return {
      state: status.state,
      message: status.message,
      lastSyncedAt: status.lastSyncedAt
    };
  }

  function setStatus(nextState, message, lastSyncedAt) {
    const resolvedLastSynced =
      lastSyncedAt !== undefined ? lastSyncedAt : status.lastSyncedAt;
    if (
      status.state === nextState &&
      status.message === message &&
      status.lastSyncedAt === resolvedLastSynced
    ) {
      return;
    }
    status = {
      state: nextState,
      message: message || '',
      lastSyncedAt: resolvedLastSynced
    };
    dispatch('newborn-sync-status', getStatus());
  }

  // ---------- Validation & Normalization ----------
  function normalizeDbUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    let url = rawUrl.trim();
    if (!url) return '';
    if (!/^https:\/\//i.test(url)) return '';
    // Normalize scheme casing to lowercase https://
    url = 'https://' + url.slice(8);
    // Strip trailing slashes and trailing .json segments repeatedly
    let prev;
    do {
      prev = url;
      url = url.replace(/\/+$/, '').replace(/\.json$/i, '').replace(/\/+$/, '');
    } while (url !== prev);

    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || !parsed.hostname) return '';
      // Remove any query/hash fragments from base DB URL
      const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\.json$/i, '').replace(/\/+$/, '');
      return parsed.origin + cleanPath;
    } catch (_) {
      return '';
    }
  }

  function normalizeRoomCode(rawCode) {
    if (typeof rawCode !== 'string') return '';
    return rawCode
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 128);
  }

  function buildEndpoint(cfg) {
    if (!cfg || !cfg.dbUrl || !cfg.roomCode) return '';
    return cfg.dbUrl + '/rooms/' + encodeURIComponent(cfg.roomCode) + '.json';
  }

  // ---------- Base64URL (UTF-8 Safe) ----------
  function base64UrlEncode(str) {
    let bytes;
    if (typeof TextEncoder !== 'undefined') {
      bytes = new TextEncoder().encode(str);
    } else {
      const utf8 = unescape(encodeURIComponent(str));
      bytes = new Uint8Array(utf8.length);
      for (let i = 0; i < utf8.length; i++) {
        bytes[i] = utf8.charCodeAt(i);
      }
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return global
      .btoa(binary)
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  function base64UrlDecode(b64url) {
    let b64 = String(b64url || '')
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
      b64 += '=';
    }
    const binary = global.atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(escape(binary));
  }

  // ---------- Deleted Tombstones ----------
  function loadDeletedIds() {
    const raw = readJson(DELETED_KEY, []);
    if (!Array.isArray(raw)) return [];
    const seen = Object.create(null);
    const list = [];
    for (let i = 0; i < raw.length; i++) {
      const id = raw[i];
      if (typeof id === 'string' && id && !seen[id]) {
        seen[id] = true;
        list.push(id);
      }
    }
    return list.slice(-MAX_TOMBSTONES);
  }

  function saveDeletedIds(ids) {
    const seen = Object.create(null);
    const list = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (typeof id === 'string' && id && !seen[id]) {
        seen[id] = true;
        list.push(id);
      }
    }
    const capped = list.slice(-MAX_TOMBSTONES);
    writeJson(DELETED_KEY, capped);
    return capped;
  }

  // ---------- Local Tracker Data Helpers ----------
  function readLocalLogs() {
    const raw = readJson(TRACKER_LOGS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (item) {
        return item && typeof item === 'object' && typeof item.ts === 'number' && typeof item.type === 'string';
      })
      .sort(function (a, b) {
        return b.ts - a.ts;
      });
  }

  function readLocalSettings() {
    const raw = readJson(TRACKER_SETTINGS_KEY, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function readLocalFlagMap(key) {
    const raw = readJson(key, null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    const keys = Object.keys(raw);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (raw[k]) out[k] = true;
    }
    return out;
  }

  function mergeFlagMap(storageKey, remoteMap) {
    if (!remoteMap || typeof remoteMap !== 'object' || Array.isArray(remoteMap)) {
      return false;
    }
    const localRaw = readJson(storageKey, null);
    const localMap = localRaw && typeof localRaw === 'object' && !Array.isArray(localRaw) ? localRaw : {};
    const merged = {};
    let changed = false;

    const localKeys = Object.keys(localMap);
    for (let i = 0; i < localKeys.length; i++) {
      const k = localKeys[i];
      if (localMap[k]) {
        merged[k] = true;
      }
    }

    const remoteKeys = Object.keys(remoteMap);
    for (let i = 0; i < remoteKeys.length; i++) {
      const k = remoteKeys[i];
      if (remoteMap[k] && !merged[k]) {
        merged[k] = true;
        changed = true;
      }
    }

    if (changed) {
      writeJson(storageKey, merged);
    }
    return changed;
  }

  function normalizeLogsArray(raw) {
    let arr = [];
    if (Array.isArray(raw)) {
      arr = raw;
    } else if (raw && typeof raw === 'object') {
      arr = Object.keys(raw).map(function (k) {
        return raw[k];
      });
    }
    return arr.filter(function (item) {
      return item && typeof item === 'object' && typeof item.ts === 'number' && typeof item.type === 'string';
    });
  }

  // ---------- Profile API ----------
  function getProfile() {
    const raw = readJson(PROFILE_KEY, null);
    const babyName = raw && typeof raw.babyName === 'string' ? raw.babyName.trim() : '';
    return { babyName: babyName };
  }

  function setBabyName(name) {
    const babyName = typeof name === 'string' ? name.trim() : '';
    const prev = getProfile().babyName;
    writeJson(PROFILE_KEY, { babyName: babyName });
    if (babyName !== prev) {
      dispatch('newborn-profile-changed', { babyName: babyName });
    } else {
      // Still dispatch so listeners stay in sync when explicitly saved
      dispatch('newborn-profile-changed', { babyName: babyName });
    }
    const cfg = getSyncConfig();
    if (cfg.dbUrl && cfg.roomCode) {
      pushState();
    }
    return { babyName: babyName };
  }

  // ---------- Sync Config API ----------
  function getSyncConfig() {
    const raw = readJson(SYNC_CONFIG_KEY, null);
    if (!raw || typeof raw !== 'object') {
      return { dbUrl: '', roomCode: '' };
    }
    const dbUrl = normalizeDbUrl(raw.dbUrl || '');
    const roomCode = normalizeRoomCode(raw.roomCode || '');
    return { dbUrl: dbUrl, roomCode: roomCode };
  }

  function generateRoomCode() {
    const adj = ROOM_ADJECTIVES[Math.floor(Math.random() * ROOM_ADJECTIVES.length)];
    const noun = ROOM_NOUNS[Math.floor(Math.random() * ROOM_NOUNS.length)];
    const num = Math.floor(1000 + Math.random() * 9000);
    return adj + '-' + noun + '-' + num;
  }

  function setSyncConfig(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const rawDbUrl = typeof opts.dbUrl === 'string' ? opts.dbUrl.trim() : '';
    const dbUrl = rawDbUrl ? normalizeDbUrl(rawDbUrl) : DEFAULT_SYNC_SERVER;
    if (!dbUrl) {
      throw new Error('Sync server URL must be a valid https:// URL.');
    }
    const roomCode = normalizeRoomCode(opts.roomCode || '');
    if (!roomCode) {
      throw new Error('Room code must include letters or numbers (A-Z, 0-9, -, _).');
    }
    const cfg = { dbUrl: dbUrl, roomCode: roomCode };
    writeJson(SYNC_CONFIG_KEY, cfg);
    startListening();
    return cfg;
  }

  function startOneClickSync() {
    const roomCode = generateRoomCode();
    setSyncConfig({ dbUrl: DEFAULT_SYNC_SERVER, roomCode: roomCode });
    pushState();
    return {
      shareUrl: buildShareUrl(),
      roomCode: roomCode
    };
  }

  function joinByCode(rawCode) {
    const roomCode = normalizeRoomCode(typeof rawCode === 'string' ? rawCode : '');
    if (!roomCode || roomCode.length < 4 || !/^[A-Za-z0-9_-]+$/.test(roomCode)) {
      throw new Error('Room code must be at least 4 characters (letters, numbers, - or _).');
    }
    setSyncConfig({ dbUrl: DEFAULT_SYNC_SERVER, roomCode: roomCode });
    return { ok: true, roomCode: roomCode };
  }

  function stopTransport() {
    if (eventSource) {
      try {
        eventSource.close();
      } catch (_) {}
      eventSource = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function clearSync() {
    listenGeneration += 1;
    stopTransport();
    removeKey(SYNC_CONFIG_KEY);
    setStatus('disconnected', 'Not connected', null);
  }

  // ---------- Share Link & Hash Import ----------
  function buildShareUrl() {
    const cfg = getSyncConfig();
    if (!cfg.dbUrl || !cfg.roomCode) return '';
    const profile = getProfile();
    const payload = {
      roomCode: cfg.roomCode
    };
    if (cfg.dbUrl !== DEFAULT_SYNC_SERVER) {
      payload.dbUrl = cfg.dbUrl;
    }
    if (profile.babyName) {
      payload.babyName = profile.babyName;
    }
    const encoded = base64UrlEncode(JSON.stringify(payload));
    const origin = (global.location && global.location.origin) || '';
    const pathname = (global.location && global.location.pathname) || '';
    return origin + pathname + '#sync=' + encoded;
  }

  function applyHashImport() {
    if (!global.location || typeof global.location.hash !== 'string') {
      return false;
    }
    const hash = global.location.hash;
    const match = hash.match(/^#sync=([A-Za-z0-9\-_]+)$/);
    if (!match) return false;

    let decoded;
    try {
      const jsonText = base64UrlDecode(match[1]);
      decoded = JSON.parse(jsonText);
    } catch (_) {
      return false;
    }

    if (!decoded || typeof decoded !== 'object') return false;
    const rawDbUrl = typeof decoded.dbUrl === 'string' ? decoded.dbUrl.trim() : '';
    const dbUrl = rawDbUrl ? normalizeDbUrl(rawDbUrl) : DEFAULT_SYNC_SERVER;
    const roomCode = normalizeRoomCode(decoded.roomCode || '');
    if (!dbUrl || !roomCode) return false;

    if (typeof decoded.babyName === 'string' && decoded.babyName.trim()) {
      const babyName = decoded.babyName.trim();
      writeJson(PROFILE_KEY, { babyName: babyName });
      dispatch('newborn-profile-changed', { babyName: babyName });
    }

    writeJson(SYNC_CONFIG_KEY, { dbUrl: dbUrl, roomCode: roomCode });

    try {
      if (global.history && typeof global.history.replaceState === 'function') {
        const cleanUrl = (global.location.pathname || '') + (global.location.search || '');
        global.history.replaceState(null, '', cleanUrl);
      }
    } catch (_) {
      // Ignore history API restrictions
    }

    startListening();
    return true;
  }

  // ---------- Push & Merge ----------
  function pushState(opts) {
    const cfg = getSyncConfig();
    const endpoint = buildEndpoint(cfg);
    if (!endpoint) {
      return Promise.resolve(false);
    }

    const input = opts && typeof opts === 'object' ? opts : {};
    let deletedIds = loadDeletedIds();
    if (typeof input.deletedId === 'string' && input.deletedId) {
      deletedIds.push(input.deletedId);
      deletedIds = saveDeletedIds(deletedIds);
    }

    const deletedSet = Object.create(null);
    for (let i = 0; i < deletedIds.length; i++) {
      deletedSet[deletedIds[i]] = true;
    }

    const rawLogs = Array.isArray(input.trackerLogs)
      ? normalizeLogsArray(input.trackerLogs)
      : readLocalLogs();
    const trackerLogs = rawLogs
      .filter(function (entry) {
        return !(entry.id && deletedSet[entry.id]);
      })
      .sort(function (a, b) {
        return b.ts - a.ts;
      });

    const trackerSettings =
      input.trackerSettings && typeof input.trackerSettings === 'object' && !Array.isArray(input.trackerSettings)
        ? input.trackerSettings
        : readLocalSettings();

    const checklists =
      input.checklists && typeof input.checklists === 'object' && !Array.isArray(input.checklists)
        ? input.checklists
        : readLocalFlagMap(CHECKLIST_KEY);
    const watched =
      input.watched && typeof input.watched === 'object' && !Array.isArray(input.watched)
        ? input.watched
        : readLocalFlagMap(WATCHED_KEY);
    const starred =
      input.starred && typeof input.starred === 'object' && !Array.isArray(input.starred)
        ? input.starred
        : readLocalFlagMap(STARRED_KEY);

    const profile = getProfile();
    const now = Math.max(Date.now(), getLastAppliedAt() + 1);
    setLastAppliedAt(now);

    const payload = {
      babyName: profile.babyName,
      trackerLogs: trackerLogs,
      trackerSettings: trackerSettings,
      checklists: checklists,
      watched: watched,
      starred: starred,
      deletedIds: deletedIds,
      updatedAt: now
    };

    return fetch(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        if (!res.ok) {
          const msg =
            res.status === 401 || res.status === 403
              ? 'Permission denied — check sync server rules'
              : 'Sync upload failed (HTTP ' + res.status + ')';
          setStatus('error', msg);
          return false;
        }
        setStatus('connected', 'Live sync connected', Date.now());
        return true;
      })
      .catch(function () {
        setStatus('error', 'Offline — changes saved locally');
        return false;
      });
  }

  function pullAndMerge(remoteData) {
    if (!remoteData || typeof remoteData !== 'object' || Array.isArray(remoteData)) {
      return { changed: false, profileChanged: false };
    }

    let dataChanged = false;
    let profileChanged = false;

    // 1. Merge deletedIds union
    const localDeleted = loadDeletedIds();
    const remoteDeleted = Array.isArray(remoteData.deletedIds) ? remoteData.deletedIds : [];
    const mergedDeleted = saveDeletedIds(localDeleted.concat(remoteDeleted));
    const deletedSet = Object.create(null);
    for (let i = 0; i < mergedDeleted.length; i++) {
      deletedSet[mergedDeleted[i]] = true;
    }

    // 2. Merge trackerLogs by id (excluding deletedIds), picking newer updatedAt || ts
    const localLogs = readLocalLogs();
    const remoteLogs = normalizeLogsArray(remoteData.trackerLogs);

    const byId = Object.create(null);
    function entryKey(entry) {
      return entry.id ? String(entry.id) : entry.type + '_' + entry.ts;
    }
    function entryFreshness(entry) {
      if (typeof entry.updatedAt === 'number' && !isNaN(entry.updatedAt)) {
        return entry.updatedAt;
      }
      return typeof entry.ts === 'number' ? entry.ts : 0;
    }

    for (let i = 0; i < localLogs.length; i++) {
      const entry = localLogs[i];
      if (entry.id && deletedSet[entry.id]) continue;
      byId[entryKey(entry)] = entry;
    }

    for (let i = 0; i < remoteLogs.length; i++) {
      const entry = remoteLogs[i];
      if (entry.id && deletedSet[entry.id]) continue;
      const key = entryKey(entry);
      const existing = byId[key];
      if (!existing || entryFreshness(entry) > entryFreshness(existing)) {
        byId[key] = entry;
      }
    }

    const mergedLogs = Object.keys(byId)
      .map(function (k) {
        return byId[k];
      })
      .sort(function (a, b) {
        return b.ts - a.ts;
      });

    const prevLogsJson = JSON.stringify(localLogs);
    const nextLogsJson = JSON.stringify(mergedLogs);
    if (prevLogsJson !== nextLogsJson) {
      writeJson(TRACKER_LOGS_KEY, mergedLogs);
      dataChanged = true;
    }

    // 3. Apply remote trackerSettings & babyName if remote updatedAt > local lastAppliedAt
    const remoteUpdatedAt =
      typeof remoteData.updatedAt === 'number' && !isNaN(remoteData.updatedAt)
        ? remoteData.updatedAt
        : 0;
    const lastAppliedAt = getLastAppliedAt();

    if (remoteUpdatedAt > lastAppliedAt) {
      if (
        remoteData.trackerSettings &&
        typeof remoteData.trackerSettings === 'object' &&
        !Array.isArray(remoteData.trackerSettings)
      ) {
        const localSettings = readLocalSettings();
        const mergedSettings = Object.assign({}, localSettings, remoteData.trackerSettings);
        if (JSON.stringify(localSettings) !== JSON.stringify(mergedSettings)) {
          writeJson(TRACKER_SETTINGS_KEY, mergedSettings);
          dataChanged = true;
        }
      }

      if (typeof remoteData.babyName === 'string' && remoteData.babyName.trim()) {
        const remoteName = remoteData.babyName.trim();
        const localName = getProfile().babyName;
        if (remoteName !== localName) {
          writeJson(PROFILE_KEY, { babyName: remoteName });
          profileChanged = true;
          dataChanged = true;
        }
      }

      setLastAppliedAt(remoteUpdatedAt);
    }

    // 3b. Merge checklists, watched, and starred flag maps (union truthy flags)
    if (mergeFlagMap(CHECKLIST_KEY, remoteData.checklists)) {
      dataChanged = true;
    }
    if (mergeFlagMap(WATCHED_KEY, remoteData.watched)) {
      dataChanged = true;
    }
    if (mergeFlagMap(STARRED_KEY, remoteData.starred)) {
      dataChanged = true;
    }

    // 4. Dispatch change events
    if (dataChanged) {
      dispatch('newborn-sync-updated', { profileChanged: profileChanged });
    }
    if (profileChanged) {
      dispatch('newborn-profile-changed', { babyName: getProfile().babyName });
    }

    return { changed: dataChanged, profileChanged: profileChanged };
  }

  // ---------- Live Listening (SSE + 15s Polling Fallback) ----------
  function fetchAndSyncOnce(endpoint, gen, connectedMessage) {
    return fetch(endpoint, { cache: 'no-store' })
      .then(function (res) {
        if (gen !== listenGeneration) return null;
        if (!res.ok) {
          const msg =
            res.status === 401 || res.status === 403
              ? 'Permission denied — check sync server rules'
              : 'Sync failed (HTTP ' + res.status + ')';
          setStatus('error', msg);
          return null;
        }
        return res.json().then(function (remoteData) {
          if (gen !== listenGeneration) return null;
          if (remoteData == null) {
            return pushState().then(function (ok) {
              if (gen !== listenGeneration) return null;
              if (ok) {
                setStatus('connected', connectedMessage || 'Live sync connected', Date.now());
              }
              return null;
            });
          }
          pullAndMerge(remoteData);
          setStatus('connected', connectedMessage || 'Live sync connected', Date.now());
          return remoteData;
        });
      })
      .catch(function () {
        if (gen !== listenGeneration) return null;
        setStatus('error', 'Offline — retrying sync...');
        return null;
      });
  }

  function startPollingFallback(endpoint, gen) {
    if (gen !== listenGeneration) return;
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      if (gen !== listenGeneration) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      fetchAndSyncOnce(endpoint, gen, 'Synced (polling)');
    }, POLL_INTERVAL_MS);
  }

  function openEventSource(endpoint, gen) {
    if (gen !== listenGeneration) return;
    if (typeof global.EventSource !== 'function') {
      startPollingFallback(endpoint, gen);
      return;
    }

    try {
      const es = new global.EventSource(endpoint);
      eventSource = es;

      es.onopen = function () {
        if (gen !== listenGeneration) {
          try {
            es.close();
          } catch (_) {}
          return;
        }
        setStatus('connected', 'Live sync connected', status.lastSyncedAt || Date.now());
      };

      es.addEventListener('put', function (ev) {
        if (gen !== listenGeneration) return;
        try {
          const msg = JSON.parse(ev.data);
          if (!msg || typeof msg !== 'object') return;
          if (msg.path === '/') {
            if (msg.data != null && typeof msg.data === 'object') {
              pullAndMerge(msg.data);
            }
            setStatus('connected', 'Live sync connected', Date.now());
          } else {
            fetchAndSyncOnce(endpoint, gen, 'Live sync connected');
          }
        } catch (_) {
          // Ignore malformed SSE payloads
        }
      });

      es.addEventListener('patch', function (ev) {
        if (gen !== listenGeneration) return;
        try {
          const msg = JSON.parse(ev.data);
          if (!msg || typeof msg !== 'object') return;
          if (msg.path === '/' && msg.data && typeof msg.data === 'object') {
            pullAndMerge(msg.data);
            setStatus('connected', 'Live sync connected', Date.now());
          } else {
            fetchAndSyncOnce(endpoint, gen, 'Live sync connected');
          }
        } catch (_) {
          // Ignore malformed SSE payloads
        }
      });

      es.addEventListener('cancel', function () {
        if (gen !== listenGeneration) return;
        try {
          es.close();
        } catch (_) {}
        if (eventSource === es) eventSource = null;
        setStatus('error', 'Sync access revoked');
        startPollingFallback(endpoint, gen);
      });

      es.addEventListener('auth_revoked', function () {
        if (gen !== listenGeneration) return;
        try {
          es.close();
        } catch (_) {}
        if (eventSource === es) eventSource = null;
        setStatus('error', 'Sync access revoked');
        startPollingFallback(endpoint, gen);
      });

      es.onerror = function () {
        if (gen !== listenGeneration) return;
        try {
          es.close();
        } catch (_) {}
        if (eventSource === es) eventSource = null;
        setStatus('error', 'Live stream interrupted — switching to 15s polling');
        startPollingFallback(endpoint, gen);
      };
    } catch (_) {
      startPollingFallback(endpoint, gen);
    }
  }

  function startListening() {
    const cfg = getSyncConfig();
    const endpoint = buildEndpoint(cfg);
    listenGeneration += 1;
    const gen = listenGeneration;
    stopTransport();

    if (!endpoint) {
      setStatus('disconnected', 'Not connected', null);
      return false;
    }

    setStatus('connecting', 'Connecting to family sync...');

    fetchAndSyncOnce(endpoint, gen, 'Live sync connected').then(function () {
      if (gen !== listenGeneration) return;
      openEventSource(endpoint, gen);
    });

    return true;
  }

  // ---------- Web Push Alerts ----------
  function urlBase64ToUint8Array(base64String) {
    const str = String(base64String || '');
    const padding = '='.repeat((4 - (str.length % 4)) % 4);
    const base64 = (str + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = global.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function isPushSupported() {
    return (
      typeof global.navigator !== 'undefined' &&
      'serviceWorker' in global.navigator &&
      'PushManager' in global &&
      'Notification' in global
    );
  }

  function isPushEnabled() {
    try {
      return Boolean(global.localStorage && global.localStorage.getItem(PUSH_ENABLED_KEY) === 'true');
    } catch (_) {
      return false;
    }
  }

  async function enablePushAlerts() {
    if (!isPushSupported()) {
      throw new Error('Lock-screen alerts are not supported in this browser.');
    }

    let cfg = getSyncConfig();
    if (!cfg.dbUrl || !cfg.roomCode) {
      startOneClickSync();
      cfg = getSyncConfig();
    }
    if (!cfg.dbUrl || !cfg.roomCode) {
      throw new Error('Could not configure sync room for push alerts.');
    }

    let permission = global.Notification.permission;
    if (permission !== 'granted') {
      permission = await global.Notification.requestPermission();
    }
    if (permission !== 'granted' || global.Notification.permission !== 'granted') {
      throw new Error('Notification permission denied. Please allow notifications in browser settings.');
    }

    const keyRes = await fetch(cfg.dbUrl + '/vapid-public-key', { cache: 'no-store' });
    if (!keyRes.ok) {
      throw new Error('Failed to fetch push key (HTTP ' + keyRes.status + ').');
    }
    const keyData = await keyRes.json();
    const publicKey = keyData && keyData.publicKey;
    if (!publicKey || typeof publicKey !== 'string') {
      throw new Error('Push server did not return a valid VAPID public key.');
    }

    const applicationServerKey = urlBase64ToUint8Array(publicKey);
    const reg = await global.navigator.serviceWorker.ready;
    if (!reg || !reg.pushManager) {
      throw new Error('Service worker push manager is not available.');
    }
    if (typeof reg.update === 'function') {
      await reg.update().catch(() => {});
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey
      });
    }

    const subEndpoint = cfg.dbUrl + '/rooms/' + encodeURIComponent(cfg.roomCode) + '/subscribe';
    const subRes = await fetch(subEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() })
    });
    if (!subRes.ok) {
      throw new Error('Failed to register push subscription (HTTP ' + subRes.status + ').');
    }

    try {
      if (global.localStorage) {
        global.localStorage.setItem(PUSH_ENABLED_KEY, 'true');
      }
    } catch (_) {}

    await pushState({});
    return { ok: true };
  }

  async function disablePushAlerts() {
    const cfg = getSyncConfig();
    if (typeof global.navigator !== 'undefined' && 'serviceWorker' in global.navigator) {
      try {
        const reg = await global.navigator.serviceWorker.ready;
        const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          const endpoint = sub.endpoint;
          try {
            await sub.unsubscribe();
          } catch (_) {}
          if (cfg.dbUrl && cfg.roomCode && endpoint) {
            const unsubUrl = cfg.dbUrl + '/rooms/' + encodeURIComponent(cfg.roomCode) + '/unsubscribe';
            try {
              await fetch(unsubUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint: endpoint })
              });
            } catch (_) {}
          }
        }
      } catch (_) {}
    }

    removeKey(PUSH_ENABLED_KEY);
    return { ok: true };
  }

  async function sendTestPush(delaySeconds = 0) {
    if (!isPushSupported()) {
      throw new Error('Lock-screen alerts are not supported in this browser.');
    }

    let cfg = getSyncConfig();
    let reg = await global.navigator.serviceWorker.ready;
    if (reg && typeof reg.update === 'function') {
      await reg.update().catch(() => {});
    }
    let sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;

    if (global.Notification.permission !== 'granted' || !isPushEnabled() || !cfg.dbUrl || !cfg.roomCode || !sub) {
      await enablePushAlerts();
      cfg = getSyncConfig();
      reg = await global.navigator.serviceWorker.ready;
      if (reg && typeof reg.update === 'function') {
        await reg.update().catch(() => {});
      }
      sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    }

    if (global.Notification.permission !== 'granted') {
      throw new Error('Notification permission denied. Please allow notifications in browser settings.');
    }

    if (!cfg.dbUrl || !cfg.roomCode) {
      throw new Error('Could not configure sync room for push alerts.');
    }
    if (!sub) {
      throw new Error('No active push subscription. Please allow notifications and try again.');
    }

    const delay = Number(delaySeconds) || 0;
    const testUrl = cfg.dbUrl + '/rooms/' + encodeURIComponent(cfg.roomCode) + '/test-push';
    const res = await fetch(testUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), delaySeconds: delay })
    });
    if (!res.ok) {
      let errMsg = 'Test alert failed (HTTP ' + res.status + ').';
      try {
        const errData = await res.json();
        if (errData && errData.error) errMsg = errData.error;
      } catch (_) {}
      throw new Error(errMsg);
    }
    try {
      return await res.json();
    } catch (_) {
      return { ok: true };
    }
  }

  // ---------- Native Android Alarm Bridge ----------
  function getNativeAlarm() {
    return global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.FeedAlarm
      ? global.Capacitor.Plugins.FeedAlarm
      : null;
  }

  // ---------- Reset ----------
  function resetAll() {
    removeKey(PROFILE_KEY);
    removeKey(DELETED_KEY);
    removeKey(SYNC_META_KEY);
    removeKey(PUSH_ENABLED_KEY);
    dispatch('newborn-profile-changed', { babyName: '' });
  }

  global.FamilySync = {
    DEFAULT_SYNC_SERVER: DEFAULT_SYNC_SERVER,
    getProfile: getProfile,
    setBabyName: setBabyName,
    getSyncConfig: getSyncConfig,
    setSyncConfig: setSyncConfig,
    generateRoomCode: generateRoomCode,
    startOneClickSync: startOneClickSync,
    joinByCode: joinByCode,
    clearSync: clearSync,
    getStatus: getStatus,
    buildShareUrl: buildShareUrl,
    applyHashImport: applyHashImport,
    pushState: pushState,
    pullAndMerge: pullAndMerge,
    startListening: startListening,
    isPushSupported: isPushSupported,
    isPushEnabled: isPushEnabled,
    enablePushAlerts: enablePushAlerts,
    disablePushAlerts: disablePushAlerts,
    sendTestPush: sendTestPush,
    getNativeAlarm: getNativeAlarm,
    resetAll: resetAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
