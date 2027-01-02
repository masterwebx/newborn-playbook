package com.babyguide.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationCompat;

public final class FeedCountdownHelper {

    private static final String TAG = "FeedCountdownHelper";
    public static final String CHANNEL_ID = "feed_countdown_v2";
    public static final int COUNTDOWN_NOTIF_ID = 4101;
    public static final String ACTION_CANCEL_COUNTDOWN = "com.babyguide.app.ACTION_CANCEL_COUNTDOWN";

    private static final int OPEN_APP_REQ = 4110;
    private static final int CANCEL_ACTION_REQ = 4111;

    private FeedCountdownHelper() {
    }

    public static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Feed Countdown",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            channel.setDescription("Live countdown timer for the next scheduled feed alarm");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        }
    }

    public static void show(Context context, long triggerAtMs, String title, String body) {
        Context appContext = context.getApplicationContext();
        createChannel(appContext);

        NotificationManager manager = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }

        String safeTitle = (title == null || title.trim().isEmpty()) ? "Next Feed Alarm" : title;
        String safeBody = (body == null || body.trim().isEmpty()) ? "Countdown active" : body;

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        Intent openAppIntent = new Intent(appContext, MainActivity.class);
        openAppIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openAppPendingIntent = PendingIntent.getActivity(
            appContext, OPEN_APP_REQ, openAppIntent, piFlags
        );

        Intent cancelIntent = new Intent(appContext, FeedAlarmReceiver.class);
        cancelIntent.setAction(ACTION_CANCEL_COUNTDOWN);
        PendingIntent cancelPendingIntent = PendingIntent.getBroadcast(
            appContext, CANCEL_ACTION_REQ, cancelIntent, piFlags
        );

        Notification notification = new NotificationCompat.Builder(appContext, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(safeTitle)
            .setContentText(safeBody)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setWhen(triggerAtMs)
            .setShowWhen(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(openAppPendingIntent)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancelPendingIntent)
            .build();

        try {
            manager.notify(COUNTDOWN_NOTIF_ID, notification);
        } catch (SecurityException se) {
            Log.w(TAG, "Missing notification permission for countdown notification", se);
        } catch (Exception e) {
            Log.w(TAG, "Failed to post countdown notification", e);
        }
    }

    public static void cancel(Context context) {
        Context appContext = context.getApplicationContext();
        NotificationManager manager = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.cancel(COUNTDOWN_NOTIF_ID);
        }
    }
}
