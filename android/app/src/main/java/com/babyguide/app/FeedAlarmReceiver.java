package com.babyguide.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

public class FeedAlarmReceiver extends BroadcastReceiver {

    private static final String TAG = "FeedAlarmReceiver";
    public static final String EXTRA_IS_TEST = "isTest";
    public static final String FALLBACK_CHANNEL_ID = "feed_alarm_v2";
    public static final int FALLBACK_NOTIFICATION_ID = 4103;

    private static final long RECEIVER_WAKE_LOCK_TIMEOUT_MS = 15_000L;
    private static final int FALLBACK_OPEN_REQ = 4130;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent != null && FeedCountdownHelper.ACTION_CANCEL_COUNTDOWN.equals(intent.getAction())) {
            FeedAlarmPlugin.cancelScheduledAlarm(context);
            FeedAlarmPlugin.clearPersistedAlarm(context);
            FeedCountdownHelper.cancel(context);
            return;
        }

        String title = intent != null ? intent.getStringExtra(AlarmRingingService.EXTRA_TITLE) : null;
        String body = intent != null ? intent.getStringExtra(AlarmRingingService.EXTRA_BODY) : null;
        boolean isTest = intent != null && intent.getBooleanExtra(EXTRA_IS_TEST, false);

        if (title == null || title.trim().isEmpty()) {
            title = "Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Time for baby's next feed!";
        }

        // Hold a short partial WakeLock to keep the CPU awake across the async startForegroundService handoff
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                PowerManager.WakeLock wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "BabyGuide:FeedAlarmReceiver"
                );
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(RECEIVER_WAKE_LOCK_TIMEOUT_MS);
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to acquire temporary WakeLock in FeedAlarmReceiver", e);
        }

        Intent ringIntent = new Intent(context, AlarmRingingService.class);
        ringIntent.putExtra(AlarmRingingService.EXTRA_TITLE, title);
        ringIntent.putExtra(AlarmRingingService.EXTRA_BODY, body);
        try {
            ContextCompat.startForegroundService(context, ringIntent);
        } catch (Exception e) {
            Log.e(TAG, "startForegroundService failed; posting high-priority fallback notification", e);
            postFallbackAlarmNotification(context, title, body);
        }

        if (!isTest) {
            FeedAlarmPlugin.clearPersistedAlarm(context);
            FeedCountdownHelper.cancel(context);
        }
    }

    public static void postFallbackAlarmNotification(Context context, String title, String body) {
        Context appContext = context.getApplicationContext();
        NotificationManager manager = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }

        Uri alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (alarmUri == null) {
            alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        }
        if (alarmUri == null) {
            alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        }

        long[] vibrationPattern = new long[] { 0, 800, 400, 800, 400, 800 };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                FALLBACK_CHANNEL_ID,
                "Feed Alarm (High Priority)",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("High-priority fallback alarm notification when ringing service cannot start");
            AudioAttributes alarmAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            if (alarmUri != null) {
                channel.setSound(alarmUri, alarmAttrs);
            }
            channel.enableVibration(true);
            channel.setVibrationPattern(vibrationPattern);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            channel.setBypassDnd(true);
            manager.createNotificationChannel(channel);
        }

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        Intent openIntent = new Intent(appContext, MainActivity.class);
        openIntent.setFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
        );
        PendingIntent openPendingIntent = PendingIntent.getActivity(
            appContext, FALLBACK_OPEN_REQ, openIntent, piFlags
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(appContext, FALLBACK_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setVibrate(vibrationPattern)
            .setContentIntent(openPendingIntent)
            .setFullScreenIntent(openPendingIntent, true);

        if (alarmUri != null) {
            builder.setSound(alarmUri);
        }

        try {
            manager.notify(FALLBACK_NOTIFICATION_ID, builder.build());
        } catch (SecurityException se) {
            Log.e(TAG, "Missing notification permission for fallback alarm notification", se);
        } catch (Exception e) {
            Log.e(TAG, "Failed to post fallback alarm notification", e);
        }
    }
}
