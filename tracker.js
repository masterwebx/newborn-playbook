(function () {
  'use strict';

  const LOGS_KEY = 'baby_tracker_logs_v1';
  const SETTINGS_KEY = 'baby_tracker_settings_v1';
  const STYLE_ID = 'tracker-inline-styles';

  const DEFAULT_SETTINGS = {
    intervalMinutes: 180, // 3h default, adaptable as baby grows
    alertsEnabled: false,
    pinnedNotification: false,
    lastAlertedFeedId: null
  };

  const INTERVAL_PRESETS = [
    { label: '2h', minutes: 120 },
    { label: '2.5h', minutes: 150 },
    { label: '3h', minutes: 180 },
    { label: '3.5h', minutes: 210 },
    { label: '4h', minutes: 240 }
  ];

  const BOTTLE_OZ_PRESETS = [1, 1.5, 2, 2.5, 3, 4];
  const FEED_DURATION_PRESETS = [10, 15, 30, 45, 60];
  const FEED_NOTE_CHIPS = [
    'All good',
    'Crying',
    "Couldn't feed",
    'Spit-up',
    'Sleepy',
    'Great latch',
    'Gassy'
  ];
  const POOP_COLOR_CHIPS = ['Meconium / Dark', 'Green', 'Yellow / Seedy', 'Blowout'];
  const EARLIER_TIME_PRESETS = [
    { label: '15m ago', minutes: 15 },
    { label: '30m ago', minutes: 30 },
    { label: '45m ago', minutes: 45 },
    { label: '1h ago', minutes: 60 },
    { label: '1.5h ago', minutes: 90 },
    { label: '2h ago', minutes: 120 }
  ];

  // Module-scoped UI state
  let activeContainer = null;
  let tickTimer = null;
  let pinNotifTimer = null;
  let toastTimer = null;
  let isApplyingRemoteSync = false;
  let syncListenersBound = false;
  let openCustomInterval = false;
  let showPreFeedDetails = false;
  let showEarlierFeedModal = false;
  let openDayKeys = {}; // { 'YYYY-MM-DD': boolean }
  let editingEntryId = null;
  let recentFeedId = null; // recently logged feed eligible for quick-tagging
  let recentPoopId = null; // recently logged poop/both diaper eligible for quick-tagging
  let alertBannerText = null;
  let pushBusy = false;

  // Draft pre-feed details (optional, never blocks 1-tap Fed Now)
  let feedDraft = createEmptyFeedDraft();
  let earlierFeedDraft = createEmptyEarlierFeedDraft();

  function createEmptyFeedDraft() {
    return {
      method: '', // '', 'breast', 'bottle'
      side: '', // 'Left', 'Right', 'Both'
      oz: 2,
      bottleType: 'Breast Milk', // 'Breast Milk' | 'Formula'
      durationMin: null,
      tags: [],
      note: ''
    };
  }

  function createEmptyEarlierFeedDraft(defaultMinutesAgo) {
    const minsAgo = typeof defaultMinutesAgo === 'number' ? defaultMinutesAgo : 30;
    return {
      ts: Date.now() - minsAgo * 60 * 1000,
      presetMins: minsAgo,
      method: '', // '', 'breast', 'bottle'
      side: '', // 'Left', 'Right', 'Both'
      oz: 2,
      bottleType: 'Breast Milk', // 'Breast Milk' | 'Formula'
      durationMin: null,
      tags: [],
      note: ''
    };
  }

  // ---------- Profile & Native Alarm Helpers ----------
  function getBabyName() {
    try {
      return (window.FamilySync?.getProfile?.()?.babyName || '').trim();
    } catch (_) {
      return '';
    }
  }

  function getNativeAlarm() {
    return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.FeedAlarm
      ? window.Capacitor.Plugins.FeedAlarm
      : null;
  }

  function syncNativeFeedAlarm() {
    const nativeAlarm = getNativeAlarm();
    if (!nativeAlarm) return;
    const logs = loadLogs();
    const settings = loadSettings();
    const lastFeed = getLastFeed(logs);
    if (!lastFeed) {
      try {
        nativeAlarm.cancelFeedAlarm?.().catch?.(() => {});
      } catch (_) {}
      return;
    }
    const nextFeedTs = lastFeed.ts + settings.intervalMinutes * 60 * 1000;
    if (nextFeedTs > Date.now() && typeof nativeAlarm.scheduleFeedAlarm === 'function') {
      const babyName = getBabyName();
      try {
        nativeAlarm
          .scheduleFeedAlarm({
            triggerAtMs: nextFeedTs,
            title: babyName ? '🍼 Time to feed ' + babyName + '!' : '🍼 Time for next feed!',
            body: 'Tap to open tracker and log the feed.'
          })
          ?.catch?.(() => {});
      } catch (_) {}
    }
  }

  async function handleStopNativeAlarm() {
    const nativeAlarm = getNativeAlarm();
    if (!nativeAlarm) return;
    try {
      if (typeof nativeAlarm.stopRinging === 'function') {
        await nativeAlarm.stopRinging();
      }
      if (typeof nativeAlarm.cancelFeedAlarm === 'function') {
        await nativeAlarm.cancelFeedAlarm();
      }
      showToast('🔕 Alarm stopped & cancelled');
    } catch (_) {
      showToast('Could not cancel native alarm');
    }
  }

  // ---------- Storage Helpers ----------
  function loadLogs() {
    try {
      const raw = localStorage.getItem(LOGS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && typeof item.ts === 'number' && typeof item.type === 'string')
        .sort((a, b) => b.ts - a.ts);
    } catch (_) {
      return [];
    }
  }

  function saveLogs(logs, deletedId) {
    const sorted = logs.slice().sort((a, b) => b.ts - a.ts);
    try {
      localStorage.setItem(LOGS_KEY, JSON.stringify(sorted));
    } catch (_) {
      // Ignore storage quota / private mode errors gracefully
    }
    if (!isApplyingRemoteSync) {
      try {
        window.FamilySync?.pushState?.({
          trackerLogs: sorted,
          trackerSettings: loadSettings(),
          deletedId: deletedId
        });
      } catch (_) {}
    }
    return sorted;
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return Object.assign({}, DEFAULT_SETTINGS);
      const parsed = JSON.parse(raw);
      return {
        intervalMinutes:
          typeof parsed.intervalMinutes === 'number' &&
          parsed.intervalMinutes >= 30 &&
          parsed.intervalMinutes <= 480
            ? Math.round(parsed.intervalMinutes)
            : DEFAULT_SETTINGS.intervalMinutes,
        alertsEnabled: Boolean(parsed.alertsEnabled),
        pinnedNotification: Boolean(parsed.pinnedNotification),
        lastAlertedFeedId: parsed.lastAlertedFeedId || null
      };
    } catch (_) {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (_) {
      // Ignore storage errors
    }
    if (!isApplyingRemoteSync) {
      try {
        window.FamilySync?.pushState?.({
          trackerLogs: loadLogs(),
          trackerSettings: loadSettings()
        });
      } catch (_) {}
    }
  }

  function genId() {
    return 'bt_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  // ---------- Formatting Helpers ----------
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function formatHms(ms) {
    const totalSec = Math.max(0, Math.floor(Math.abs(ms) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function formatDurationShort(ms, showSecondsWhenUnder15m) {
    const absMs = Math.max(0, Math.abs(ms));
    const totalSec = Math.floor(absMs / 1000);
    const totalMin = Math.floor(totalSec / 60);
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    const secs = totalSec % 60;

    if (showSecondsWhenUnder15m && totalMin < 15) {
      if (totalMin === 0) return secs + 's';
      return mins + 'm ' + (secs < 10 ? '0' : '') + secs + 's';
    }
    if (hours === 0 && mins === 0) return 'just now';
    if (hours === 0) return mins + 'm';
    if (mins === 0) return hours + 'h';
    return hours + 'h ' + mins + 'm';
  }

  function formatIntervalLabel(minutes) {
    if (minutes % 60 === 0) return minutes / 60 + 'h';
    if (minutes % 30 === 0) return (minutes / 60).toFixed(1) + 'h';
    if (minutes > 60) {
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return h + 'h ' + m + 'm';
    }
    return minutes + 'm';
  }

  function getDayKey(ts) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function formatDayHeading(dayKey) {
    const todayKey = getDayKey(Date.now());
    const yesterdayKey = getDayKey(Date.now() - 86400000);
    const parts = dayKey.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    const shortDate = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    if (dayKey === todayKey) return 'Today · ' + shortDate;
    if (dayKey === yesterdayKey) return 'Yesterday · ' + shortDate;
    return shortDate;
  }

  function toDatetimeLocalValue(ts) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const h = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return y + '-' + m + '-' + day + 'T' + h + ':' + min;
  }

  function formatIcsUtc(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return (
      d.getUTCFullYear() +
      pad(d.getUTCMonth() + 1) +
      pad(d.getUTCDate()) +
      'T' +
      pad(d.getUTCHours()) +
      pad(d.getUTCMinutes()) +
      pad(d.getUTCSeconds()) +
      'Z'
    );
  }

  function downloadNextFeedIcs(nextFeedTs) {
    const nowUtc = formatIcsUtc(Date.now());
    const startUtc = formatIcsUtc(nextFeedTs);
    const endUtc = formatIcsUtc(nextFeedTs + 15 * 60 * 1000);
    const uid = 'baby-feed-' + nextFeedTs + '@welcomehomebaby';
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Welcome Home Baby//Feed Tracker//EN',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      'UID:' + uid,
      'DTSTAMP:' + nowUtc,
      'DTSTART:' + startUtc,
      'DTEND:' + endUtc,
      'SUMMARY:Next Baby Feed',
      'DESCRIPTION:Scheduled next feed reminder from Welcome Home, Baby.',
      'BEGIN:VALARM',
      'TRIGGER:PT0M',
      'ACTION:DISPLAY',
      'DESCRIPTION:Time for baby\'s next feed',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'next-baby-feed.ics';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function playGentleChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const notes = [523.25, 659.25, 783.99]; // C5 -> E5 -> G5 soft lullaby triad
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const start = ctx.currentTime + idx * 0.18;
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.14, start + 0.05);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.55);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.6);
      });
      setTimeout(() => {
        try {
          ctx.close();
        } catch (_) {}
      }, 1500);
    } catch (_) {
      // Ignore Web Audio errors on restricted devices
    }
  }

  function showNotificationSafe(title, options) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      return Promise.resolve(false);
    }
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      return navigator.serviceWorker.ready
        .then((reg) => {
          if (reg && typeof reg.showNotification === 'function') {
            return reg.showNotification(title, options).then(() => true);
          }
          new Notification(title, options);
          return true;
        })
        .catch(() => {
          try {
            new Notification(title, options);
            return true;
          } catch (_) {
            return false;
          }
        });
    }
    try {
      new Notification(title, options);
      return Promise.resolve(true);
    } catch (_) {
      return Promise.resolve(false);
    }
  }

  function closePinnedNotification() {
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready
        .then((reg) => {
          if (reg && typeof reg.getNotifications === 'function') {
            return reg.getNotifications({ tag: 'baby-feed-timer' }).then((list) => {
              list.forEach((n) => {
                try {
                  n.close();
                } catch (_) {}
              });
            });
          }
        })
        .catch(() => {});
    }
  }

  function triggerFeedDueAlert(lastFeed, settings) {
    playGentleChime();
    const babyName = getBabyName();
    alertBannerText =
      (babyName ? `Time for ${babyName}'s next feed` : "Time for baby's next feed") +
      ' (due ' +
      formatTime(lastFeed.ts + settings.intervalMinutes * 60000) +
      ').';

    showNotificationSafe(babyName ? `🍼 ${babyName}'s Next Feed` : '🍼 Next Baby Feed', {
      body: 'It has been ' + formatIntervalLabel(settings.intervalMinutes) + ' since the last feed.',
      tag: 'baby-feed-timer',
      silent: false,
      renotify: true,
      requireInteraction: true
    });
  }

  function updatePinnedNotification() {
    const settings = loadSettings();
    if (!settings.pinnedNotification) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;

    const logs = loadLogs();
    const lastFeed = getLastFeed(logs);
    if (!lastFeed) {
      closePinnedNotification();
      return;
    }

    const babyName = getBabyName();
    const now = Date.now();
    const nextFeedTs = lastFeed.ts + settings.intervalMinutes * 60 * 1000;
    const remainingMs = nextFeedTs - now;
    const nextTimeText = formatTime(nextFeedTs);

    if (remainingMs <= 0) {
      if (settings.lastAlertedFeedId !== lastFeed.id) {
        settings.lastAlertedFeedId = lastFeed.id;
        saveSettings(settings);
        triggerFeedDueAlert(lastFeed, settings);
      } else {
        const overText = formatDurationShort(-remainingMs, false);
        const title =
          overText === 'just now'
            ? (babyName
                ? `🍼 ${babyName}'s feed due now (${nextTimeText})`
                : `🍼 Feed due now (${nextTimeText})`)
            : (babyName
                ? `🍼 ${babyName}'s feed overdue by ${overText} (due ${nextTimeText})`
                : `🍼 Feed overdue by ${overText} (due ${nextTimeText})`);
        showNotificationSafe(title, {
          body: 'Last fed at ' + formatTime(lastFeed.ts) + ' · Every ' + formatIntervalLabel(settings.intervalMinutes),
          tag: 'baby-feed-timer',
          silent: true,
          renotify: false,
          requireInteraction: true
        });
      }
      return;
    }

    const inText = formatDurationShort(remainingMs, false);
    const title = babyName
      ? `🍼 ${babyName}'s next feed at ${nextTimeText} (in ${inText})`
      : `🍼 Next feed at ${nextTimeText} (in ${inText})`;
    showNotificationSafe(title, {
      body: 'Last fed at ' + formatTime(lastFeed.ts) + ' · Every ' + formatIntervalLabel(settings.intervalMinutes),
      tag: 'baby-feed-timer',
      silent: true,
      renotify: false,
      requireInteraction: true
    });
  }

  function clearPinNotifTimer() {
    if (pinNotifTimer) {
      clearInterval(pinNotifTimer);
      pinNotifTimer = null;
    }
  }

  function ensurePinNotifTimer() {
    const settings = loadSettings();
    if (!settings.pinnedNotification) {
      clearPinNotifTimer();
      return;
    }
    if (!pinNotifTimer) {
      pinNotifTimer = setInterval(updatePinnedNotification, 60000);
    }
  }

  function vibrateLight() {
    try {
      if (navigator.vibrate) navigator.vibrate(18);
    } catch (_) {}
  }

  // ---------- Analytics & Derived Data ----------
  function getLastFeed(logs) {
    for (let i = 0; i < logs.length; i++) {
      if (logs[i].type === 'feed') return logs[i];
    }
    return null;
  }

  function getLastBreastSide(logs) {
    for (let i = 0; i < logs.length; i++) {
      const entry = logs[i];
      if (entry.type === 'feed' && entry.method === 'breast' && entry.side) {
        return entry.side;
      }
    }
    return null;
  }

  function computeWindowStats(logs, sinceTs, untilTs) {
    const end = untilTs || Date.now();
    const subset = logs.filter((l) => l.ts >= sinceTs && l.ts <= end);
    const feeds = subset.filter((l) => l.type === 'feed').sort((a, b) => a.ts - b.ts);
    let wet = 0;
    let poop = 0;
    let totalOz = 0;
    let bottleCount = 0;
    let breastCount = 0;
    let totalDurationMin = 0;
    let durationCount = 0;
    const poopColors = {};

    subset.forEach((l) => {
      if (l.type === 'wet') wet += 1;
      else if (l.type === 'poop') poop += 1;
      else if (l.type === 'both') {
        wet += 1;
        poop += 1;
      } else if (l.type === 'feed') {
        if (l.method === 'bottle') {
          bottleCount += 1;
          if (typeof l.oz === 'number' && !isNaN(l.oz)) totalOz += l.oz;
        } else if (l.method === 'breast') {
          breastCount += 1;
        }
        if (typeof l.durationMin === 'number' && !isNaN(l.durationMin) && l.durationMin > 0) {
          totalDurationMin += l.durationMin;
          durationCount += 1;
        }
      }
      if ((l.type === 'poop' || l.type === 'both') && l.poopColor) {
        poopColors[l.poopColor] = (poopColors[l.poopColor] || 0) + 1;
      }
    });

    let avgGapMs = null;
    if (feeds.length >= 2) {
      let sumGaps = 0;
      for (let i = 1; i < feeds.length; i++) {
        sumGaps += feeds[i].ts - feeds[i - 1].ts;
      }
      avgGapMs = sumGaps / (feeds.length - 1);
    }

    return {
      feedCount: feeds.length,
      wetCount: wet,
      poopCount: poop,
      totalOz: Math.round(totalOz * 10) / 10,
      bottleCount: bottleCount,
      breastCount: breastCount,
      avgDurationMin: durationCount > 0 ? Math.round(totalDurationMin / durationCount) : null,
      avgGapMs: avgGapMs,
      poopColors: poopColors
    };
  }

  function buildPediatricianSummaryText(logs, settings) {
    const now = Date.now();
    const last24 = computeWindowStats(logs, now - 24 * 60 * 60 * 1000, now);
    const lastFeed = getLastFeed(logs);
    const lines = [];

    const babyName = getBabyName();
    lines.push(babyName ? `${babyName} — Pediatrician Summary` : 'Baby — Pediatrician Summary');
    lines.push('Generated: ' + new Date(now).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
    lines.push('');
    lines.push('LAST 24 HOURS:');
    let feedLine = '- Feeds: ' + last24.feedCount;
    if (last24.avgGapMs != null) {
      feedLine += ' (avg gap ' + formatDurationShort(last24.avgGapMs, false) + ')';
    }
    if (last24.totalOz > 0) {
      feedLine += ' | Bottles: ' + last24.totalOz + ' oz';
    }
    if (last24.avgDurationMin != null) {
      feedLine += ' | Avg duration: ' + last24.avgDurationMin + 'm';
    }
    if (last24.breastCount > 0 && last24.bottleCount > 0) {
      feedLine += ' (' + last24.breastCount + ' breast, ' + last24.bottleCount + ' bottle)';
    }
    lines.push(feedLine);
    lines.push('- Wet Diapers: ' + last24.wetCount);

    let poopLine = '- Poop Diapers: ' + last24.poopCount;
    const colorKeys = Object.keys(last24.poopColors);
    if (colorKeys.length > 0) {
      poopLine += ' (' + colorKeys.map((c) => last24.poopColors[c] + ' ' + c).join(', ') + ')';
    }
    lines.push(poopLine);

    if (lastFeed) {
      const durPart =
        typeof lastFeed.durationMin === 'number' && lastFeed.durationMin > 0
          ? ' · ' + lastFeed.durationMin + 'm'
          : '';
      lines.push(
        '- Last Feed: ' +
          formatTime(lastFeed.ts) +
          durPart +
          ' (' +
          formatDurationShort(now - lastFeed.ts, false) +
          ' ago)'
      );
    }
    lines.push('- Target Feed Interval: every ' + formatIntervalLabel(settings.intervalMinutes));
    lines.push('');
    lines.push('3-DAY BREAKDOWN:');

    for (let offset = 0; offset < 3; offset++) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - offset);
      const start = d.getTime();
      const end = start + 24 * 60 * 60 * 1000 - 1;
      const stats = computeWindowStats(logs, start, end);
      const label =
        offset === 0
          ? 'Today'
          : offset === 1
          ? 'Yesterday'
          : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      let dayLine =
        '- ' +
        label +
        ': ' +
        stats.feedCount +
        ' feeds, ' +
        stats.wetCount +
        ' wet, ' +
        stats.poopCount +
        ' poop';
      if (stats.totalOz > 0) dayLine += ' (' + stats.totalOz + ' oz bottle)';
      if (stats.avgDurationMin != null) dayLine += ' · avg ' + stats.avgDurationMin + 'm';
      lines.push(dayLine);
    }

    return lines.join('\n');
  }

  function describeEntry(entry) {
    if (entry.type === 'feed') {
      const parts = [];
      if (entry.method === 'breast') {
        parts.push('Breast' + (entry.side ? ' · ' + entry.side : ''));
      } else if (entry.method === 'bottle') {
        const ozPart = typeof entry.oz === 'number' ? entry.oz + ' oz' : 'Bottle';
        parts.push('Bottle · ' + ozPart + (entry.bottleType ? ' (' + entry.bottleType + ')' : ''));
      } else {
        parts.push('Feed');
      }
      if (typeof entry.durationMin === 'number' && entry.durationMin > 0) {
        parts.push(entry.durationMin + 'm');
      }
      if (Array.isArray(entry.tags) && entry.tags.length > 0) {
        parts.push(entry.tags.join(', '));
      }
      if (entry.note) parts.push(entry.note);
      return parts.join(' · ');
    }
    if (entry.type === 'wet') {
      return entry.note ? 'Wet diaper · ' + entry.note : 'Wet diaper';
    }
    if (entry.type === 'poop') {
      const parts = ['Poop diaper'];
      if (entry.poopColor) parts.push(entry.poopColor);
      if (entry.note) parts.push(entry.note);
      return parts.join(' · ');
    }
    if (entry.type === 'both') {
      const parts = ['Wet + Poop'];
      if (entry.poopColor) parts.push(entry.poopColor);
      if (entry.note) parts.push(entry.note);
      return parts.join(' · ');
    }
    return 'Entry';
  }

  function entryIcon(type) {
    if (type === 'feed') return '🍼';
    if (type === 'wet') return '💧';
    if (type === 'poop') return '💩';
    if (type === 'both') return '💧💩';
    return '•';
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (_) {}
    document.body.removeChild(ta);
  }

  // ---------- Toast ----------
  function showToast(msg) {
    if (!activeContainer) return;
    let el = activeContainer.querySelector('#bt-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.classList.remove('is-visible');
    }, 2400);
  }

  // ---------- Styles (injected once) ----------
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .bt-wrap {
        max-width: 720px;
        margin: 0 auto;
        padding: 16px 16px 28px;
        display: flex;
        flex-direction: column;
        gap: 16px;
        color: var(--ink, #23211E);
      }

      .bt-card {
        background: var(--surface, #FFFFFF);
        border: 1px solid var(--border, #E9E1D5);
        border-radius: var(--radius, 20px);
        padding: 18px;
        box-shadow: 0 2px 10px rgba(35, 33, 30, 0.04);
      }

      /* Hero Feed Card */
      .bt-hero {
        background: var(--surface-sage, #EDF3EF);
        border-color: rgba(56, 89, 77, 0.22);
        transition: background-color 0.25s ease, border-color 0.25s ease;
      }
      .bt-hero.is-empty {
        background: var(--surface, #FFFFFF);
        border-color: var(--border, #E9E1D5);
      }
      .bt-hero.is-due-soon {
        background: var(--surface-amber, #FCF5E6);
        border-color: rgba(166, 114, 30, 0.35);
      }
      .bt-hero.is-overdue {
        background: var(--surface-red, #FDF2F2);
        border-color: rgba(180, 56, 56, 0.35);
      }

      .bt-hero-top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 12px;
      }

      .bt-eyebrow {
        font-size: 0.74rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: var(--sage, #38594D);
      }
      .bt-hero.is-due-soon .bt-eyebrow { color: var(--amber, #A6721E); }
      .bt-hero.is-overdue .bt-eyebrow { color: var(--red, #B43838); }

      .bt-active-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
        font-size: 0.74rem;
        font-weight: 700;
        letter-spacing: 0.02em;
        color: var(--sage, #38594D);
        background: rgba(255, 255, 255, 0.85);
        border: 1px solid rgba(56, 89, 77, 0.24);
        padding: 4px 10px;
        border-radius: 999px;
      }
      .bt-active-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--sage, #38594D);
        box-shadow: 0 0 0 2px rgba(56, 89, 77, 0.22);
      }
      .bt-hero.is-due-soon .bt-active-badge {
        color: var(--amber, #A6721E);
        border-color: rgba(166, 114, 30, 0.32);
      }
      .bt-hero.is-due-soon .bt-active-dot {
        background: var(--amber, #A6721E);
        box-shadow: 0 0 0 2px rgba(166, 114, 30, 0.24);
      }
      .bt-hero.is-overdue .bt-active-badge {
        color: var(--red, #B43838);
        border-color: rgba(180, 56, 56, 0.32);
      }
      .bt-hero.is-overdue .bt-active-dot {
        background: var(--red, #B43838);
        box-shadow: 0 0 0 2px rgba(180, 56, 56, 0.24);
      }

      .bt-last-fed {
        font-size: 0.92rem;
        color: var(--ink-muted, #58544E);
        margin-top: 2px;
      }

      .bt-countdown {
        font-family: 'Fraunces', Georgia, serif;
        font-size: 1.55rem;
        line-height: 1.22;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: var(--ink, #23211E);
        margin: 4px 0 14px;
        letter-spacing: -0.015em;
      }
      .bt-hero.is-due-soon .bt-countdown { color: #7C5210; }
      .bt-hero.is-overdue .bt-countdown { color: var(--red, #B43838); }

      .bt-side-nudge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 0.82rem;
        font-weight: 600;
        color: var(--sage, #38594D);
        background: rgba(255, 255, 255, 0.78);
        border: 1px solid rgba(56, 89, 77, 0.18);
        padding: 5px 11px;
        border-radius: 999px;
        margin-bottom: 12px;
      }

      .bt-alert-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        background: var(--surface, #FFFFFF);
        border: 1.5px solid var(--amber, #A6721E);
        border-radius: 14px;
        padding: 10px 14px;
        margin-bottom: 12px;
        font-size: 0.88rem;
        font-weight: 600;
        color: #7C5210;
      }
      .bt-alert-dismiss {
        border: none;
        background: var(--surface-amber, #FCF5E6);
        color: #7C5210;
        font-weight: 700;
        font-size: 0.78rem;
        padding: 5px 10px;
        border-radius: 999px;
        cursor: pointer;
      }

      /* Primary 1-tap Fed Now Button */
      .bt-fed-btn {
        width: 100%;
        min-height: 60px;
        border: none;
        border-radius: 16px;
        background: var(--sage, #38594D);
        color: #FFFFFF;
        font-family: inherit;
        font-size: 1.15rem;
        font-weight: 700;
        letter-spacing: -0.01em;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        box-shadow: 0 6px 18px rgba(56, 89, 77, 0.24);
        transition: transform 0.1s ease, background-color 0.15s ease;
        touch-action: manipulation;
      }
      .bt-fed-btn:hover { background: var(--sage-hover, #2C483E); }
      .bt-fed-btn:active { transform: scale(0.98); }

      /* Secondary 1-handed Log Earlier Feed Button */
      .bt-earlier-btn {
        width: 100%;
        min-height: 48px;
        margin-top: 10px;
        border: 1.5px solid rgba(56, 89, 77, 0.32);
        border-radius: 14px;
        background: rgba(255, 255, 255, 0.9);
        color: var(--sage, #38594D);
        font-family: inherit;
        font-size: 0.96rem;
        font-weight: 700;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        transition: transform 0.1s ease, background-color 0.15s ease, border-color 0.15s ease;
        touch-action: manipulation;
      }
      .bt-earlier-btn:hover {
        background: var(--surface, #FFFFFF);
        border-color: var(--sage, #38594D);
      }
      .bt-earlier-btn:active { transform: scale(0.98); }

      /* Quick post-log or pre-log details */
      .bt-quick-bar {
        margin-top: 12px;
        background: rgba(255, 255, 255, 0.76);
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 14px;
        padding: 11px 12px;
      }

      .bt-quick-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 0.82rem;
        font-weight: 600;
        color: var(--ink-muted, #58544E);
      }

      .bt-link-btn {
        border: none;
        background: transparent;
        color: var(--sage, #38594D);
        font-family: inherit;
        font-size: 0.82rem;
        font-weight: 700;
        padding: 4px 6px;
        cursor: pointer;
        border-radius: 8px;
      }
      .bt-link-btn:hover { background: rgba(56, 89, 77, 0.08); }

      .bt-chip-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 7px;
        margin-top: 9px;
      }

      .bt-chip-prefix {
        font-size: 0.78rem;
        font-weight: 700;
        color: var(--ink-soft, #878178);
        margin-right: 1px;
      }

      .bt-chip {
        border: 1px solid var(--border, #E9E1D5);
        background: var(--surface, #FFFFFF);
        color: var(--ink, #23211E);
        font-family: inherit;
        font-size: 0.83rem;
        font-weight: 600;
        padding: 7px 12px;
        border-radius: 999px;
        cursor: pointer;
        transition: all 0.14s ease;
        touch-action: manipulation;
      }
      .bt-chip.is-active {
        background: var(--sage, #38594D);
        border-color: var(--sage, #38594D);
        color: #FFFFFF;
      }
      .bt-chip.is-suggested {
        border-color: var(--sage, #38594D);
        background: var(--surface-sage, #EDF3EF);
        color: var(--sage, #38594D);
      }

      .bt-note-input {
        width: 100%;
        margin-top: 9px;
        padding: 9px 12px;
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 11px;
        background: var(--surface, #FFFFFF);
        color: var(--ink, #23211E);
        font-family: inherit;
        font-size: 0.88rem;
      }
      .bt-note-input:focus {
        outline: 2px solid rgba(56, 89, 77, 0.28);
        border-color: var(--sage, #38594D);
      }

      /* Interval & Timer Controls */
      .bt-divider {
        height: 1px;
        background: rgba(35, 33, 30, 0.08);
        margin: 14px 0;
      }

      .bt-row-label {
        font-size: 0.78rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--ink-soft, #878178);
        margin-bottom: 8px;
      }

      .bt-pill-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }

      .bt-pill {
        border: 1px solid var(--border, #E9E1D5);
        background: rgba(255, 255, 255, 0.85);
        color: var(--ink-muted, #58544E);
        font-family: inherit;
        font-size: 0.83rem;
        font-weight: 600;
        padding: 7px 11px;
        border-radius: 999px;
        cursor: pointer;
        touch-action: manipulation;
      }
      .bt-pill.is-active {
        background: var(--ink, #23211E);
        border-color: var(--ink, #23211E);
        color: #FFFFFF;
      }

      .bt-custom-interval {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 10px;
      }
      .bt-custom-interval input {
        width: 92px;
        padding: 7px 10px;
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 10px;
        font-family: inherit;
        font-size: 0.9rem;
        background: var(--surface, #FFFFFF);
      }

      .bt-timer-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 12px;
      }

      .bt-timer-btn {
        flex: 1 1 170px;
        min-height: 44px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        padding: 9px 14px;
        border-radius: 12px;
        border: 1px solid rgba(56, 89, 77, 0.25);
        background: var(--surface, #FFFFFF);
        color: var(--sage, #38594D);
        font-family: inherit;
        font-size: 0.88rem;
        font-weight: 700;
        text-decoration: none;
        cursor: pointer;
        touch-action: manipulation;
      }
      .bt-timer-btn:hover { background: var(--surface-warm, #F4EDE2); }
      .bt-timer-btn.is-on {
        background: var(--sage, #38594D);
        border-color: var(--sage, #38594D);
        color: #FFFFFF;
      }
      .bt-timer-btn.is-on:hover { background: var(--sage-hover, #2C483E); }
      .bt-timer-btn:disabled,
      .bt-alert-toggle:disabled {
        opacity: 0.65;
        cursor: wait;
      }

      .bt-alert-toggle {
        flex: 0 1 auto;
        min-height: 44px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 9px 13px;
        border-radius: 12px;
        border: 1px solid var(--border, #E9E1D5);
        background: var(--surface, #FFFFFF);
        color: var(--ink-muted, #58544E);
        font-family: inherit;
        font-size: 0.84rem;
        font-weight: 600;
        cursor: pointer;
        touch-action: manipulation;
      }
      .bt-alert-toggle.is-on {
        background: var(--sage, #38594D);
        border-color: var(--sage, #38594D);
        color: #FFFFFF;
      }

      .bt-timer-hint {
        font-size: 0.76rem;
        color: var(--ink-soft, #878178);
        margin-top: 7px;
        line-height: 1.35;
      }

      /* Diaper Card */
      .bt-section-title {
        font-family: 'Fraunces', Georgia, serif;
        font-size: 1.12rem;
        font-weight: 600;
        margin: 0 0 12px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }

      .bt-diaper-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 10px;
      }

      .bt-diaper-btn {
        min-height: 68px;
        border-radius: 16px;
        border: 1.5px solid var(--border, #E9E1D5);
        background: var(--surface-warm, #F4EDE2);
        color: var(--ink, #23211E);
        font-family: inherit;
        font-size: 0.94rem;
        font-weight: 700;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        cursor: pointer;
        transition: transform 0.1s ease, background-color 0.15s ease;
        touch-action: manipulation;
      }
      .bt-diaper-btn:active { transform: scale(0.96); }
      .bt-diaper-btn.is-wet { background: #EDF5FA; border-color: #CFE3F0; }
      .bt-diaper-btn.is-poop { background: var(--surface-amber, #FCF5E6); border-color: #EBD8B3; }
      .bt-diaper-btn.is-both { background: var(--surface-blush, #FAF0EC); border-color: #EAD0C6; }
      .bt-diaper-emoji { font-size: 1.35rem; line-height: 1; }

      /* Pediatrician 24h Summary */
      .bt-stats-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 10px;
        margin-bottom: 14px;
      }

      .bt-stat-box {
        background: var(--surface-warm, #F4EDE2);
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 15px;
        padding: 12px 10px;
        text-align: center;
      }
      .bt-stat-num {
        font-family: 'Fraunces', Georgia, serif;
        font-size: 1.7rem;
        font-weight: 600;
        line-height: 1.1;
        color: var(--ink, #23211E);
      }
      .bt-stat-label {
        font-size: 0.78rem;
        font-weight: 700;
        color: var(--ink-muted, #58544E);
        margin-top: 3px;
      }
      .bt-stat-sub {
        font-size: 0.72rem;
        color: var(--ink-soft, #878178);
        margin-top: 3px;
        line-height: 1.3;
      }

      .bt-copy-btn {
        width: 100%;
        min-height: 46px;
        border-radius: 13px;
        border: 1.5px solid var(--sage, #38594D);
        background: var(--surface-sage, #EDF3EF);
        color: var(--sage, #38594D);
        font-family: inherit;
        font-size: 0.92rem;
        font-weight: 700;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        touch-action: manipulation;
      }
      .bt-copy-btn:hover { background: #E1ECE5; }

      /* Day-by-Day Collapsible History */
      .bt-day-group {
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 15px;
        overflow: hidden;
        margin-top: 10px;
        background: var(--surface, #FFFFFF);
      }

      .bt-day-header {
        width: 100%;
        border: none;
        background: var(--surface-warm, #F4EDE2);
        color: var(--ink, #23211E);
        padding: 11px 14px;
        font-family: inherit;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        cursor: pointer;
        text-align: left;
      }
      .bt-day-title {
        font-size: 0.9rem;
        font-weight: 700;
      }
      .bt-day-meta {
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--ink-muted, #58544E);
      }

      .bt-log-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }

      .bt-log-item {
        width: 100%;
        border: none;
        border-top: 1px solid var(--border, #E9E1D5);
        background: var(--surface, #FFFFFF);
        padding: 11px 14px;
        display: flex;
        align-items: center;
        gap: 11px;
        text-align: left;
        cursor: pointer;
        font-family: inherit;
        color: var(--ink, #23211E);
      }
      .bt-log-item:hover { background: var(--bg, #FBF8F3); }
      .bt-log-icon {
        font-size: 1.15rem;
        width: 30px;
        text-align: center;
        flex-shrink: 0;
      }
      .bt-log-body {
        flex: 1;
        min-width: 0;
      }
      .bt-log-desc {
        font-size: 0.9rem;
        font-weight: 600;
        color: var(--ink, #23211E);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bt-log-time {
        font-size: 0.78rem;
        color: var(--ink-soft, #878178);
        margin-top: 1px;
      }
      .bt-log-edit-hint {
        font-size: 0.76rem;
        font-weight: 600;
        color: var(--ink-soft, #878178);
        flex-shrink: 0;
      }

      .bt-empty-log {
        text-align: center;
        padding: 18px 12px;
        font-size: 0.88rem;
        color: var(--ink-soft, #878178);
      }

      /* Edit Modal Sheet */
      .bt-modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(35, 33, 30, 0.48);
        z-index: 120;
        display: flex;
        align-items: flex-end;
        justify-content: center;
        padding: 12px;
      }
      @media (min-width: 600px) {
        .bt-modal-backdrop { align-items: center; }
      }

      .bt-modal {
        width: 100%;
        max-width: 480px;
        max-height: 88vh;
        overflow-y: auto;
        background: var(--surface, #FFFFFF);
        border-radius: 22px;
        padding: 20px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.22);
      }

      .bt-modal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 14px;
      }
      .bt-modal-title {
        font-family: 'Fraunces', Georgia, serif;
        font-size: 1.18rem;
        font-weight: 600;
        margin: 0;
      }
      .bt-close-btn {
        border: none;
        background: var(--surface-warm, #F4EDE2);
        color: var(--ink, #23211E);
        width: 34px;
        height: 34px;
        border-radius: 999px;
        font-size: 1.1rem;
        cursor: pointer;
      }

      .bt-field {
        margin-bottom: 14px;
      }
      .bt-field-label {
        display: block;
        font-size: 0.78rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--ink-soft, #878178);
        margin-bottom: 6px;
      }

      .bt-datetime-input {
        width: 100%;
        min-height: 46px;
        padding: 10px 12px;
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 12px;
        font-family: inherit;
        font-size: 16px;
        background: var(--bg, #FBF8F3);
        color: var(--ink, #23211E);
      }

      .bt-field-hint {
        font-size: 0.78rem;
        color: var(--ink-soft, #878178);
        margin-top: 6px;
      }

      .bt-modal-actions {
        display: flex;
        gap: 10px;
        margin-top: 18px;
      }
      .bt-btn-save {
        flex: 1;
        min-height: 46px;
        border: none;
        border-radius: 13px;
        background: var(--sage, #38594D);
        color: #FFFFFF;
        font-family: inherit;
        font-size: 0.94rem;
        font-weight: 700;
        cursor: pointer;
        touch-action: manipulation;
      }
      .bt-btn-cancel {
        min-height: 46px;
        padding: 0 16px;
        border: 1px solid var(--border, #E9E1D5);
        border-radius: 13px;
        background: var(--surface-warm, #F4EDE2);
        color: var(--ink-muted, #58544E);
        font-family: inherit;
        font-size: 0.9rem;
        font-weight: 700;
        cursor: pointer;
        touch-action: manipulation;
      }
      .bt-btn-delete {
        min-height: 46px;
        padding: 0 16px;
        border: 1px solid rgba(180, 56, 56, 0.35);
        border-radius: 13px;
        background: var(--surface-red, #FDF2F2);
        color: var(--red, #B43838);
        font-family: inherit;
        font-size: 0.9rem;
        font-weight: 700;
        cursor: pointer;
      }

      /* Floating Toast */
      .bt-toast {
        position: fixed;
        left: 50%;
        bottom: calc(84px + env(safe-area-inset-bottom, 0px));
        transform: translateX(-50%) translateY(16px);
        background: var(--ink, #23211E);
        color: #FFFFFF;
        font-size: 0.86rem;
        font-weight: 600;
        padding: 10px 16px;
        border-radius: 999px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease, transform 0.2s ease;
        z-index: 150;
        white-space: nowrap;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
      }
      .bt-toast.is-visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }

      .bt-oz-stepper {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 4px;
      }
      .bt-oz-step {
        width: 30px;
        height: 30px;
        border-radius: 999px;
        border: 1px solid var(--border, #E9E1D5);
        background: var(--surface, #FFFFFF);
        font-weight: 700;
        cursor: pointer;
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- Cross-Tab Next Feed Helper ----------
  function getNextFeedInfo() {
    const logs = loadLogs();
    const settings = loadSettings();
    const lastFeed = getLastFeed(logs);
    if (!lastFeed) {
      return {
        active: false,
        nextAt: null,
        remainingMs: 0,
        overdue: false,
        shortText: ''
      };
    }

    const now = Date.now();
    const nextAt = lastFeed.ts + settings.intervalMinutes * 60 * 1000;
    const remainingMs = nextAt - now;
    const overdue = remainingMs <= 0;
    const shortText = overdue ? '+' + formatHms(-remainingMs) : formatHms(remainingMs);

    return {
      active: true,
      nextAt: nextAt,
      remainingMs: remainingMs,
      overdue: overdue,
      shortText: shortText
    };
  }

  // ---------- Live Tick (updates countdown without destroying DOM) ----------
  function clearTick() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateHeroLive() {
    if (!activeContainer || !document.body.contains(activeContainer)) {
      clearTick();
      return;
    }

    const logs = loadLogs();
    const settings = loadSettings();
    const lastFeed = getLastFeed(logs);
    const now = Date.now();

    const heroEl = activeContainer.querySelector('#bt-hero-card');
    const lastFedEl = activeContainer.querySelector('#bt-last-fed-text');
    const countdownEl = activeContainer.querySelector('#bt-countdown-text');
    const eyebrowEl = activeContainer.querySelector('#bt-hero-eyebrow');
    const badgeEl = activeContainer.querySelector('#bt-timer-active-badge');
    const timerBtn = activeContainer.querySelector('#bt-timer-btn');

    if (!heroEl || !lastFedEl || !countdownEl || !eyebrowEl) return;

    heroEl.classList.remove('is-empty', 'is-due-soon', 'is-overdue');

    let timerSeconds = settings.intervalMinutes * 60;
    let nextFeedTs = now + timerSeconds * 1000;

    const babyName = getBabyName();

    if (!lastFeed) {
      heroEl.classList.add('is-empty');
      eyebrowEl.textContent = babyName ? `${babyName}'s Next Feed` : 'Next Feed';
      lastFedEl.textContent = 'No feeds logged yet';
      countdownEl.textContent = babyName ? `Tap below when ${babyName} eats` : 'Tap below when baby eats';
      if (badgeEl) badgeEl.style.display = 'none';
    } else {
      if (badgeEl) badgeEl.style.display = 'inline-flex';

      const elapsedMs = Math.max(0, now - lastFeed.ts);
      nextFeedTs = lastFeed.ts + settings.intervalMinutes * 60 * 1000;
      const remainingMs = nextFeedTs - now;

      const agoText = formatDurationShort(elapsedMs, false);
      lastFedEl.textContent =
        'Last fed ' +
        (agoText === 'just now' ? 'just now' : agoText + ' ago') +
        ' at ' +
        formatTime(lastFeed.ts);

      if (remainingMs <= 0) {
        heroEl.classList.add('is-overdue');
        eyebrowEl.textContent = babyName ? `${babyName}'s Feed Overdue` : 'Feed Overdue';
        countdownEl.textContent =
          'Overdue by ' + formatHms(-remainingMs) + ' · was due ' + formatTime(nextFeedTs);
        timerSeconds = settings.intervalMinutes * 60;

        // Fire non-silent alert notification + gentle chime once per feed cycle
        if (
          (settings.alertsEnabled || settings.pinnedNotification) &&
          settings.lastAlertedFeedId !== lastFeed.id
        ) {
          settings.lastAlertedFeedId = lastFeed.id;
          saveSettings(settings);
          triggerFeedDueAlert(lastFeed, settings);
          renderTracker();
          return;
        }
      } else if (remainingMs <= 15 * 60 * 1000) {
        heroEl.classList.add('is-due-soon');
        eyebrowEl.textContent = babyName ? `${babyName}'s Next Feed Soon` : 'Next Feed Soon';
        countdownEl.textContent =
          formatHms(remainingMs) + ' left · next at ' + formatTime(nextFeedTs);
        timerSeconds = Math.max(60, Math.round(remainingMs / 1000));
      } else {
        eyebrowEl.textContent = babyName ? `${babyName}'s Next Feed` : 'Next Feed';
        countdownEl.textContent =
          formatHms(remainingMs) + ' left · next at ' + formatTime(nextFeedTs);
        timerSeconds = Math.max(60, Math.round(remainingMs / 1000));
      }
    }

    if (timerBtn) {
      timerBtn.setAttribute('data-next-ts', String(nextFeedTs));
    }
  }

  function startTick() {
    clearTick();
    updateHeroLive();
    tickTimer = setInterval(updateHeroLive, 1000);
  }

  // ---------- Actions ----------
  function logFeedNow() {
    vibrateLight();
    const logs = loadLogs();
    const now = Date.now();
    const entry = {
      id: genId(),
      type: 'feed',
      ts: now,
      updatedAt: now,
      method: feedDraft.method || '',
      side: feedDraft.method === 'breast' ? feedDraft.side || '' : '',
      oz: feedDraft.method === 'bottle' ? feedDraft.oz : null,
      bottleType: feedDraft.method === 'bottle' ? feedDraft.bottleType || 'Breast Milk' : '',
      durationMin: typeof feedDraft.durationMin === 'number' ? feedDraft.durationMin : null,
      tags: feedDraft.tags.slice(),
      note: (feedDraft.note || '').trim()
    };
    logs.unshift(entry);
    saveLogs(logs);

    recentFeedId = entry.id;
    alertBannerText = null;
    feedDraft = createEmptyFeedDraft();
    showPreFeedDetails = false;

    const todayKey = getDayKey(entry.ts);
    openDayKeys[todayKey] = true;

    updatePinnedNotification();
    ensurePinNotifTimer();
    syncNativeFeedAlarm();
    renderTracker();
    showToast('🍼 Feed logged at ' + formatTime(entry.ts));
  }

  function updateRecentFeed(patch) {
    if (!recentFeedId) return;
    const logs = loadLogs();
    const item = logs.find((l) => l.id === recentFeedId);
    if (!item) return;
    Object.assign(item, patch, { updatedAt: Date.now() });
    saveLogs(logs);
    renderTracker();
  }

  function logDiaper(kind) {
    vibrateLight();
    const logs = loadLogs();
    const now = Date.now();
    const entry = {
      id: genId(),
      type: kind, // 'wet' | 'poop' | 'both'
      ts: now,
      updatedAt: now,
      poopColor: '',
      note: ''
    };
    logs.unshift(entry);
    saveLogs(logs);

    if (kind === 'poop' || kind === 'both') {
      recentPoopId = entry.id;
    } else {
      recentPoopId = null;
    }

    openDayKeys[getDayKey(entry.ts)] = true;
    renderTracker();

    const label = kind === 'wet' ? '💧 Wet diaper' : kind === 'poop' ? '💩 Poop diaper' : '💧💩 Wet + Poop';
    showToast(label + ' logged');
  }

  function updateRecentPoopColor(color) {
    if (!recentPoopId) return;
    const logs = loadLogs();
    const item = logs.find((l) => l.id === recentPoopId);
    if (!item) return;
    item.poopColor = item.poopColor === color ? '' : color;
    item.updatedAt = Date.now();
    saveLogs(logs);
    renderTracker();
    showToast(item.poopColor ? 'Tagged: ' + item.poopColor : 'Tag cleared');
  }

  function setIntervalMinutes(mins) {
    const clean = Math.max(30, Math.min(480, Math.round(mins)));
    const settings = loadSettings();
    settings.intervalMinutes = clean;
    settings.lastAlertedFeedId = null;
    saveSettings(settings);
    openCustomInterval = false;
    updatePinnedNotification();
    syncNativeFeedAlarm();
    renderTracker();
    showToast('Feed interval set to ' + formatIntervalLabel(clean));
  }

  function togglePinnedNotification() {
    const settings = loadSettings();
    if (settings.pinnedNotification) {
      settings.pinnedNotification = false;
      saveSettings(settings);
      clearPinNotifTimer();
      closePinnedNotification();
      renderTracker();
      showToast('📌 Pinned timer notification off');
      return;
    }

    if (typeof Notification === 'undefined') {
      showToast('Notifications are not supported in this browser');
      return;
    }

    const enablePin = () => {
      const fresh = loadSettings();
      fresh.pinnedNotification = true;
      saveSettings(fresh);
      ensurePinNotifTimer();
      const hasFeed = Boolean(getLastFeed(loadLogs()));
      if (hasFeed) {
        updatePinnedNotification();
        showToast('📌 Timer pinned to notification shade');
      } else {
        showToast('📌 Pin ready — log a feed to show timer');
      }
      renderTracker();
    };

    if (Notification.permission === 'granted') {
      enablePin();
      return;
    }

    if (Notification.permission === 'denied') {
      showToast('Allow notifications in browser settings to pin timer');
      return;
    }

    try {
      const permResult = Notification.requestPermission();
      if (permResult && typeof permResult.then === 'function') {
        permResult
          .then((status) => {
            if (status === 'granted') {
              enablePin();
            } else {
              showToast('Notification permission needed to pin timer');
            }
          })
          .catch(() => {
            showToast('Could not enable notification permission');
          });
      }
    } catch (_) {
      showToast('Could not request notification permission');
    }
  }

  function isPushAlertsEnabled() {
    try {
      return Boolean(window.FamilySync && typeof window.FamilySync.isPushEnabled === 'function' && window.FamilySync.isPushEnabled());
    } catch (_) {
      return false;
    }
  }

  async function togglePushAlerts() {
    if (pushBusy) return;
    if (!window.FamilySync || typeof window.FamilySync.enablePushAlerts !== 'function') {
      showToast('Lock-screen alerts are not available');
      return;
    }
    if (typeof window.FamilySync.isPushSupported === 'function' && !window.FamilySync.isPushSupported()) {
      showToast('Lock-screen alerts are not supported in this browser');
      return;
    }

    pushBusy = true;
    renderTracker();
    let toastMsg = '';
    try {
      if (isPushAlertsEnabled()) {
        await window.FamilySync.disablePushAlerts();
        toastMsg = '🔕 Lock-Screen Alerts turned off';
      } else {
        await window.FamilySync.enablePushAlerts();
        toastMsg = '🔔 Lock-Screen Alerts enabled!';
      }
    } catch (err) {
      toastMsg = (err && err.message) || 'Could not update Lock-Screen Alerts';
    } finally {
      pushBusy = false;
      renderTracker();
      if (toastMsg) showToast(toastMsg);
    }
  }

  async function handleSendTestPush() {
    if (pushBusy) return;
    if (!window.FamilySync || typeof window.FamilySync.sendTestPush !== 'function') {
      showToast('Test alerts are not available');
      return;
    }

    pushBusy = true;
    renderTracker();
    let toastMsg = '';
    try {
      await window.FamilySync.sendTestPush();
      toastMsg = '🔔 Test alert sent! Check your notifications';
    } catch (err) {
      toastMsg = (err && err.message) || 'Could not send test alert';
    } finally {
      pushBusy = false;
      renderTracker();
      if (toastMsg) showToast(toastMsg);
    }
  }

  function deleteEntry(id) {
    const logs = loadLogs().filter((l) => l.id !== id);
    saveLogs(logs, id);
    if (recentFeedId === id) recentFeedId = null;
    if (recentPoopId === id) recentPoopId = null;
    if (editingEntryId === id) editingEntryId = null;
    updatePinnedNotification();
    syncNativeFeedAlarm();
    renderTracker();
    showToast('Entry deleted');
  }

  // ---------- Render Helpers ----------
  function renderQuickFeedDetailsMarkup(target, isPostLog, lastBreastSide) {
    const method = target.method || '';
    const side = target.side || '';
    const oz = typeof target.oz === 'number' ? target.oz : 2;
    const bottleType = target.bottleType || 'Breast Milk';
    const durationMin = typeof target.durationMin === 'number' ? target.durationMin : null;
    const tags = Array.isArray(target.tags) ? target.tags : [];
    const note = target.note || '';
    const suggestedSide = lastBreastSide === 'Left' ? 'Right' : lastBreastSide === 'Right' ? 'Left' : '';
    const scope = isPostLog ? 'post' : 'pre';

    return `
      <div class="bt-chip-row">
        <button type="button" class="bt-chip ${method === 'breast' ? 'is-active' : ''}" data-action="feed-method" data-scope="${scope}" data-value="breast">🤱 Breast</button>
        <button type="button" class="bt-chip ${method === 'bottle' ? 'is-active' : ''}" data-action="feed-method" data-scope="${scope}" data-value="bottle">🍼 Bottle</button>
      </div>
      ${
        method === 'breast'
          ? `
        <div class="bt-chip-row">
          ${['Left', 'Right', 'Both']
            .map((s) => {
              const cls =
                side === s
                  ? 'is-active'
                  : !side && suggestedSide === s
                  ? 'is-suggested'
                  : '';
              return `<button type="button" class="bt-chip ${cls}" data-action="feed-side" data-scope="${scope}" data-value="${s}">${s}${
                !side && suggestedSide === s ? ' ★' : ''
              }</button>`;
            })
            .join('')}
        </div>`
          : ''
      }
      ${
        method === 'bottle'
          ? `
        <div class="bt-chip-row">
          ${BOTTLE_OZ_PRESETS.map(
            (val) =>
              `<button type="button" class="bt-chip ${oz === val ? 'is-active' : ''}" data-action="feed-oz" data-scope="${scope}" data-value="${val}">${val} oz</button>`
          ).join('')}
          <span class="bt-oz-stepper">
            <button type="button" class="bt-oz-step" data-action="feed-oz-step" data-scope="${scope}" data-delta="-0.5" aria-label="Decrease ounces">−</button>
            <strong style="font-size:0.84rem;min-width:38px;text-align:center;">${oz} oz</strong>
            <button type="button" class="bt-oz-step" data-action="feed-oz-step" data-scope="${scope}" data-delta="0.5" aria-label="Increase ounces">+</button>
          </span>
        </div>
        <div class="bt-chip-row">
          ${['Breast Milk', 'Formula']
            .map(
              (bt) =>
                `<button type="button" class="bt-chip ${bottleType === bt ? 'is-active' : ''}" data-action="feed-btype" data-scope="${scope}" data-value="${bt}">${bt}</button>`
            )
            .join('')}
        </div>`
          : ''
      }
      <div class="bt-chip-row">
        <span class="bt-chip-prefix">⏱</span>
        ${FEED_DURATION_PRESETS.map(
          (m) =>
            `<button type="button" class="bt-chip ${durationMin === m ? 'is-active' : ''}" data-action="feed-duration" data-scope="${scope}" data-value="${m}">${m}m</button>`
        ).join('')}
      </div>
      <div class="bt-chip-row">
        ${FEED_NOTE_CHIPS.map(
          (chip) =>
            `<button type="button" class="bt-chip ${tags.indexOf(chip) !== -1 ? 'is-active' : ''}" data-action="feed-tag" data-scope="${scope}" data-value="${escapeHtml(chip)}">${escapeHtml(chip)}</button>`
        ).join('')}
      </div>
      <input
        type="text"
        class="bt-note-input"
        data-action="feed-note"
        data-scope="${scope}"
        placeholder="Optional short note (e.g. 15 min, burped well)..."
        value="${escapeHtml(note)}"
        maxlength="140"
      />
    `;
  }

  function renderEditModal(logs) {
    if (!editingEntryId) return '';
    const entry = logs.find((l) => l.id === editingEntryId);
    if (!entry) return '';

    const isFeed = entry.type === 'feed';
    const isDiaper = !isFeed;
    const tags = Array.isArray(entry.tags) ? entry.tags : [];

    return `
      <div class="bt-modal-backdrop" id="bt-edit-backdrop">
        <div class="bt-modal" role="dialog" aria-modal="true" aria-label="Edit entry">
          <div class="bt-modal-head">
            <h3 class="bt-modal-title">${entryIcon(entry.type)} Edit ${isFeed ? 'Feed' : 'Diaper'}</h3>
            <button type="button" class="bt-close-btn" data-action="close-edit" aria-label="Close">×</button>
          </div>

          <div class="bt-field">
            <label class="bt-field-label" for="bt-edit-dt">Time</label>
            <input type="datetime-local" id="bt-edit-dt" class="bt-datetime-input" value="${toDatetimeLocalValue(entry.ts)}" />
            <div class="bt-chip-row">
              <button type="button" class="bt-chip" data-action="edit-shift" data-mins="-30">−30m</button>
              <button type="button" class="bt-chip" data-action="edit-shift" data-mins="-15">−15m</button>
              <button type="button" class="bt-chip" data-action="edit-shift" data-mins="15">+15m</button>
              <button type="button" class="bt-chip" data-action="edit-shift" data-mins="now">Now</button>
            </div>
          </div>

          ${
            isFeed
              ? `
            <div class="bt-field">
              <span class="bt-field-label">Feed Type (optional)</span>
              <div class="bt-chip-row">
                <button type="button" class="bt-chip ${entry.method === 'breast' ? 'is-active' : ''}" data-action="edit-feed-method" data-value="breast">🤱 Breast</button>
                <button type="button" class="bt-chip ${entry.method === 'bottle' ? 'is-active' : ''}" data-action="edit-feed-method" data-value="bottle">🍼 Bottle</button>
                <button type="button" class="bt-chip ${!entry.method ? 'is-active' : ''}" data-action="edit-feed-method" data-value="">Unspecified</button>
              </div>
              ${
                entry.method === 'breast'
                  ? `
                <div class="bt-chip-row">
                  ${['Left', 'Right', 'Both']
                    .map(
                      (s) =>
                        `<button type="button" class="bt-chip ${entry.side === s ? 'is-active' : ''}" data-action="edit-feed-side" data-value="${s}">${s}</button>`
                    )
                    .join('')}
                </div>`
                  : ''
              }
              ${
                entry.method === 'bottle'
                  ? `
                <div class="bt-chip-row">
                  ${BOTTLE_OZ_PRESETS.map(
                    (val) =>
                      `<button type="button" class="bt-chip ${entry.oz === val ? 'is-active' : ''}" data-action="edit-feed-oz" data-value="${val}">${val} oz</button>`
                  ).join('')}
                </div>
                <div class="bt-chip-row">
                  ${['Breast Milk', 'Formula']
                    .map(
                      (bt) =>
                        `<button type="button" class="bt-chip ${(entry.bottleType || 'Breast Milk') === bt ? 'is-active' : ''}" data-action="edit-feed-btype" data-value="${bt}">${bt}</button>`
                    )
                    .join('')}
                </div>`
                  : ''
              }
            </div>
            <div class="bt-field">
              <span class="bt-field-label">Duration (optional)</span>
              <div class="bt-chip-row" style="margin-top:0;">
                ${FEED_DURATION_PRESETS.map(
                  (m) =>
                    `<button type="button" class="bt-chip ${entry.durationMin === m ? 'is-active' : ''}" data-action="edit-feed-duration" data-value="${m}">${m}m</button>`
                ).join('')}
              </div>
            </div>
            <div class="bt-field">
              <span class="bt-field-label">Quick Notes</span>
              <div class="bt-chip-row" style="margin-top:0;">
                ${FEED_NOTE_CHIPS.map(
                  (chip) =>
                    `<button type="button" class="bt-chip ${tags.indexOf(chip) !== -1 ? 'is-active' : ''}" data-action="edit-feed-tag" data-value="${escapeHtml(chip)}">${escapeHtml(chip)}</button>`
                ).join('')}
              </div>
            </div>`
              : ''
          }

          ${
            isDiaper
              ? `
            <div class="bt-field">
              <span class="bt-field-label">Diaper Type</span>
              <div class="bt-chip-row">
                <button type="button" class="bt-chip ${entry.type === 'wet' ? 'is-active' : ''}" data-action="edit-diaper-type" data-value="wet">💧 Wet</button>
                <button type="button" class="bt-chip ${entry.type === 'poop' ? 'is-active' : ''}" data-action="edit-diaper-type" data-value="poop">💩 Poop</button>
                <button type="button" class="bt-chip ${entry.type === 'both' ? 'is-active' : ''}" data-action="edit-diaper-type" data-value="both">💧💩 Both</button>
              </div>
            </div>
            ${
              entry.type === 'poop' || entry.type === 'both'
                ? `
              <div class="bt-field">
                <span class="bt-field-label">Poop Color / Note</span>
                <div class="bt-chip-row">
                  ${POOP_COLOR_CHIPS.map(
                    (c) =>
                      `<button type="button" class="bt-chip ${entry.poopColor === c ? 'is-active' : ''}" data-action="edit-poop-color" data-value="${escapeHtml(c)}">${escapeHtml(c)}</button>`
                  ).join('')}
                </div>
              </div>`
                : ''
            }`
              : ''
          }

          <div class="bt-field">
            <label class="bt-field-label" for="bt-edit-note">Notes</label>
            <input type="text" id="bt-edit-note" class="bt-note-input" style="margin-top:0;" value="${escapeHtml(entry.note || '')}" placeholder="Add any note..." maxlength="160" />
          </div>

          <div class="bt-modal-actions">
            <button type="button" class="bt-btn-delete" data-action="delete-entry" data-id="${entry.id}">Delete</button>
            <button type="button" class="bt-btn-save" data-action="save-edit">Save Changes</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderEarlierFeedModal(lastBreastSide) {
    if (!showEarlierFeedModal) return '';

    const draft = earlierFeedDraft;
    const now = Date.now();
    const method = draft.method || '';
    const side = draft.side || '';
    const oz = typeof draft.oz === 'number' ? draft.oz : 2;
    const bottleType = draft.bottleType || 'Breast Milk';
    const durationMin = typeof draft.durationMin === 'number' ? draft.durationMin : null;
    const tags = Array.isArray(draft.tags) ? draft.tags : [];
    const suggestedSide = lastBreastSide === 'Left' ? 'Right' : lastBreastSide === 'Right' ? 'Left' : '';

    return `
      <div class="bt-modal-backdrop" id="bt-earlier-backdrop">
        <div class="bt-modal" role="dialog" aria-modal="true" aria-label="Log earlier feed">
          <div class="bt-modal-head">
            <h3 class="bt-modal-title">🕐 Log Earlier Feed</h3>
            <button type="button" class="bt-close-btn" data-action="close-earlier-feed" aria-label="Close">×</button>
          </div>

          <div class="bt-field">
            <span class="bt-field-label">Quick Time</span>
            <div class="bt-chip-row" style="margin-top:0;">
              ${EARLIER_TIME_PRESETS.map(
                (p) =>
                  `<button type="button" class="bt-chip ${
                    draft.presetMins === p.minutes ? 'is-active' : ''
                  }" data-action="earlier-preset" data-mins="${p.minutes}">${p.label}</button>`
              ).join('')}
            </div>
          </div>

          <div class="bt-field">
            <label class="bt-field-label" for="bt-earlier-dt">Exact Date &amp; Time</label>
            <input
              type="datetime-local"
              id="bt-earlier-dt"
              class="bt-datetime-input"
              value="${toDatetimeLocalValue(draft.ts)}"
              max="${toDatetimeLocalValue(now)}"
            />
            <div class="bt-field-hint">Tap a chip above or pick any exact past time.</div>
          </div>

          <div class="bt-field">
            <span class="bt-field-label">Feed Details (optional)</span>
            <div class="bt-chip-row" style="margin-top:0;">
              <button type="button" class="bt-chip ${method === 'breast' ? 'is-active' : ''}" data-action="earlier-feed-method" data-value="breast">🤱 Breast</button>
              <button type="button" class="bt-chip ${method === 'bottle' ? 'is-active' : ''}" data-action="earlier-feed-method" data-value="bottle">🍼 Bottle</button>
            </div>
            ${
              method === 'breast'
                ? `
              <div class="bt-chip-row">
                ${['Left', 'Right', 'Both']
                  .map((s) => {
                    const cls =
                      side === s
                        ? 'is-active'
                        : !side && suggestedSide === s
                        ? 'is-suggested'
                        : '';
                    return `<button type="button" class="bt-chip ${cls}" data-action="earlier-feed-side" data-value="${s}">${s}${
                      !side && suggestedSide === s ? ' ★' : ''
                    }</button>`;
                  })
                  .join('')}
              </div>`
                : ''
            }
            ${
              method === 'bottle'
                ? `
              <div class="bt-chip-row">
                ${BOTTLE_OZ_PRESETS.map(
                  (val) =>
                    `<button type="button" class="bt-chip ${oz === val ? 'is-active' : ''}" data-action="earlier-feed-oz" data-value="${val}">${val} oz</button>`
                ).join('')}
                <span class="bt-oz-stepper">
                  <button type="button" class="bt-oz-step" data-action="earlier-feed-oz-step" data-delta="-0.5" aria-label="Decrease ounces">−</button>
                  <strong style="font-size:0.84rem;min-width:38px;text-align:center;">${oz} oz</strong>
                  <button type="button" class="bt-oz-step" data-action="earlier-feed-oz-step" data-delta="0.5" aria-label="Increase ounces">+</button>
                </span>
              </div>
              <div class="bt-chip-row">
                ${['Breast Milk', 'Formula']
                  .map(
                    (bt) =>
                      `<button type="button" class="bt-chip ${bottleType === bt ? 'is-active' : ''}" data-action="earlier-feed-btype" data-value="${bt}">${bt}</button>`
                  )
                  .join('')}
              </div>`
                : ''
            }
          </div>

          <div class="bt-field">
            <span class="bt-field-label">Duration (optional)</span>
            <div class="bt-chip-row" style="margin-top:0;">
              ${FEED_DURATION_PRESETS.map(
                (m) =>
                  `<button type="button" class="bt-chip ${durationMin === m ? 'is-active' : ''}" data-action="earlier-feed-duration" data-value="${m}">${m}m</button>`
              ).join('')}
            </div>
          </div>

          <div class="bt-field">
            <span class="bt-field-label">Quick Notes</span>
            <div class="bt-chip-row" style="margin-top:0;">
              ${FEED_NOTE_CHIPS.map(
                (chip) =>
                  `<button type="button" class="bt-chip ${tags.indexOf(chip) !== -1 ? 'is-active' : ''}" data-action="earlier-feed-tag" data-value="${escapeHtml(chip)}">${escapeHtml(chip)}</button>`
              ).join('')}
            </div>
          </div>

          <div class="bt-field">
            <label class="bt-field-label" for="bt-earlier-note">Note (optional)</label>
            <input
              type="text"
              id="bt-earlier-note"
              class="bt-note-input"
              style="margin-top:0;font-size:16px;"
              value="${escapeHtml(draft.note || '')}"
              placeholder="Optional note (e.g. 15 min, burped well)..."
              maxlength="160"
            />
          </div>

          <div class="bt-modal-actions">
            <button type="button" class="bt-btn-cancel" data-action="close-earlier-feed">Cancel</button>
            <button type="button" class="bt-btn-save" data-action="save-earlier-feed">Save Earlier Feed</button>
          </div>
        </div>
      </div>
    `;
  }

  // ---------- Main Render ----------
  function renderTracker() {
    if (!activeContainer) return;

    const logs = loadLogs();
    const settings = loadSettings();
    const now = Date.now();
    const lastBreastSide = getLastBreastSide(logs);
    const stats24 = computeWindowStats(logs, now - 24 * 60 * 60 * 1000, now);

    // Check if recentFeedId is still within 10 minutes
    const recentFeed =
      recentFeedId && logs.find((l) => l.id === recentFeedId && now - l.ts < 10 * 60 * 1000);
    if (!recentFeed) recentFeedId = null;

    // Check if recentPoopId is still within 5 minutes
    const recentPoop =
      recentPoopId && logs.find((l) => l.id === recentPoopId && now - l.ts < 5 * 60 * 1000);
    if (!recentPoop) recentPoopId = null;

    const isPresetInterval = INTERVAL_PRESETS.some((p) => p.minutes === settings.intervalMinutes);

    // Group logs by day
    const dayMap = {};
    const dayOrder = [];
    logs.forEach((l) => {
      const key = getDayKey(l.ts);
      if (!dayMap[key]) {
        dayMap[key] = [];
        dayOrder.push(key);
      }
      dayMap[key].push(l);
    });
    const todayKey = getDayKey(now);
    if (dayOrder.length > 0 && openDayKeys[todayKey] === undefined) {
      openDayKeys[todayKey] = true;
    }

    const sideReminderText =
      lastBreastSide === 'Left'
        ? 'Last side: Left → Start on Right'
        : lastBreastSide === 'Right'
        ? 'Last side: Right → Start on Left'
        : lastBreastSide === 'Both'
        ? 'Last side: Both'
        : '';

    const feedSubParts = [];
    if (stats24.avgGapMs != null) {
      feedSubParts.push('avg ' + formatDurationShort(stats24.avgGapMs, false));
    }
    if (stats24.avgDurationMin != null) {
      feedSubParts.push(stats24.avgDurationMin + 'm/feed');
    }
    if (stats24.totalOz > 0) {
      feedSubParts.push(stats24.totalOz + ' oz');
    }

    const pushEnabled = isPushAlertsEnabled();
    const nativeAlarm = getNativeAlarm();
    const babyName = getBabyName();

    activeContainer.innerHTML = `
      <div class="bt-wrap">
        <!-- 1. LIVE NEXT-FEED HERO CARD -->
        <section class="bt-card bt-hero" id="bt-hero-card">
          ${
            alertBannerText
              ? `
            <div class="bt-alert-banner">
              <span>🔔 ${escapeHtml(alertBannerText)}</span>
              <button type="button" class="bt-alert-dismiss" data-action="dismiss-alert">Dismiss</button>
            </div>`
              : ''
          }

          <div class="bt-hero-top">
            <div>
              <div class="bt-eyebrow" id="bt-hero-eyebrow">${babyName ? escapeHtml(babyName) + "'s Next Feed" : 'Next Feed'}</div>
              <div class="bt-last-fed" id="bt-last-fed-text">Loading…</div>
            </div>
            <span class="bt-active-badge" id="bt-timer-active-badge" style="display:none;">
              <span class="bt-active-dot" aria-hidden="true"></span>
              <span>Timer Active</span>
            </span>
          </div>

          <div class="bt-countdown" id="bt-countdown-text">—</div>

          ${
            sideReminderText
              ? `<div class="bt-side-nudge">🤱 ${escapeHtml(sideReminderText)}</div>`
              : ''
          }

          <button type="button" class="bt-fed-btn" data-action="fed-now">
            <span>🍼</span>
            <span>Fed Now</span>
          </button>

          <button type="button" class="bt-earlier-btn" data-action="open-earlier-feed">
            <span>🕐</span>
            <span>Log Earlier Feed</span>
          </button>

          <!-- Optional Quick Feed Details (before or right after logging) -->
          ${
            recentFeed
              ? `
            <div class="bt-quick-bar">
              <div class="bt-quick-header">
                <span>✓ Logged ${formatTime(recentFeed.ts)} — add optional details:</span>
                <button type="button" class="bt-link-btn" data-action="done-recent-feed">Done</button>
              </div>
              ${renderQuickFeedDetailsMarkup(recentFeed, true, lastBreastSide)}
            </div>`
              : `
            <div class="bt-quick-bar">
              <div class="bt-quick-header">
                <span>Optional feed details (side, oz, duration, notes)</span>
                <button type="button" class="bt-link-btn" data-action="toggle-pre-details">
                  ${showPreFeedDetails ? 'Hide' : '+ Add before logging'}
                </button>
              </div>
              ${showPreFeedDetails ? renderQuickFeedDetailsMarkup(feedDraft, false, lastBreastSide) : ''}
            </div>`
          }

          <div class="bt-divider"></div>

          <!-- Flexible Feed Interval Selector -->
          <div class="bt-row-label">Feed Every</div>
          <div class="bt-pill-row">
            ${INTERVAL_PRESETS.map(
              (p) =>
                `<button type="button" class="bt-pill ${
                  settings.intervalMinutes === p.minutes && !openCustomInterval ? 'is-active' : ''
                }" data-action="set-interval" data-mins="${p.minutes}">${p.label}</button>`
            ).join('')}
            <button type="button" class="bt-pill ${
              !isPresetInterval || openCustomInterval ? 'is-active' : ''
            }" data-action="toggle-custom-interval">${
              !isPresetInterval ? formatIntervalLabel(settings.intervalMinutes) + ' ✎' : 'Custom'
            }</button>
          </div>

          ${
            openCustomInterval
              ? `
            <div class="bt-custom-interval">
              <input type="number" id="bt-custom-mins" min="30" max="480" step="5" value="${settings.intervalMinutes}" aria-label="Custom minutes" />
              <span style="font-size:0.84rem;color:var(--ink-muted);">minutes</span>
              <button type="button" class="bt-chip is-active" data-action="save-custom-interval">Save</button>
            </div>`
              : ''
          }

          <!-- Lock-Screen Push Alerts, Calendar Reminder (.ics), and Notification Shade Pin -->
          <div class="bt-timer-row">
            ${
              nativeAlarm
                ? `<button type="button" class="bt-timer-btn is-on" data-action="stop-native-alarm">🔕 Stop / Cancel Alarm</button>
            <button type="button" id="bt-timer-btn" class="bt-alert-toggle" data-action="download-ics">
              📅 Calendar Alert (.ics)
            </button>`
                : `<button type="button" class="bt-timer-btn ${
                    pushEnabled ? 'is-on' : ''
                  }" data-action="toggle-push-alerts" aria-pressed="${pushEnabled ? 'true' : 'false'}" ${
                    pushBusy ? 'disabled' : ''
                  }>
              ${pushEnabled ? '🔔 Lock-Screen Alerts: ON' : '🔔 Enable Lock-Screen Alerts'}
            </button>
            ${
              pushEnabled
                ? `<button type="button" class="bt-alert-toggle" data-action="send-test-push" ${
                    pushBusy ? 'disabled' : ''
                  }>Test Alert</button>`
                : ''
            }
            <button type="button" id="bt-timer-btn" class="bt-alert-toggle" data-action="download-ics">
              📅 Calendar Alert (.ics)
            </button>
            <button type="button" class="bt-alert-toggle ${
              settings.pinnedNotification ? 'is-on' : ''
            }" data-action="toggle-pin-notif" aria-pressed="${settings.pinnedNotification ? 'true' : 'false'}">
              ${settings.pinnedNotification ? '📌 Pinned to Shade' : '📌 Pin to Shade'}
            </button>`
            }
          </div>
          <div class="bt-timer-hint">${
            nativeAlarm
              ? '✅ Native Android Alarm &amp; Lock-Screen Countdown active'
              : 'Lock-Screen Alerts fire even when your phone is locked or closed.'
          }</div>
        </section>

        <!-- 2. ONE-TAP DIAPER BUTTONS -->
        <section class="bt-card">
          <h2 class="bt-section-title">Quick Diaper Log</h2>
          <div class="bt-diaper-grid">
            <button type="button" class="bt-diaper-btn is-wet" data-action="log-diaper" data-kind="wet">
              <span class="bt-diaper-emoji">💧</span>
              <span>Wet</span>
            </button>
            <button type="button" class="bt-diaper-btn is-poop" data-action="log-diaper" data-kind="poop">
              <span class="bt-diaper-emoji">💩</span>
              <span>Poop</span>
            </button>
            <button type="button" class="bt-diaper-btn is-both" data-action="log-diaper" data-kind="both">
              <span class="bt-diaper-emoji">💧💩</span>
              <span>Both</span>
            </button>
          </div>

          ${
            recentPoop
              ? `
            <div class="bt-quick-bar" style="margin-top:12px;">
              <div class="bt-quick-header">
                <span>Tag poop (${formatTime(recentPoop.ts)}) — optional:</span>
                <button type="button" class="bt-link-btn" data-action="done-recent-poop">Done</button>
              </div>
              <div class="bt-chip-row">
                ${POOP_COLOR_CHIPS.map(
                  (c) =>
                    `<button type="button" class="bt-chip ${
                      recentPoop.poopColor === c ? 'is-active' : ''
                    }" data-action="tag-recent-poop" data-value="${escapeHtml(c)}">${escapeHtml(c)}</button>`
                ).join('')}
              </div>
            </div>`
              : ''
          }
        </section>

        <!-- 3. PEDIATRICIAN LAST 24 HOURS SUMMARY + HISTORY -->
        <section class="bt-card">
          <h2 class="bt-section-title">
            <span>Last 24 Hours</span>
            <span style="font-size:0.78rem;font-family:inherit;font-weight:600;color:var(--ink-soft);">Pediatrician View</span>
          </h2>

          <div class="bt-stats-grid">
            <div class="bt-stat-box">
              <div class="bt-stat-num">${stats24.feedCount}</div>
              <div class="bt-stat-label">Feeds</div>
              ${
                feedSubParts.length
                  ? `<div class="bt-stat-sub">${escapeHtml(feedSubParts.join(' · '))}</div>`
                  : '<div class="bt-stat-sub">24h total</div>'
              }
            </div>
            <div class="bt-stat-box">
              <div class="bt-stat-num">${stats24.wetCount}</div>
              <div class="bt-stat-label">Wet Diapers</div>
              <div class="bt-stat-sub">24h total</div>
            </div>
            <div class="bt-stat-box">
              <div class="bt-stat-num">${stats24.poopCount}</div>
              <div class="bt-stat-label">Poops</div>
              <div class="bt-stat-sub">24h total</div>
            </div>
          </div>

          <button type="button" class="bt-copy-btn" data-action="copy-summary" id="bt-copy-btn">
            <span>📋</span>
            <span>Copy Pediatrician Summary</span>
          </button>

          <div style="margin-top:16px;">
            <div class="bt-row-label">Recent Activity (tap any entry to edit)</div>
            ${
              dayOrder.length === 0
                ? `<div class="bt-empty-log">No feeds or diapers logged yet. Tap <strong>Fed Now</strong> or a diaper button above to start.</div>`
                : dayOrder
                    .map((dayKey) => {
                      const items = dayMap[dayKey];
                      const isOpen = Boolean(openDayKeys[dayKey]);
                      const dayStats = computeWindowStats(items, 0, Infinity);
                      const metaText =
                        dayStats.feedCount +
                        ' feed' +
                        (dayStats.feedCount === 1 ? '' : 's') +
                        ' · ' +
                        dayStats.wetCount +
                        ' wet · ' +
                        dayStats.poopCount +
                        ' poop';

                      return `
                        <div class="bt-day-group">
                          <button type="button" class="bt-day-header" data-action="toggle-day" data-day="${dayKey}" aria-expanded="${isOpen ? 'true' : 'false'}">
                            <span class="bt-day-title">${isOpen ? '▾' : '▸'} ${escapeHtml(formatDayHeading(dayKey))}</span>
                            <span class="bt-day-meta">${escapeHtml(metaText)}</span>
                          </button>
                          ${
                            isOpen
                              ? `
                            <ul class="bt-log-list">
                              ${items
                                .map(
                                  (entry) => `
                                <li>
                                  <button type="button" class="bt-log-item" data-action="open-edit" data-id="${entry.id}">
                                    <span class="bt-log-icon">${entryIcon(entry.type)}</span>
                                    <span class="bt-log-body">
                                      <div class="bt-log-desc">${escapeHtml(describeEntry(entry))}</div>
                                      <div class="bt-log-time">${formatTime(entry.ts)}</div>
                                    </span>
                                    <span class="bt-log-edit-hint">Edit</span>
                                  </button>
                                </li>`
                                )
                                .join('')}
                            </ul>`
                              : ''
                          }
                        </div>`;
                    })
                    .join('')
            }
          </div>
        </section>

        ${renderEditModal(logs)}
        ${renderEarlierFeedModal(lastBreastSide)}
        <div id="bt-toast" class="bt-toast" role="status" aria-live="polite"></div>
      </div>
    `;

    updateHeroLive();
  }

  // ---------- Event Delegation ----------
  function handleClick(e) {
    if (!activeContainer) return;

    // Close edit modal on backdrop click
    if (e.target && e.target.id === 'bt-edit-backdrop') {
      editingEntryId = null;
      renderTracker();
      return;
    }

    // Close earlier feed modal on backdrop click
    if (e.target && e.target.id === 'bt-earlier-backdrop') {
      showEarlierFeedModal = false;
      renderTracker();
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn || !activeContainer.contains(btn)) return;

    const action = btn.getAttribute('data-action');

    if (action === 'fed-now') {
      logFeedNow();
      return;
    }

    if (action === 'open-earlier-feed') {
      editingEntryId = null;
      earlierFeedDraft = createEmptyEarlierFeedDraft(30);
      showEarlierFeedModal = true;
      renderTracker();
      return;
    }

    if (action === 'close-earlier-feed') {
      showEarlierFeedModal = false;
      renderTracker();
      return;
    }

    if (action === 'earlier-preset') {
      const mins = parseInt(btn.getAttribute('data-mins'), 10);
      if (!isNaN(mins)) {
        const now = Date.now();
        earlierFeedDraft.ts = now - mins * 60 * 1000;
        earlierFeedDraft.presetMins = mins;
        const dtInput = activeContainer.querySelector('#bt-earlier-dt');
        if (dtInput) {
          dtInput.max = toDatetimeLocalValue(now);
          dtInput.value = toDatetimeLocalValue(earlierFeedDraft.ts);
        }
        activeContainer.querySelectorAll('[data-action="earlier-preset"]').forEach((chip) => {
          const chipMins = parseInt(chip.getAttribute('data-mins'), 10);
          chip.classList.toggle('is-active', chipMins === mins);
        });
      }
      return;
    }

    if (action === 'earlier-feed-method') {
      syncEarlierModalInputs();
      const val = btn.getAttribute('data-value') || '';
      earlierFeedDraft.method = earlierFeedDraft.method === val ? '' : val;
      if (earlierFeedDraft.method === 'bottle' && typeof earlierFeedDraft.oz !== 'number') {
        earlierFeedDraft.oz = 2;
        earlierFeedDraft.bottleType = earlierFeedDraft.bottleType || 'Breast Milk';
      }
      renderTracker();
      return;
    }

    if (action === 'earlier-feed-side') {
      syncEarlierModalInputs();
      const val = btn.getAttribute('data-value') || '';
      earlierFeedDraft.method = 'breast';
      earlierFeedDraft.side = earlierFeedDraft.side === val ? '' : val;
      renderTracker();
      return;
    }

    if (action === 'earlier-feed-oz') {
      syncEarlierModalInputs();
      const val = parseFloat(btn.getAttribute('data-value'));
      if (!isNaN(val)) {
        earlierFeedDraft.method = 'bottle';
        earlierFeedDraft.oz = val;
        renderTracker();
      }
      return;
    }

    if (action === 'earlier-feed-oz-step') {
      syncEarlierModalInputs();
      const delta = parseFloat(btn.getAttribute('data-delta'));
      if (!isNaN(delta)) {
        earlierFeedDraft.method = 'bottle';
        const current = typeof earlierFeedDraft.oz === 'number' ? earlierFeedDraft.oz : 2;
        earlierFeedDraft.oz = Math.max(0.5, Math.min(12, Math.round((current + delta) * 2) / 2));
        renderTracker();
      }
      return;
    }

    if (action === 'earlier-feed-btype') {
      syncEarlierModalInputs();
      earlierFeedDraft.method = 'bottle';
      earlierFeedDraft.bottleType = btn.getAttribute('data-value') || 'Breast Milk';
      renderTracker();
      return;
    }

    if (action === 'earlier-feed-duration') {
      syncEarlierModalInputs();
      const val = parseInt(btn.getAttribute('data-value'), 10);
      if (!isNaN(val)) {
        earlierFeedDraft.durationMin = earlierFeedDraft.durationMin === val ? null : val;
        renderTracker();
      }
      return;
    }

    if (action === 'earlier-feed-tag') {
      syncEarlierModalInputs();
      const val = btn.getAttribute('data-value');
      if (val) {
        if (!Array.isArray(earlierFeedDraft.tags)) earlierFeedDraft.tags = [];
        const idx = earlierFeedDraft.tags.indexOf(val);
        if (idx === -1) earlierFeedDraft.tags.push(val);
        else earlierFeedDraft.tags.splice(idx, 1);
        renderTracker();
      }
      return;
    }

    if (action === 'save-earlier-feed') {
      saveEarlierFeed();
      return;
    }

    if (action === 'dismiss-alert') {
      alertBannerText = null;
      renderTracker();
      return;
    }

    if (action === 'toggle-pre-details') {
      showPreFeedDetails = !showPreFeedDetails;
      renderTracker();
      return;
    }

    if (action === 'done-recent-feed') {
      recentFeedId = null;
      renderTracker();
      return;
    }

    if (action === 'done-recent-poop') {
      recentPoopId = null;
      renderTracker();
      return;
    }

    if (action === 'feed-method') {
      const scope = btn.getAttribute('data-scope');
      const val = btn.getAttribute('data-value');
      if (scope === 'post') {
        const logs = loadLogs();
        const item = logs.find((l) => l.id === recentFeedId);
        if (!item) return;
        const nextMethod = item.method === val ? '' : val;
        const patch = { method: nextMethod };
        if (nextMethod === 'bottle' && typeof item.oz !== 'number') {
          patch.oz = 2;
          patch.bottleType = item.bottleType || 'Breast Milk';
        }
        updateRecentFeed(patch);
      } else {
        feedDraft.method = feedDraft.method === val ? '' : val;
        renderTracker();
      }
      return;
    }

    if (action === 'feed-side') {
      const scope = btn.getAttribute('data-scope');
      const val = btn.getAttribute('data-value');
      if (scope === 'post') {
        const logs = loadLogs();
        const item = logs.find((l) => l.id === recentFeedId);
        if (!item) return;
        updateRecentFeed({ method: 'breast', side: item.side === val ? '' : val });
      } else {
        feedDraft.method = 'breast';
        feedDraft.side = feedDraft.side === val ? '' : val;
        renderTracker();
      }
      return;
    }

    if (action === 'feed-oz') {
      const scope = btn.getAttribute('data-scope');
      const val = parseFloat(btn.getAttribute('data-value'));
      if (scope === 'post') {
        updateRecentFeed({ method: 'bottle', oz: val });
      } else {
        feedDraft.method = 'bottle';
        feedDraft.oz = val;
        renderTracker();
      }
      return;
    }

    if (action === 'feed-oz-step') {
      const scope = btn.getAttribute('data-scope');
      const delta = parseFloat(btn.getAttribute('data-delta'));
      if (scope === 'post') {
        const logs = loadLogs();
        const item = logs.find((l) => l.id === recentFeedId);
        if (!item) return;
        const current = typeof item.oz === 'number' ? item.oz : 2;
        const next = Math.max(0.5, Math.min(12, Math.round((current + delta) * 2) / 2));
        updateRecentFeed({ method: 'bottle', oz: next });
      } else {
        feedDraft.method = 'bottle';
        feedDraft.oz = Math.max(0.5, Math.min(12, Math.round((feedDraft.oz + delta) * 2) / 2));
        renderTracker();
      }
      return;
    }

    if (action === 'feed-btype') {
      const scope = btn.getAttribute('data-scope');
      const val = btn.getAttribute('data-value');
      if (scope === 'post') {
        updateRecentFeed({ method: 'bottle', bottleType: val });
      } else {
        feedDraft.method = 'bottle';
        feedDraft.bottleType = val;
        renderTracker();
      }
      return;
    }

    if (action === 'feed-duration') {
      const scope = btn.getAttribute('data-scope');
      const val = parseInt(btn.getAttribute('data-value'), 10);
      if (isNaN(val)) return;
      if (scope === 'post') {
        const logs = loadLogs();
        const item = logs.find((l) => l.id === recentFeedId);
        if (!item) return;
        updateRecentFeed({ durationMin: item.durationMin === val ? null : val });
      } else {
        feedDraft.durationMin = feedDraft.durationMin === val ? null : val;
        renderTracker();
      }
      return;
    }

    if (action === 'feed-tag') {
      const scope = btn.getAttribute('data-scope');
      const val = btn.getAttribute('data-value');
      if (scope === 'post') {
        const logs = loadLogs();
        const item = logs.find((l) => l.id === recentFeedId);
        if (!item) return;
        const nextTags = Array.isArray(item.tags) ? item.tags.slice() : [];
        const idx = nextTags.indexOf(val);
        if (idx === -1) nextTags.push(val);
        else nextTags.splice(idx, 1);
        updateRecentFeed({ tags: nextTags });
      } else {
        const idx = feedDraft.tags.indexOf(val);
        if (idx === -1) feedDraft.tags.push(val);
        else feedDraft.tags.splice(idx, 1);
        renderTracker();
      }
      return;
    }

    if (action === 'set-interval') {
      const mins = parseInt(btn.getAttribute('data-mins'), 10);
      if (!isNaN(mins)) setIntervalMinutes(mins);
      return;
    }

    if (action === 'toggle-custom-interval') {
      openCustomInterval = !openCustomInterval;
      renderTracker();
      return;
    }

    if (action === 'save-custom-interval') {
      const input = activeContainer.querySelector('#bt-custom-mins');
      const mins = input ? parseInt(input.value, 10) : NaN;
      if (!isNaN(mins) && mins >= 30 && mins <= 480) {
        setIntervalMinutes(mins);
      } else {
        showToast('Enter between 30 and 480 minutes');
      }
      return;
    }

    if (action === 'download-ics') {
      const tsAttr = parseInt(btn.getAttribute('data-next-ts'), 10);
      const settings = loadSettings();
      const targetTs = !isNaN(tsAttr) ? tsAttr : Date.now() + settings.intervalMinutes * 60000;
      downloadNextFeedIcs(targetTs);
      showToast('📅 Calendar reminder downloaded');
      return;
    }

    if (action === 'stop-native-alarm') {
      handleStopNativeAlarm();
      return;
    }

    if (action === 'toggle-pin-notif') {
      togglePinnedNotification();
      return;
    }

    if (action === 'toggle-push-alerts') {
      togglePushAlerts();
      return;
    }

    if (action === 'send-test-push') {
      handleSendTestPush();
      return;
    }

    if (action === 'log-diaper') {
      const kind = btn.getAttribute('data-kind');
      if (kind === 'wet' || kind === 'poop' || kind === 'both') {
        logDiaper(kind);
      }
      return;
    }

    if (action === 'tag-recent-poop') {
      updateRecentPoopColor(btn.getAttribute('data-value'));
      return;
    }

    if (action === 'copy-summary') {
      const logs = loadLogs();
      const settings = loadSettings();
      const text = buildPediatricianSummaryText(logs, settings);
      copyToClipboard(text).then(() => {
        const copyBtn = activeContainer && activeContainer.querySelector('#bt-copy-btn');
        if (copyBtn) {
          copyBtn.innerHTML = '<span>✓</span><span>Copied Pediatrician Summary!</span>';
          setTimeout(() => {
            if (copyBtn && document.body.contains(copyBtn)) {
              copyBtn.innerHTML = '<span>📋</span><span>Copy Pediatrician Summary</span>';
            }
          }, 2200);
        }
        showToast('📋 Summary copied to clipboard');
      });
      return;
    }

    if (action === 'toggle-day') {
      const dayKey = btn.getAttribute('data-day');
      openDayKeys[dayKey] = !openDayKeys[dayKey];
      renderTracker();
      return;
    }

    if (action === 'open-edit') {
      editingEntryId = btn.getAttribute('data-id');
      renderTracker();
      return;
    }

    if (action === 'close-edit') {
      editingEntryId = null;
      renderTracker();
      return;
    }

    if (action === 'edit-shift') {
      const dtInput = activeContainer.querySelector('#bt-edit-dt');
      if (!dtInput) return;
      const minsAttr = btn.getAttribute('data-mins');
      let nextTs;
      if (minsAttr === 'now') {
        nextTs = Date.now();
      } else {
        const currentTs = new Date(dtInput.value).getTime();
        const base = isNaN(currentTs) ? Date.now() : currentTs;
        nextTs = base + parseInt(minsAttr, 10) * 60000;
      }
      dtInput.value = toDatetimeLocalValue(nextTs);
      return;
    }

    if (action === 'edit-feed-method') {
      mutateEditingEntry((entry) => {
        entry.method = btn.getAttribute('data-value') || '';
        if (entry.method === 'bottle' && typeof entry.oz !== 'number') {
          entry.oz = 2;
          entry.bottleType = entry.bottleType || 'Breast Milk';
        }
      });
      return;
    }

    if (action === 'edit-feed-side') {
      mutateEditingEntry((entry) => {
        entry.method = 'breast';
        entry.side = btn.getAttribute('data-value') || '';
      });
      return;
    }

    if (action === 'edit-feed-oz') {
      mutateEditingEntry((entry) => {
        entry.method = 'bottle';
        entry.oz = parseFloat(btn.getAttribute('data-value'));
      });
      return;
    }

    if (action === 'edit-feed-btype') {
      mutateEditingEntry((entry) => {
        entry.method = 'bottle';
        entry.bottleType = btn.getAttribute('data-value');
      });
      return;
    }

    if (action === 'edit-feed-duration') {
      const val = parseInt(btn.getAttribute('data-value'), 10);
      if (!isNaN(val)) {
        mutateEditingEntry((entry) => {
          entry.durationMin = entry.durationMin === val ? null : val;
        });
      }
      return;
    }

    if (action === 'edit-feed-tag') {
      mutateEditingEntry((entry) => {
        const val = btn.getAttribute('data-value');
        const tags = Array.isArray(entry.tags) ? entry.tags.slice() : [];
        const idx = tags.indexOf(val);
        if (idx === -1) tags.push(val);
        else tags.splice(idx, 1);
        entry.tags = tags;
      });
      return;
    }

    if (action === 'edit-diaper-type') {
      mutateEditingEntry((entry) => {
        entry.type = btn.getAttribute('data-value');
        if (entry.type === 'wet') entry.poopColor = '';
      });
      return;
    }

    if (action === 'edit-poop-color') {
      mutateEditingEntry((entry) => {
        const val = btn.getAttribute('data-value');
        entry.poopColor = entry.poopColor === val ? '' : val;
      });
      return;
    }

    if (action === 'save-edit') {
      const logs = loadLogs();
      const entry = logs.find((l) => l.id === editingEntryId);
      if (entry) {
        const dtInput = activeContainer.querySelector('#bt-edit-dt');
        const noteInput = activeContainer.querySelector('#bt-edit-note');
        if (dtInput && dtInput.value) {
          const parsed = new Date(dtInput.value).getTime();
          if (!isNaN(parsed)) entry.ts = parsed;
        }
        if (noteInput) {
          entry.note = noteInput.value.trim();
        }
        entry.updatedAt = Date.now();
        saveLogs(logs);
      }
      editingEntryId = null;
      updatePinnedNotification();
      syncNativeFeedAlarm();
      renderTracker();
      showToast('✓ Entry updated');
      return;
    }

    if (action === 'delete-entry') {
      const id = btn.getAttribute('data-id');
      if (id) deleteEntry(id);
    }
  }

  function syncEarlierModalInputs() {
    if (!activeContainer) return;
    const dtInput = activeContainer.querySelector('#bt-earlier-dt');
    const noteInput = activeContainer.querySelector('#bt-earlier-note');
    if (dtInput && dtInput.value) {
      const parsed = new Date(dtInput.value).getTime();
      if (!isNaN(parsed)) earlierFeedDraft.ts = parsed;
    }
    if (noteInput) {
      earlierFeedDraft.note = noteInput.value;
    }
  }

  function saveEarlierFeed() {
    if (!activeContainer) return;
    syncEarlierModalInputs();

    const dtInput = activeContainer.querySelector('#bt-earlier-dt');
    const rawVal = dtInput ? dtInput.value : '';
    const parsedTs = rawVal ? new Date(rawVal).getTime() : NaN;
    const now = Date.now();

    if (isNaN(parsedTs)) {
      showToast('Please choose a valid date and time');
      return;
    }

    if (parsedTs > now) {
      if (dtInput) dtInput.max = toDatetimeLocalValue(now);
      showToast('Please pick a time before now');
      return;
    }

    vibrateLight();
    const logs = loadLogs();
    const entry = {
      id: genId(),
      type: 'feed',
      ts: parsedTs,
      updatedAt: now,
      method: earlierFeedDraft.method || '',
      side: earlierFeedDraft.method === 'breast' ? earlierFeedDraft.side || '' : '',
      oz: earlierFeedDraft.method === 'bottle' ? earlierFeedDraft.oz : null,
      bottleType: earlierFeedDraft.method === 'bottle' ? earlierFeedDraft.bottleType || 'Breast Milk' : '',
      durationMin: typeof earlierFeedDraft.durationMin === 'number' ? earlierFeedDraft.durationMin : null,
      tags: Array.isArray(earlierFeedDraft.tags) ? earlierFeedDraft.tags.slice() : [],
      note: (earlierFeedDraft.note || '').trim()
    };

    logs.push(entry);
    const savedLogs = saveLogs(logs);

    const latestFeed = getLastFeed(savedLogs);
    if (latestFeed && latestFeed.id === entry.id) {
      alertBannerText = null;
      const settings = loadSettings();
      if (settings.lastAlertedFeedId) {
        settings.lastAlertedFeedId = null;
        saveSettings(settings);
      }
    }

    openDayKeys[getDayKey(entry.ts)] = true;
    showEarlierFeedModal = false;
    earlierFeedDraft = createEmptyEarlierFeedDraft(30);

    updatePinnedNotification();
    ensurePinNotifTimer();
    syncNativeFeedAlarm();
    renderTracker();
    showToast('🕐 Earlier feed logged for ' + formatTime(entry.ts));
  }

  function mutateEditingEntry(fn) {
    if (!editingEntryId || !activeContainer) return;
    const logs = loadLogs();
    const entry = logs.find((l) => l.id === editingEntryId);
    if (!entry) return;
    // Preserve unsaved time/note inputs before re-render
    const dtInput = activeContainer.querySelector('#bt-edit-dt');
    const noteInput = activeContainer.querySelector('#bt-edit-note');
    if (dtInput && dtInput.value) {
      const parsed = new Date(dtInput.value).getTime();
      if (!isNaN(parsed)) entry.ts = parsed;
    }
    if (noteInput) entry.note = noteInput.value;
    fn(entry);
    entry.updatedAt = Date.now();
    saveLogs(logs);
    renderTracker();
  }

  function handleInput(e) {
    if (!activeContainer) return;
    const target = e.target;
    if (!target) return;

    if (target.id === 'bt-earlier-note') {
      earlierFeedDraft.note = target.value;
      return;
    }

    if (target.id === 'bt-earlier-dt') {
      const parsed = target.value ? new Date(target.value).getTime() : NaN;
      if (!isNaN(parsed)) {
        earlierFeedDraft.ts = parsed;
      }
      earlierFeedDraft.presetMins = null;
      activeContainer.querySelectorAll('[data-action="earlier-preset"]').forEach((chip) => {
        chip.classList.remove('is-active');
      });
      return;
    }

    if (target.getAttribute('data-action') !== 'feed-note') return;
    const scope = target.getAttribute('data-scope');
    if (scope === 'post' && recentFeedId) {
      const logs = loadLogs();
      const item = logs.find((l) => l.id === recentFeedId);
      if (item) {
        item.note = target.value;
        item.updatedAt = Date.now();
        saveLogs(logs);
      }
    } else if (scope === 'pre') {
      feedDraft.note = target.value;
    }
  }

  // ---------- Public API ----------
  function render(containerEl) {
    if (!containerEl) return;
    clearTick();

    // Detach listeners from previous container if different
    if (activeContainer && activeContainer !== containerEl) {
      activeContainer.removeEventListener('click', handleClick);
      activeContainer.removeEventListener('input', handleInput);
    }

    activeContainer = containerEl;
    injectStyles();

    // Ensure listeners are attached once per container
    activeContainer.removeEventListener('click', handleClick);
    activeContainer.removeEventListener('input', handleInput);
    activeContainer.addEventListener('click', handleClick);
    activeContainer.addEventListener('input', handleInput);

    renderTracker();
    startTick();
    ensurePinNotifTimer();
  }

  function resetAll() {
    clearTick();
    clearPinNotifTimer();
    closePinnedNotification();
    try {
      getNativeAlarm()?.cancelFeedAlarm?.().catch(() => {});
    } catch (_) {}
    try {
      localStorage.removeItem(LOGS_KEY);
      localStorage.removeItem(SETTINGS_KEY);
    } catch (_) {}
    openCustomInterval = false;
    showPreFeedDetails = false;
    showEarlierFeedModal = false;
    openDayKeys = {};
    editingEntryId = null;
    recentFeedId = null;
    recentPoopId = null;
    alertBannerText = null;
    feedDraft = createEmptyFeedDraft();
    earlierFeedDraft = createEmptyEarlierFeedDraft();

    if (activeContainer && document.body.contains(activeContainer)) {
      renderTracker();
      startTick();
    }
  }

  function handleExternalSyncOrProfileChange() {
    isApplyingRemoteSync = true;
    try {
      updatePinnedNotification();
      ensurePinNotifTimer();
      syncNativeFeedAlarm();
      if (activeContainer && document.body.contains(activeContainer)) {
        renderTracker();
      }
    } finally {
      isApplyingRemoteSync = false;
    }
  }

  function bindSyncListenersOnce() {
    if (syncListenersBound) return;
    syncListenersBound = true;
    window.addEventListener('newborn-sync-updated', handleExternalSyncOrProfileChange);
    window.addEventListener('newborn-profile-changed', handleExternalSyncOrProfileChange);
  }

  // Bind live sync & profile listeners once at startup
  bindSyncListenersOnce();

  // Resume background 60s notification-shade refresh if previously pinned
  ensurePinNotifTimer();

  window.BabyTracker = {
    render: render,
    resetAll: resetAll,
    getNextFeedInfo: getNextFeedInfo
  };
})();
