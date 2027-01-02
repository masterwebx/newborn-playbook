package com.babyguide.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

public class BootReceiver extends BroadcastReceiver {

    private static final String TAG = "BootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) {
            return;
        }
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }

        SharedPreferences prefs = context.getSharedPreferences(FeedAlarmPlugin.PREFS_NAME, Context.MODE_PRIVATE);
        long triggerAtMs = prefs.getLong(FeedAlarmPlugin.KEY_TRIGGER_AT_MS, 0L);
        if (triggerAtMs <= 0L) {
            return;
        }

        if (triggerAtMs <= System.currentTimeMillis()) {
            FeedAlarmPlugin.clearPersistedAlarm(context);
            FeedCountdownHelper.cancel(context);
            return;
        }

        String title = prefs.getString(FeedAlarmPlugin.KEY_TITLE, "Feed Alarm");
        String body = prefs.getString(FeedAlarmPlugin.KEY_BODY, "Time for baby's next feed!");
        if (title == null || title.trim().isEmpty()) {
            title = "Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Time for baby's next feed!";
        }

        boolean exact = FeedAlarmPlugin.scheduleAlarmInSystem(context, triggerAtMs, title, body, false);
        FeedCountdownHelper.show(context, triggerAtMs, title, body);
        Log.i(TAG, "Rescheduled feed alarm after " + action + " (exact=" + exact + ", triggerAtMs=" + triggerAtMs + ")");
    }
}
