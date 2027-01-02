package com.babyguide.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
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
    public static final int FEED_ALARM_REQUEST_CODE = 4100;
    public static final int TEST_ALARM_REQUEST_CODE = 4101;
    private static final int SHOW_APP_REQUEST_CODE = 4105;
    private static final long DIRECT_TRIGGER_WINDOW_MS = 3000L;

    public static final String PREFS_NAME = "baby_guide_alarm_prefs";
    public static final String KEY_TRIGGER_AT_MS = "triggerAtMs";
    public static final String KEY_TITLE = "title";
    public static final String KEY_BODY = "body";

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

        boolean isTest = Boolean.TRUE.equals(call.getBoolean("isTest", false));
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

        boolean canExact = canScheduleExactAlarms(context);

        // Cancel any queued direct ring and stop any currently ringing alarm before scheduling
        cancelPendingDirectRing();
        context.stopService(new Intent(context, AlarmRingingService.class));

        long now = System.currentTimeMillis();
        if (triggerAtMs <= now + DIRECT_TRIGGER_WINDOW_MS) {
            if (isTest) {
                cancelScheduledTestAlarm(context);
            } else {
                cancelScheduledAlarm(context);
                clearPersistedAlarm(context);
                FeedCountdownHelper.cancel(context);
            }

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
                    Log.e(TAG, "Direct startForegroundService failed; posting fallback notification", e);
                    FeedAlarmReceiver.postFallbackAlarmNotification(appContext, finalTitle, finalBody);
                }
            };
            if (delayMs == 0L) {
                mainHandler.post(pendingDirectRingRunnable);
            } else {
                mainHandler.postDelayed(pendingDirectRingRunnable, delayMs);
            }

            JSObject ret = new JSObject();
            ret.put("scheduled", true);
            ret.put("exact", true);
            ret.put("canScheduleExactAlarms", canExact);
            ret.put("triggerAtMs", triggerAtMs);
            ret.put("direct", true);
            ret.put("isTest", isTest);
            call.resolve(ret);
            return;
        }

        boolean exact = scheduleAlarmInSystem(context, triggerAtMs, title, body, isTest);

        if (!isTest) {
            persistAlarm(context, triggerAtMs, title, body);
            FeedCountdownHelper.show(context, triggerAtMs, title, body);
        }

        JSObject ret = new JSObject();
        ret.put("scheduled", true);
        ret.put("exact", exact);
        ret.put("canScheduleExactAlarms", canExact);
        ret.put("triggerAtMs", triggerAtMs);
        ret.put("isTest", isTest);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelFeedAlarm(PluginCall call) {
        Context context = getContext();
        cancelPendingDirectRing();
        cancelScheduledAlarm(context);
        clearPersistedAlarm(context);
        FeedCountdownHelper.cancel(context);
        context.stopService(new Intent(context, AlarmRingingService.class));
        cancelFallbackNotification(context);

        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopRinging(PluginCall call) {
        Context context = getContext();
        cancelPendingDirectRing();
        cancelScheduledTestAlarm(context);
        context.stopService(new Intent(context, AlarmRingingService.class));
        cancelFallbackNotification(context);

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
        Context context = getContext();
        JSObject ret = new JSObject();
        ret.put("isNative", true);
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        ret.put("canScheduleExactAlarms", canScheduleExactAlarms(context));
        call.resolve(ret);
    }

    @PluginMethod
    public void openExactAlarmSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            JSObject ret = new JSObject();
            ret.put("opened", false);
            ret.put("canScheduleExactAlarms", true);
            call.resolve(ret);
            return;
        }
        Context context = getContext();
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
            intent.setData(Uri.parse("package:" + context.getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("opened", true);
            call.resolve(ret);
        } catch (Exception e) {
            Log.w(TAG, "Failed with package URI, retrying ACTION_REQUEST_SCHEDULE_EXACT_ALARM without data", e);
            try {
                Intent fallback = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
                JSObject ret = new JSObject();
                ret.put("opened", true);
                call.resolve(ret);
            } catch (Exception ex) {
                Log.e(TAG, "Failed to open exact alarm settings", ex);
                call.reject("Failed to open exact alarm settings", ex);
            }
        }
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

    public static boolean canScheduleExactAlarms(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            return alarmManager != null && alarmManager.canScheduleExactAlarms();
        }
        return true;
    }

    public static boolean scheduleAlarmInSystem(
        Context context,
        long triggerAtMs,
        String title,
        String body,
        boolean isTest
    ) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) {
            return false;
        }

        int requestCode = isTest ? TEST_ALARM_REQUEST_CODE : FEED_ALARM_REQUEST_CODE;
        PendingIntent alarmIntent = buildAlarmPendingIntent(context, requestCode, title, body, isTest);
        PendingIntent showIntent = buildShowAppPendingIntent(context);

        boolean canExact = canScheduleExactAlarms(context);
        if (canExact) {
            try {
                AlarmManager.AlarmClockInfo alarmClockInfo =
                    new AlarmManager.AlarmClockInfo(triggerAtMs, showIntent);
                alarmManager.setAlarmClock(alarmClockInfo, alarmIntent);
                return true;
            } catch (SecurityException se) {
                Log.w(TAG, "setAlarmClock SecurityException, falling back to setExactAndAllowWhileIdle", se);
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
                    } else {
                        alarmManager.setExact(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
                    }
                    return true;
                } catch (SecurityException se2) {
                    Log.w(TAG, "Exact alarm SecurityException, falling back to inexact alarm", se2);
                }
            }
        } else {
            Log.w(TAG, "canScheduleExactAlarms() is false; using Doze-aware fallback alarm");
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
        } else {
            alarmManager.set(AlarmManager.RTC_WAKEUP, triggerAtMs, alarmIntent);
        }
        return false;
    }

    public static void persistAlarm(Context context, long triggerAtMs, String title, String body) {
        SharedPreferences prefs = context.getApplicationContext()
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
            .putLong(KEY_TRIGGER_AT_MS, triggerAtMs)
            .putString(KEY_TITLE, title)
            .putString(KEY_BODY, body)
            .apply();
    }

    public static void clearPersistedAlarm(Context context) {
        SharedPreferences prefs = context.getApplicationContext()
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
            .remove(KEY_TRIGGER_AT_MS)
            .remove(KEY_TITLE)
            .remove(KEY_BODY)
            .apply();
    }

    public static void cancelScheduledAlarm(Context context) {
        cancelAlarmByRequestCode(context, FEED_ALARM_REQUEST_CODE);
    }

    public static void cancelScheduledTestAlarm(Context context) {
        cancelAlarmByRequestCode(context, TEST_ALARM_REQUEST_CODE);
    }

    private static void cancelAlarmByRequestCode(Context context, int requestCode) {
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
        PendingIntent existing = PendingIntent.getBroadcast(context, requestCode, intent, flags);
        if (existing != null) {
            alarmManager.cancel(existing);
            existing.cancel();
        }
    }

    private static void cancelFallbackNotification(Context context) {
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.cancel(FeedAlarmReceiver.FALLBACK_NOTIFICATION_ID);
        }
    }

    private static PendingIntent buildAlarmPendingIntent(
        Context context,
        int requestCode,
        String title,
        String body,
        boolean isTest
    ) {
        Intent intent = new Intent(context, FeedAlarmReceiver.class);
        intent.setAction(ACTION_FEED_ALARM);
        intent.putExtra(AlarmRingingService.EXTRA_TITLE, title);
        intent.putExtra(AlarmRingingService.EXTRA_BODY, body);
        intent.putExtra(FeedAlarmReceiver.EXTRA_IS_TEST, isTest);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, requestCode, intent, flags);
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
