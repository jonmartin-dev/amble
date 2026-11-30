package dev.jonmartin.amble;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import java.util.Iterator;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Handles notification shade actions (Done, Snooze 1 hr, Undo and Dismiss) silently in the
 * background without opening Amble. Changes are queued in SharedPreferences and applied at once
 * when the WebView is alive, or on the very next open, while the home-screen widget and native
 * alarms update immediately.
 */
public class ReminderActionReceiver extends BroadcastReceiver {

    static final String ACTION_DONE = "dev.jonmartin.amble.REMINDER_DONE";
    static final String ACTION_SNOOZE = "dev.jonmartin.amble.REMINDER_SNOOZE";
    static final String ACTION_UNDO = "dev.jonmartin.amble.REMINDER_UNDO";
    static final String ACTION_DISMISS = "dev.jonmartin.amble.REMINDER_DISMISS";

    private static final long DEFAULT_SNOOZE_MS = 60L * 60 * 1000;
    private static final long UNDO_KEEP_MS = 60L * 60 * 1000;

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        String reminderId = intent.getStringExtra("reminderId");
        if (action == null) return;
        if (ACTION_DISMISS.equals(action)) {
            ReminderNotification.updateSummary(context);
            return;
        }
        if (reminderId == null || reminderId.isEmpty()) return;
        if (ACTION_DONE.equals(action)) {
            applyDone(context, reminderId);
        } else if (ACTION_SNOOZE.equals(action)) {
            long until = intent.getLongExtra("fireAt", 0);
            applySnooze(context, reminderId, until > 0 ? until : System.currentTimeMillis() + DEFAULT_SNOOZE_MS);
        } else if (ACTION_UNDO.equals(action)) {
            applyUndo(context, reminderId, intent.getStringExtra("token"));
        }
    }

    /** Marks a task done from the shade (or from the quick-snooze sheet) without opening Amble. */
    static boolean applyDone(Context context, String reminderId) {
        JSONObject reminder = ReminderNotification.lookup(context, reminderId);
        if (reminder == null) return false;
        String title = reminder.optString("title", "Task");
        String taskId = reminder.optString("taskId", "");
        boolean isTest = reminder.optBoolean("isTest", false) || ReminderNotification.TEST_ID.equals(reminderId);
        String token = UUID.randomUUID().toString();

        saveUndo(context, token, "done", reminder, 0);
        if (isTest) {
            ReminderNotification.showConfirmation(context, reminderId, "Done (sample)", title, token);
            return true;
        }
        ReminderNotification.cancelOneAlarm(context, reminderId);
        enqueueAction(context, token, "done", taskId, reminderId, 0, reminder.optLong("at", 0));
        TodayWidget.hideTask(context, taskId);
        ReminderNotification.showConfirmation(context, reminderId, "Done", title, token);
        RemindersPlugin.notifyPendingAction();
        return true;
    }

    /** Snoozes a reminder to `targetMs` immediately with a native alarm, without opening Amble. */
    static String applySnooze(Context context, String reminderId, long targetMs) {
        JSONObject reminder = ReminderNotification.lookup(context, reminderId);
        if (reminder == null) return null;
        String title = reminder.optString("title", "Task");
        String taskId = reminder.optString("taskId", "");
        boolean isTest = reminder.optBoolean("isTest", false) || ReminderNotification.TEST_ID.equals(reminderId);
        long prevAt = reminder.optLong("at", System.currentTimeMillis());
        String phrase = ReminderNotification.formatSnoozePhrase(context, targetMs);
        String token = UUID.randomUUID().toString();

        saveUndo(context, token, "snooze", reminder, targetMs);
        if (isTest) {
            ReminderNotification.showConfirmation(context, reminderId, "Snoozed " + phrase + " (sample)", title, token);
            return phrase;
        }
        try {
            JSONObject next = new JSONObject(reminder.toString());
            next.put("at", targetMs);
            ReminderNotification.scheduleOne(context, next);
        } catch (JSONException ignored) {}
        enqueueAction(context, token, "snooze", taskId, reminderId, targetMs, prevAt);
        ReminderNotification.showConfirmation(context, reminderId, "Snoozed " + phrase, title, token);
        RemindersPlugin.notifyPendingAction();
        return phrase;
    }

    /** Reverts a Done or Snooze tapped within the quiet Undo window, restoring the notification. */
    private static void applyUndo(Context context, String reminderId, String token) {
        if (token == null || token.isEmpty()) return;
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject records = ReminderCheck.read(prefs, ReminderNotification.UNDO_RECORDS);
        JSONObject record = records.optJSONObject(token);
        if (record == null) return;
        records.remove(token);
        prefs.edit().putString(ReminderNotification.UNDO_RECORDS, records.toString()).apply();

        String op = record.optString("op", "");
        JSONObject reminder = record.optJSONObject("reminder");
        if (reminder == null) return;
        boolean isTest = reminder.optBoolean("isTest", false) || ReminderNotification.TEST_ID.equals(reminderId);
        if (isTest) {
            ReminderNotification.show(context, reminder, true);
            return;
        }

        String taskId = reminder.optString("taskId", "");
        boolean wasStillQueued = removePendingAction(context, token);
        if ("done".equals(op)) {
            if (!wasStillQueued) {
                // WebView already applied Done; queue a reopen so it's reversed cleanly.
                enqueueAction(context, UUID.randomUUID().toString(), "reopen", taskId, reminderId, 0, reminder.optLong("at", 0));
                RemindersPlugin.notifyPendingAction();
            }
            TodayWidget.restoreHiddenTask(context, taskId);
        } else if ("snooze".equals(op)) {
            ReminderNotification.cancelOneAlarm(context, reminderId);
            long prevAt = reminder.optLong("at", 0);
            if (prevAt > System.currentTimeMillis()) ReminderNotification.scheduleOne(context, reminder);
            if (!wasStillQueued && prevAt > 0) {
                enqueueAction(context, UUID.randomUUID().toString(), "snooze", taskId, reminderId, prevAt, 0);
                RemindersPlugin.notifyPendingAction();
            }
        }
        ReminderNotification.show(context, reminder, true);
    }

    private static void enqueueAction(Context context, String id, String op, String taskId, String reminderId, long fireAt, long prevAt) {
        JSONArray actions = ReminderNotification.readPendingActions(context);
        JSONObject entry = new JSONObject();
        try {
            entry.put("id", id);
            entry.put("op", op);
            entry.put("taskId", taskId);
            entry.put("reminderId", reminderId);
            if (fireAt > 0) entry.put("fireAt", fireAt);
            if (prevAt > 0) entry.put("prevAt", prevAt);
            entry.put("at", System.currentTimeMillis());
            actions.put(entry);
        } catch (JSONException ignored) {}
        ReminderNotification.writePendingActions(context, actions);
    }

    private static boolean removePendingAction(Context context, String id) {
        JSONArray before = ReminderNotification.readPendingActions(context);
        JSONArray after = new JSONArray();
        boolean found = false;
        for (int i = 0; i < before.length(); i++) {
            JSONObject item = before.optJSONObject(i);
            if (item != null && id.equals(item.optString("id"))) {
                found = true;
            } else if (item != null) {
                after.put(item);
            }
        }
        if (found) ReminderNotification.writePendingActions(context, after);
        return found;
    }

    private static void saveUndo(Context context, String token, String op, JSONObject reminder, long snoozedTo) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject records = ReminderCheck.read(prefs, ReminderNotification.UNDO_RECORDS);
        long now = System.currentTimeMillis();
        for (Iterator<String> keys = records.keys(); keys.hasNext(); ) {
            JSONObject item = records.optJSONObject(keys.next());
            if (item != null && item.optLong("at", 0) < now - UNDO_KEEP_MS) keys.remove();
        }
        try {
            JSONObject rec = new JSONObject()
                .put("op", op)
                .put("reminder", new JSONObject(reminder.toString()))
                .put("snoozedTo", snoozedTo)
                .put("at", now);
            records.put(token, rec);
        } catch (JSONException ignored) {}
        prefs.edit().putString(ReminderNotification.UNDO_RECORDS, records.toString()).apply();
    }
}
