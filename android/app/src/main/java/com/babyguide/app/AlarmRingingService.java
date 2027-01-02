package com.babyguide.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationAttributes;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

public class AlarmRingingService extends Service {

    private static final String TAG = "AlarmRingingService";
    public static final String CHANNEL_ID = "feed_alarm";
    public static final int NOTIFICATION_ID = 4102;
    public static final String ACTION_STOP = "com.babyguide.app.ACTION_STOP_ALARM";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    private static final String EXTRA_OPEN_APP = "openApp";

    private static final int STOP_ACTION_REQ = 4120;
    private static final int TAP_OPEN_REQ = 4121;
    private static final int FULL_SCREEN_OPEN_REQ = 4122;
    private static final long MAX_RING_DURATION_MS = 3L * 60L * 1000L;
    private static final long WAKE_LOCK_TIMEOUT_MS = 210_000L; // 3.5 minutes max safety cap

    private MediaPlayer mediaPlayer;
    private Vibrator vibrator;
    private PowerManager.WakeLock wakeLock;
    private AudioManager audioManager;
    private Object audioFocusRequest;
    private Handler autoStopHandler;
    private Runnable autoStopRunnable;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        autoStopHandler = new Handler(Looper.getMainLooper());
        autoStopRunnable = () -> {
            Log.i(TAG, "Auto-stopping alarm after 3-minute safety cap");
            stopAlarmAndSelf();
        };
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            boolean openApp = intent.getBooleanExtra(EXTRA_OPEN_APP, false);
            if (openApp) {
                Intent launchIntent = new Intent(this, MainActivity.class);
                launchIntent.setFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
                );
                startActivity(launchIntent);
            }
            stopAlarmAndSelf();
            return START_NOT_STICKY;
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : null;
        String body = intent != null ? intent.getStringExtra(EXTRA_BODY) : null;
        if (title == null || title.trim().isEmpty()) {
            title = "Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Time for baby's next feed!";
        }

        acquireWakeLock();

        Notification notification = buildNotification(title, body);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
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

        startAlarmSound();
        startVibration();

        autoStopHandler.removeCallbacks(autoStopRunnable);
        autoStopHandler.postDelayed(autoStopRunnable, MAX_RING_DURATION_MS);

        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (autoStopHandler != null && autoStopRunnable != null) {
            autoStopHandler.removeCallbacks(autoStopRunnable);
        }
        releaseMediaPlayer();
        abandonAlarmAudioFocus();
        stopVibration();
        releaseWakeLock();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private void stopAlarmAndSelf() {
        if (autoStopHandler != null && autoStopRunnable != null) {
            autoStopHandler.removeCallbacks(autoStopRunnable);
        }
        releaseMediaPlayer();
        abandonAlarmAudioFocus();
        stopVibration();
        releaseWakeLock();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BabyGuide:AlarmRingingService");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null) {
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to acquire AlarmRingingService WakeLock", e);
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null) {
            try {
                if (wakeLock.isHeld()) {
                    wakeLock.release();
                }
            } catch (Exception ignored) {
            }
            wakeLock = null;
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Feed Alarm",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Loud repeating alarm when it is time for baby's next feed");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification(String title, String body) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        Intent stopOnlyIntent = new Intent(this, AlarmRingingService.class);
        stopOnlyIntent.setAction(ACTION_STOP);
        stopOnlyIntent.putExtra(EXTRA_OPEN_APP, false);
        PendingIntent stopOnlyPendingIntent = PendingIntent.getService(
            this, STOP_ACTION_REQ, stopOnlyIntent, piFlags
        );

        Intent tapOpenIntent = new Intent(this, AlarmRingingService.class);
        tapOpenIntent.setAction(ACTION_STOP);
        tapOpenIntent.putExtra(EXTRA_OPEN_APP, true);
        PendingIntent tapOpenPendingIntent = PendingIntent.getService(
            this, TAP_OPEN_REQ, tapOpenIntent, piFlags
        );

        Intent fullScreenOpenIntent = new Intent(this, MainActivity.class);
        fullScreenOpenIntent.setFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
        );
        PendingIntent openPendingIntent = PendingIntent.getActivity(
            this, FULL_SCREEN_OPEN_REQ, fullScreenOpenIntent, piFlags
        );

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setContentIntent(tapOpenPendingIntent)
            .setFullScreenIntent(openPendingIntent, true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "\uD83D\uDD15 Stop Alarm", stopOnlyPendingIntent)
            .build();
    }

    @SuppressWarnings("deprecation")
    private void requestAlarmAudioFocus(AudioAttributes attrs) {
        try {
            if (audioManager == null) {
                audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            }
            if (audioManager == null) {
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioFocusRequest req = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attrs)
                    .setWillPauseWhenDucked(false)
                    .build();
                audioFocusRequest = req;
                audioManager.requestAudioFocus(req);
            } else {
                audioManager.requestAudioFocus(
                    null,
                    AudioManager.STREAM_ALARM,
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to request alarm audio focus", e);
        }
    }

    @SuppressWarnings("deprecation")
    private void abandonAlarmAudioFocus() {
        try {
            if (audioManager == null) {
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (audioFocusRequest instanceof AudioFocusRequest) {
                    audioManager.abandonAudioFocusRequest((AudioFocusRequest) audioFocusRequest);
                }
                audioFocusRequest = null;
            } else {
                audioManager.abandonAudioFocus(null);
            }
        } catch (Exception ignored) {
        }
    }

    private void startAlarmSound() {
        releaseMediaPlayer();
        int[] ringtoneTypes = new int[] {
            RingtoneManager.TYPE_ALARM,
            RingtoneManager.TYPE_RINGTONE,
            RingtoneManager.TYPE_NOTIFICATION
        };
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        requestAlarmAudioFocus(attrs);

        for (int type : ringtoneTypes) {
            Uri alarmUri = RingtoneManager.getDefaultUri(type);
            if (alarmUri == null) {
                continue;
            }
            try {
                mediaPlayer = new MediaPlayer();
                mediaPlayer.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);
                mediaPlayer.setAudioAttributes(attrs);
                mediaPlayer.setDataSource(this, alarmUri);
                mediaPlayer.setLooping(true);
                mediaPlayer.prepare();
                mediaPlayer.start();
                return;
            } catch (Exception e) {
                Log.w(TAG, "Failed to play alarm URI for type " + type + ", trying fallback", e);
                releaseMediaPlayer();
            }
        }
        Log.e(TAG, "No playable alarm, ringtone, or notification URI available");
    }

    private void releaseMediaPlayer() {
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) {
                    mediaPlayer.stop();
                }
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.reset();
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.release();
            } catch (Exception ignored) {
            }
            mediaPlayer = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void startVibration() {
        stopVibration();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = (VibratorManager) getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
                vibrator = vm != null ? vm.getDefaultVibrator() : null;
            }
            if (vibrator == null) {
                vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null || !vibrator.hasVibrator()) {
                return;
            }
            long[] pattern = new long[] { 0, 800, 400, 800, 800 };
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                VibrationEffect effect = VibrationEffect.createWaveform(pattern, 0);
                VibrationAttributes vibAttrs = new VibrationAttributes.Builder()
                    .setUsage(VibrationAttributes.USAGE_ALARM)
                    .build();
                vibrator.vibrate(effect, vibAttrs);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                VibrationEffect effect = VibrationEffect.createWaveform(pattern, 0);
                AudioAttributes vibAudioAttrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
                vibrator.vibrate(effect, vibAudioAttrs);
            } else {
                vibrator.vibrate(pattern, 0);
            }
        } catch (Exception e) {
            Log.e(TAG, "Failed to start alarm vibration", e);
        }
    }

    private void stopVibration() {
        if (vibrator != null) {
            try {
                vibrator.cancel();
            } catch (Exception ignored) {
            }
            vibrator = null;
        }
    }
}
