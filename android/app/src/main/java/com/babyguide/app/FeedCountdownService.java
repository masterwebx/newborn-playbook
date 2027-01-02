package com.babyguide.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

public class FeedCountdownService extends Service {

    private static final String TAG = "FeedCountdownService";
    public static final String CHANNEL_ID = "feed_countdown";
    public static final int NOTIFICATION_ID = 4101;
    public static final String ACTION_STOP = "com.babyguide.app.ACTION_STOP_COUNTDOWN";
    public static final String EXTRA_TRIGGER_AT_MS = "triggerAtMs";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";

    private static final int OPEN_APP_REQ = 4110;
    private static final int CANCEL_ACTION_REQ = 4111;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            FeedAlarmPlugin.cancelScheduledAlarm(this);
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        long triggerAtMs = intent != null
            ? intent.getLongExtra(EXTRA_TRIGGER_AT_MS, System.currentTimeMillis())
            : System.currentTimeMillis();
        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String body = intent != null ? intent.getStringExtra(EXTRA_BODY) : null;
        if (title == null || title.trim().isEmpty()) {
            title = "Next Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Countdown active";
        }

        Notification notification = buildNotification(triggerAtMs, title, body);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } catch (Exception e) {
                Log.w(TAG, "Typed startForeground failed, falling back to untyped startForeground", e);
                try {
                    startForeground(NOTIFICATION_ID, notification);
                } catch (Exception fallbackEx) {
                    Log.e(TAG, "Fallback startForeground failed", fallbackEx);
                }
            }
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }

        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Feed Countdown",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Live countdown timer for the next scheduled feed alarm");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification(long triggerAtMs, String title, String body) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        Intent openAppIntent = new Intent(this, MainActivity.class);
        openAppIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openAppPendingIntent = PendingIntent.getActivity(
            this, OPEN_APP_REQ, openAppIntent, piFlags
        );

        Intent cancelIntent = new Intent(this, FeedCountdownService.class);
        cancelIntent.setAction(ACTION_STOP);
        PendingIntent cancelPendingIntent = PendingIntent.getService(
            this, CANCEL_ACTION_REQ, cancelIntent, piFlags
        );

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(title)
            .setContentText(body)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setWhen(triggerAtMs)
            .setShowWhen(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openAppPendingIntent)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancelPendingIntent)
            .build();
    }
}
