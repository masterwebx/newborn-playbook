package com.babyguide.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;

public class FeedAlarmReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String title = intent != null ? intent.getStringExtra(AlarmRingingService.EXTRA_TITLE) : null;
        String body = intent != null ? intent.getStringExtra(AlarmRingingService.EXTRA_BODY) : null;
        if (title == null || title.trim().isEmpty()) {
            title = "Feed Alarm";
        }
        if (body == null || body.trim().isEmpty()) {
            body = "Time for baby's next feed!";
        }

        context.stopService(new Intent(context, FeedCountdownService.class));

        Intent ringIntent = new Intent(context, AlarmRingingService.class);
        ringIntent.putExtra(AlarmRingingService.EXTRA_TITLE, title);
        ringIntent.putExtra(AlarmRingingService.EXTRA_BODY, body);
        ContextCompat.startForegroundService(context, ringIntent);
    }
}
