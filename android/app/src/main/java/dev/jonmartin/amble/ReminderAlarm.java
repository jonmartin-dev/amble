package dev.jonmartin.amble;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import java.util.Iterator;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Shows a scheduled reminder at its time, whether scheduled by the app itself (`source = "app"`)
 * or found by the background household check (`ReminderCheck`, `source = "check"`). Delegates
 * rendering to ReminderNotification so both paths look and act identically.
 */
public class ReminderAlarm extends BroadcastReceiver {

    private static final long KEEP_MS = 7L * 24 * 60 * 60 * 1000;

    /** The id the app's own notification for a reminder has (ReminderNotification.notificationId). */
    static int notificationId(String reminderId) {
        return ReminderNotification.notificationId(reminderId);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String reminderId = intent.getStringExtra("reminderId");
        if (reminderId == null || reminderId.isEmpty()) return;
        if (ReminderNotification.hasPendingDone(context, reminderId)) return;

        SharedPreferences prefs = ReminderCheck.prefs(context);
        String source = intent.getStringExtra("source");
        JSONObject reminder;
        if ("app".equals(source)) {
            reminder = ReminderCheck.read(prefs, ReminderNotification.SCHEDULED).optJSONObject(reminderId);
            if (reminder == null) return;
        } else {
            if (!prefs.getBoolean(ReminderCheck.ON, false)) return;
            reminder = ReminderCheck.read(prefs, ReminderCheck.FOUND).optJSONObject(reminderId);
            if (reminder == null) {
                // Fallback for an alarm armed by an older build that passed only flat extras.
                String taskId = intent.getStringExtra("taskId");
                String title = intent.getStringExtra("title");
                long at = intent.getLongExtra("at", -1);
                if (taskId == null || title == null) return;
                reminder = new JSONObject();
                try {
                    reminder.put("id", reminderId).put("taskId", taskId).put("title", title).put("at", at);
                    String body = intent.getStringExtra("body");
                    if (body != null) reminder.put("body", body);
                } catch (JSONException ignored) {}
            }
            long at = reminder.optLong("at", -1);
            JSONObject shown = ReminderCheck.read(prefs, ReminderCheck.SHOWN);
            if (ReminderCheck.read(prefs, ReminderCheck.HANDED).optLong(reminderId, -1) == at || shown.optLong(reminderId, -1) == at) return;
            if (!ReminderNotification.show(context, reminder, false)) return;
            recordShown(prefs, shown, reminderId, at);
            return;
        }

        long at = reminder.optLong("at", System.currentTimeMillis());
        JSONObject shown = ReminderCheck.read(prefs, ReminderCheck.SHOWN);
        if (shown.optLong(reminderId, -1) == at) return;
        if (!ReminderNotification.show(context, reminder, false)) return;
        recordShown(prefs, shown, reminderId, at);
    }

    private static void recordShown(SharedPreferences prefs, JSONObject shown, String reminderId, long at) {
        long now = System.currentTimeMillis();
        for (Iterator<String> ids = shown.keys(); ids.hasNext(); ) {
            if (shown.optLong(ids.next()) < now - KEEP_MS) ids.remove();
        }
        try {
            shown.put(reminderId, at);
        } catch (JSONException ignored) {}
        prefs.edit().putString(ReminderCheck.SHOWN, shown.toString()).apply();
    }
}
