package com.babyguide.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "FeedAlarm",
    permissions = {
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class FeedAlarmPlugin extends Plugin {

    private static final String TAG = "FeedAlarmPlugin";
    public static final String ACTION_FEED_ALARM = "com.babyguide.app.ACTION_FEED_ALARM";
    private static final int ALARM_REQUEST_CODE = 4100;
    private static final int SHOW_APP_REQUEST_CODE = 4101;
    private static final long DIRECT_TRIGGER_WINDOW_MS = 3000L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable pendingDirectRingRunnable;

    @PluginMethod
    public void scheduleFeedAlarm(PluginCall call) {
        Long triggerAtMs = call.getLong("triggerAtMs");
        if (triggerAtMs == null || triggerAtMs <= 0L) {
            call.reject("triggerAtMs is required and must be a positive timestamp");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "scheduleAlarmAfterPermission");
            return;
        }

        doScheduleFeedAlarm(call);
    }

    @PermissionCallback
    private void scheduleAlarmAfterPermission(PluginCall call) {
        doScheduleFeedAlarm(call);
    }

    private void doScheduleFeedAlarm(PluginCall call) {
        Long triggerAtMs = call.getLong("triggerAtMs");
        if (triggerAtMs == null || triggerAtMs <= 0L) {
            call.reject("triggerAtMs is required and must be a positive timestamp");
            return;
        }

        String title = call.getString("title", "Feed Alarm");
        String body = call.getString("body", "Time for baby's next feed!");
        if (title == null || title.trim().isEmpty()) {
            title = "Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Time for baby's next feed!";
        }

        Context context = getContext();
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            call.reject("AlarmManager unavailable");
            return;
        }

        // Cancel any queued direct ring and stop any currently ringing alarm before scheduling a new one
        cancelPendingDirectRing();
        context.stopService(new Intent(context, AlarmRingingService.class));

        long now = System.currentTimeMillis();
        if (triggerAtMs <= now + DIRECT_TRIGGER_WINDOW_MS) {
            cancelScheduledAlarm(context);
            context.stopService(new Intent(context, FeedCountdownService.class));

            long delayMs = Math.max(0L, triggerAtMs - now);
            final Context appContext = context.getApplicationContext();
            final String finalTitle = title;
            final String finalBody = body;
            pendingDirectRingRunnable = () -> {
                pendingDirectRingRunnable = null;
                Intent ringIntent = new Intent(appContext, AlarmRingingService.class);
                ringIntent.putExtra(AlarmRingingService.EXTRA_TITLE, finalTitle);
                ringIntent.putExtra(AlarmRingingService.EXTRA_BODY, finalBody);
                try {
                    ContextCompat.startForegroundService(appContext, ringIntent);
                } catch (Exception e) {
                    Log.w(TAG, "Direct startForegroundService failed, trying startService", e);
                    try {
                        appContext.startService(ringIntent);
                    } catch (Exception fallbackEx) {
                        Log.e(TAG, "Failed to start AlarmRingingService directly", fallbackEx);
                    }
                }
            };
            if (delayMs == 0L) {
                mainHandler.post(pendingDirectRingRunnable);
            } else {
                mainHandler.postDelayed(pendingDirectRingRunnable, delayMs);
            }

            JSObject ret = new JSObject();
            ret.put("scheduled", true);
            ret.put("triggerAtMs", triggerAtMs);
            ret.put("direct", true);
            call.resolve(ret);
            return;
        }

        PendingIntent alarmIntent = buildAlarmPendingIntent(context, title, body);
        PendingIntent showIntent = buildShowAppPendingIntent(context);

        try {
            AlarmManager.AlarmClockInfo alarmClockInfo =
                new AlarmManager.AlarmClockInfo(triggerAtMs, showIntent);
            alarmManager.setAlarmClock(alarmClockInfo, alarmIntent);
        } catch (SecurityException se) {
            Log.w(TAG, "setAlarmClock SecurityException, falling back to setExactAndAllowWhileIdle", se);
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
                } else {
                    alarmManager.setExact(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
                }
            } catch (SecurityException se2) {
                Log.w(TAG, "Exact alarm SecurityException, falling back to inexact alarm", se2);
                alarmManager.set(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
            }
        }

        Intent countdownIntent = new Intent(context, FeedCountdownService.class);
        countdownIntent.putExtra(FeedCountdownService.EXTRA_TRIGGER_AT_MS, triggerAtMs);
        countdownIntent.putExtra(FeedCountdownService.EXTRA_TITLE, title);
        countdownIntent.putExtra(FeedCountdownService.EXTRA_BODY, body);
        try {
            ContextCompat.startForegroundService(context, countdownIntent);
        } catch (Exception e) {
            Log.w(TAG, "Could not start FeedCountdownService", e);
        }

        JSObject ret = new JSObject();
        ret.put("scheduled", true);
        ret.put("triggerAtMs", triggerAtMs);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelFeedAlarm(PluginCall call) {
        Context context = getContext();
        cancelPendingDirectRing();
        cancelScheduledAlarm(context);
        context.stopService(new Intent(context, FeedCountdownService.class));
        context.stopService(new Intent(context, AlarmRingingService.class));

        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopRinging(PluginCall call) {
        Context context = getContext();
        cancelPendingDirectRing();
        context.stopService(new Intent(context, AlarmRingingService.class));

        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    private void cancelPendingDirectRing() {
        if (pendingDirectRingRunnable != null) {
            mainHandler.removeCallbacks(pendingDirectRingRunnable);
            pendingDirectRingRunnable = null;
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("isNative", true);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null) {
            call.reject("url is required");
            return;
        }
        String trimmed = url.trim();
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
            call.reject("url must start with https:// or http://");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(trimmed));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("opened", true);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "Failed to open external URL: " + trimmed, e);
            call.reject("Failed to open external URL", e);
        }
    }

    public static void cancelScheduledAlarm(Context context) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            return;
        }
        Intent intent = new Intent(context, FeedAlarmReceiver.class);
        intent.setAction(ACTION_FEED_ALARM);
        int flags = PendingIntent.FLAG_NO_CREATE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent existing = PendingIntent.getBroadcast(context, ALARM_REQUEST_CODE, intent, flags);
        if (existing != null) {
            alarmManager.cancel(existing);
            existing.cancel();
        }
    }

    private static PendingIntent buildAlarmPendingIntent(Context context, String title, String body) {
        Intent intent = new Intent(context, FeedAlarmReceiver.class);
        intent.setAction(ACTION_FEED_ALARM);
        intent.putExtra(AlarmRingingService.EXTRA_TITLE, title);
        intent.putExtra(AlarmRingingService.EXTRA_BODY, body);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, ALARM_REQUEST_CODE, intent, flags);
    }

    private static PendingIntent buildShowAppPendingIntent(Context context) {
        Intent openIntent = new Intent(context, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(context, SHOW_APP_REQUEST_CODE, openIntent, flags);
    }
}
