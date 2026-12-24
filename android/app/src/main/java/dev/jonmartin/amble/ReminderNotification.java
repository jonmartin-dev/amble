package dev.jonmartin.amble;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;
import android.text.format.DateFormat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.io.File;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Unified native Android reminder notifications: rich expanded details (notes, steps, grocery
 * list items, photos), theme-matched colors, lock-screen privacy for private groups, smart
 * grouping when more than one reminder is showing, silent in-shade Done and Snooze actions with
 * Undo, and auto-cleanup once a task is finished or moved elsewhere.
 */
public final class ReminderNotification {

    static final String CHANNEL = "reminders";
    static final String GROUP_KEY = "dev.jonmartin.amble.REMINDERS";
    static final int SUMMARY_ID = 0x5A000001;
    static final String TEST_ID = "amble-test";

    private static final String SCHEME = "dev.jonmartin.amble";
    private static final int DEFAULT_COLOR = 0xFF2E6A57;
    private static final long KEEP_MS = 7L * 24 * 60 * 60 * 1000;
    private static final long UNDO_TIMEOUT_MS = 5500L;
    private static final int MAX_PHOTO_PX = 900;

    // Keys in ReminderCheck's shared preferences file ("amble-reminders").
    static final String SCHEDULED = "scheduledRich";
    static final String DELIVERED = "deliveredRich";
    static final String PENDING_ACTIONS = "pendingActions";
    static final String UNDO_RECORDS = "undoRecords";
    static final String COLORS = "themeColors";

    // Extras stored on each posted Android Notification so grouping and auto-cleanup can inspect it.
    static final String EXTRA_REMINDER_ID = "amble.reminderId";
    static final String EXTRA_TASK_ID = "amble.taskId";
    static final String EXTRA_SHOWN_AT = "amble.shownAt";
    static final String EXTRA_IS_UNDO = "amble.isUndo";
    static final String EXTRA_IS_TEST = "amble.isTest";

    private static final Object ACTIONS_LOCK = new Object();

    private ReminderNotification() {}

    /** Stable positive notification id bounded so `id * 5 + 5` never overflows signed 32-bit int. */
    static int notificationId(String reminderId) {
        int id = (reminderId.hashCode() & 0x7fffffff) % 400_000_000;
        return id == 0 ? 1 : id;
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("The reminders you set on tasks");
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    static boolean notificationsEnabled(Context context) {
        return NotificationManagerCompat.from(context).areNotificationsEnabled();
    }

    static boolean canScheduleExact(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        return alarms == null || alarms.canScheduleExactAlarms();
    }

    /** Directory holding small cached photo previews for expanded BigPictureStyle notifications. */
    static File photoDir(Context context) {
        File dir = new File(context.getFilesDir(), "reminder-thumbs");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    static File photoFile(Context context, String fileId) {
        String safe = fileId.replaceAll("[^a-zA-Z0-9_-]", "");
        return new File(photoDir(context), safe + ".img");
    }

    private static Bitmap loadPhoto(Context context, String fileId) {
        if (fileId == null || fileId.isEmpty()) return null;
        File file = photoFile(context, fileId);
        if (!file.isFile()) return null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
            int sample = 1;
            int largest = Math.max(bounds.outWidth, bounds.outHeight);
            while (largest / sample > MAX_PHOTO_PX) sample *= 2;
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            return BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** Reads the user's current Amble theme palette (light or dark) for notification tint and snooze sheet. */
    static JSONObject activePalette(Context context) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject colors = ReminderCheck.read(prefs, COLORS);
        boolean dark = (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        JSONObject mode = colors.optJSONObject(dark ? "dark" : "light");
        if (mode != null && mode.length() > 0) return mode;
        try {
            return new JSONObject(
                dark
                    ? "{\"surface\":\"#0F1512\",\"row\":\"#252B28\",\"onSurface\":\"#DEE4DF\",\"onSurfaceVariant\":\"#BFC9C3\",\"primary\":\"#95D4BD\",\"primaryContainer\":\"#0F513F\",\"onPrimaryContainer\":\"#B1F0D7\",\"secondaryContainer\":\"#334B42\",\"onSecondaryContainer\":\"#CDE9DD\",\"outline\":\"#89938E\"}"
                    : "{\"surface\":\"#F4FBF7\",\"row\":\"#E3EAE6\",\"onSurface\":\"#171D1A\",\"onSurfaceVariant\":\"#3F4945\",\"primary\":\"#2E6A57\",\"primaryContainer\":\"#B1F0D7\",\"onPrimaryContainer\":\"#002117\",\"secondaryContainer\":\"#CDE9DD\",\"onSecondaryContainer\":\"#082019\",\"outline\":\"#6F7975\"}"
            );
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    static int parseColor(JSONObject palette, String key, int fallback) {
        String hex = palette.optString(key, "");
        if (hex.isEmpty()) return fallback;
        try {
            return Color.parseColor(hex);
        } catch (IllegalArgumentException e) {
            return fallback;
        }
    }

    private static int accentColor(Context context) {
        // Notification accent icons look best with the light-mode primary (saturated enough on both light and dark shades).
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject colors = ReminderCheck.read(prefs, COLORS);
        JSONObject light = colors.optJSONObject("light");
        if (light != null) return parseColor(light, "primary", DEFAULT_COLOR);
        return DEFAULT_COLOR;
    }

    static void saveColors(Context context, JSONObject colors) {
        if (colors == null) return;
        ReminderCheck.prefs(context).edit().putString(COLORS, colors.toString()).apply();
    }

    /**
     * Posts a rich reminder notification and records its snapshot so Done, Snooze, Later and Undo
     * work silently without opening Amble.
     */
    static boolean show(Context context, JSONObject reminder, boolean silent) {
        if (reminder == null || !notificationsEnabled(context)) return false;
        ensureChannel(context);
        String reminderId = reminder.optString("id", "");
        String taskId = reminder.optString("taskId", "");
        String title = reminder.optString("title", "");
        if (reminderId.isEmpty() || title.isEmpty()) return false;

        boolean isTest = reminder.optBoolean("isTest", false) || TEST_ID.equals(reminderId);
        boolean isPrivate = reminder.optBoolean("isPrivate", false);
        long at = reminder.optLong("at", System.currentTimeMillis());
        int id = notificationId(reminderId);
        int color = accentColor(context);

        String subText = text(reminder, "subText");
        String body = text(reminder, "body");
        String notes = text(reminder, "notes");
        String dueLabel = text(reminder, "dueLabel");
        String fromName = text(reminder, "fromName");
        String handedBackNote = text(reminder, "handedBackNote");
        String listId = text(reminder, "listId");
        String listName = text(reminder, "listName");
        String linkTitle = text(reminder, "linkTitle");
        String linkUrl = text(reminder, "linkUrl");
        String photoFileId = text(reminder, "photoFileId");
        JSONArray listItems = reminder.optJSONArray("listItems");
        JSONArray steps = reminder.optJSONArray("steps");
        int listCount = reminder.optInt("listCount", listItems == null ? 0 : listItems.length());
        int stepsTotal = reminder.optInt("stepsTotal", steps == null ? 0 : steps.length());
        int stepsDone = reminder.optInt("stepsDone", 0);

        String collapsed = body != null ? body : (dueLabel != null ? dueLabel : "Tap to open, or finish right here");

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_amble)
            .setColor(color)
            .setContentTitle(title)
            .setContentText(collapsed)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setWhen(at > 0 ? at : System.currentTimeMillis())
            .setShowWhen(true)
            .setAutoCancel(true)
            .setSilent(silent)
            .setOnlyAlertOnce(silent)
            .setGroup(GROUP_KEY)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setContentIntent(openIntent(context, reminderId, taskId, listId, isTest, id))
            .setDeleteIntent(actionBroadcast(context, ReminderActionReceiver.ACTION_DISMISS, reminderId, null, id * 5 + 4));

        if (subText != null) builder.setSubText(subText);

        if (isPrivate) {
            Notification pub = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_amble)
                .setColor(color)
                .setContentTitle("Amble")
                .setContentText("Private reminder")
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .build();
            builder.setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(pub);
        } else {
            builder.setVisibility(NotificationCompat.VISIBILITY_PUBLIC);
        }

        // Pick the richest expanded layout for what this task carries.
        Bitmap photo = loadPhoto(context, photoFileId);
        if (photo != null) {
            builder.setLargeIcon(photo);
            NotificationCompat.BigPictureStyle style = new NotificationCompat.BigPictureStyle()
                .bigPicture(photo)
                .bigLargeIcon((Bitmap) null)
                .setBigContentTitle(title);
            String summary = expandedPhotoSummary(dueLabel, notes, listCount, listName, steps != null ? steps.length() : 0, subText);
            if (summary != null) style.setSummaryText(summary);
            builder.setStyle(style);
        } else if (listItems != null && listItems.length() > 0) {
            NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle().setBigContentTitle(title);
            if (dueLabel != null) style.addLine(dueLabel);
            int limit = Math.min(listItems.length(), dueLabel != null ? 5 : 6);
            for (int i = 0; i < limit; i++) {
                String item = listItems.optString(i, "").trim();
                if (!item.isEmpty()) style.addLine("○  " + item);
            }
            int extra = Math.max(0, listCount - limit);
            if (extra > 0) {
                style.setSummaryText("+" + extra + " more on " + (listName != null ? listName : "the list"));
            } else if (listName != null) {
                style.setSummaryText(listName + " · " + listCount + (listCount == 1 ? " item" : " items"));
            } else if (subText != null) {
                style.setSummaryText(subText);
            }
            builder.setStyle(style);
        } else if (steps != null && steps.length() > 0) {
            NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle().setBigContentTitle(title);
            if (dueLabel != null) style.addLine(dueLabel);
            int limit = Math.min(steps.length(), dueLabel != null ? 5 : 6);
            for (int i = 0; i < limit; i++) {
                String step = steps.optString(i, "").trim();
                if (!step.isEmpty()) style.addLine("○  " + step);
            }
            int remaining = Math.max(0, stepsTotal - stepsDone - limit);
            if (remaining > 0) {
                style.setSummaryText("+" + remaining + " more · " + stepsDone + " of " + stepsTotal + " done");
            } else if (stepsDone > 0) {
                style.setSummaryText(stepsDone + " of " + stepsTotal + " steps done");
            } else if (subText != null) {
                style.setSummaryText(subText);
            }
            builder.setStyle(style);
        } else {
            String expanded = buildBigText(dueLabel, fromName, handedBackNote, notes, linkTitle, linkUrl, listCount, listName);
            if (expanded != null && (!expanded.equals(collapsed) || expanded.length() > 48)) {
                NotificationCompat.BigTextStyle style = new NotificationCompat.BigTextStyle()
                    .bigText(expanded)
                    .setBigContentTitle(title);
                if (subText != null) style.setSummaryText(subText);
                builder.setStyle(style);
            }
        }

        // Done and Snooze 1 hr act in the background; Later opens the snooze sheet over whatever
        // app is in front.
        builder.addAction(
            new NotificationCompat.Action.Builder(
                R.drawable.ic_notif_done,
                "Done",
                actionBroadcast(context, ReminderActionReceiver.ACTION_DONE, reminderId, null, id * 5 + 1)
            )
                .setShowsUserInterface(false)
                .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_ARCHIVE)
                .build()
        );
        builder.addAction(
            new NotificationCompat.Action.Builder(
                R.drawable.ic_notif_snooze,
                "Snooze 1 hr",
                actionBroadcast(context, ReminderActionReceiver.ACTION_SNOOZE, reminderId, null, id * 5 + 2)
            )
                .setShowsUserInterface(false)
                .build()
        );
        builder.addAction(
            new NotificationCompat.Action.Builder(
                R.drawable.ic_notif_later,
                "Later…",
                snoozeActivityIntent(context, reminderId, id * 5 + 3)
            )
                .setShowsUserInterface(true)
                .build()
        );

        Bundle extras = new Bundle();
        extras.putString(EXTRA_REMINDER_ID, reminderId);
        extras.putString(EXTRA_TASK_ID, taskId);
        extras.putLong(EXTRA_SHOWN_AT, at);
        extras.putBoolean(EXTRA_IS_UNDO, false);
        extras.putBoolean(EXTRA_IS_TEST, isTest);
        builder.addExtras(extras);

        try {
            NotificationManagerCompat.from(context).notify(id, builder.build());
            saveDelivered(context, reminderId, reminder);
            updateSummary(context);
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }

    /**
     * Silently replaces the notification in-place with a calm confirmation ("Done" or "Snoozed
     * until …") and an Undo button that auto-vanishes after a few seconds. Never opens Amble.
     */
    static void showConfirmation(Context context, String reminderId, String headline, String taskTitle, String undoToken) {
        if (!notificationsEnabled(context)) return;
        ensureChannel(context);
        int id = notificationId(reminderId);
        int color = accentColor(context);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_amble)
            .setColor(color)
            .setContentTitle(headline)
            .setContentText(taskTitle)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setTimeoutAfter(UNDO_TIMEOUT_MS)
            .setDeleteIntent(actionBroadcast(context, ReminderActionReceiver.ACTION_DISMISS, reminderId, null, id * 5 + 4));

        if (undoToken != null && !undoToken.isEmpty()) {
            builder.addAction(
                new NotificationCompat.Action.Builder(
                    0,
                    "Undo",
                    actionBroadcast(context, ReminderActionReceiver.ACTION_UNDO, reminderId, undoToken, id * 5 + 5)
                )
                    .setShowsUserInterface(false)
                    .build()
            );
        }

        Bundle extras = new Bundle();
        extras.putString(EXTRA_REMINDER_ID, reminderId);
        extras.putBoolean(EXTRA_IS_UNDO, true);
        builder.addExtras(extras);

        try {
            NotificationManagerCompat.from(context).notify(id, builder.build());
            updateSummary(context);
        } catch (SecurityException ignored) {}
    }

    /** Keeps a clean bundled summary notification whenever two or more reminders are in the shade. */
    static void updateSummary(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        List<String> titles = new ArrayList<>();
        boolean summaryActive = false;
        for (StatusBarNotification sbn : manager.getActiveNotifications()) {
            if (sbn.getId() == SUMMARY_ID) {
                summaryActive = true;
                continue;
            }
            Notification n = sbn.getNotification();
            if (n == null || !GROUP_KEY.equals(n.getGroup())) continue;
            if (n.extras != null && n.extras.getBoolean(EXTRA_IS_UNDO, false)) continue;
            CharSequence title = n.extras != null ? n.extras.getCharSequence(Notification.EXTRA_TITLE) : null;
            if (title != null && title.length() > 0) titles.add(title.toString());
        }
        // Only cancel the group summary once zero children remain in GROUP_KEY: on Android,
        // cancelling a FLAG_GROUP_SUMMARY notification cancels every remaining child in its group.
        if (titles.isEmpty()) {
            if (summaryActive) manager.cancel(SUMMARY_ID);
            return;
        }
        if (titles.size() == 1) {
            if (!summaryActive) return;
            ensureChannel(context);
            Intent openToday = new Intent(Intent.ACTION_VIEW, Uri.parse(SCHEME + "://today"), context, MainActivity.class);
            PendingIntent pi = PendingIntent.getActivity(context, SUMMARY_ID, openToday, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification singleSummary = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_amble)
                .setColor(accentColor(context))
                .setContentTitle("1 reminder")
                .setContentText(titles.get(0))
                .setGroup(GROUP_KEY)
                .setGroupSummary(true)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setSilent(true)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build();
            try {
                NotificationManagerCompat.from(context).notify(SUMMARY_ID, singleSummary);
            } catch (SecurityException ignored) {}
            return;
        }
        ensureChannel(context);
        NotificationCompat.InboxStyle inbox = new NotificationCompat.InboxStyle()
            .setBigContentTitle(titles.size() + " reminders");
        for (int i = 0; i < Math.min(titles.size(), 6); i++) inbox.addLine(titles.get(i));
        if (titles.size() > 6) inbox.setSummaryText("+" + (titles.size() - 6) + " more");

        Intent openToday = new Intent(Intent.ACTION_VIEW, Uri.parse(SCHEME + "://today"), context, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(context, SUMMARY_ID, openToday, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        Notification summary = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_amble)
            .setColor(accentColor(context))
            .setContentTitle(titles.size() + " reminders")
            .setContentText(titles.get(0))
            .setStyle(inbox)
            .setGroup(GROUP_KEY)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(true)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build();
        try {
            NotificationManagerCompat.from(context).notify(SUMMARY_ID, summary);
        } catch (SecurityException ignored) {}
    }

    /**
     * Dismisses any visible reminder notifications whose task was finished/archived or whose
     * reminder was cleared or rescheduled to a later time on another device.
     */
    static void cleanupDelivered(Context context, JSONObject openTimes) {
        if (openTimes == null) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        long now = System.currentTimeMillis();
        boolean removedAny = false;
        for (StatusBarNotification sbn : manager.getActiveNotifications()) {
            if (sbn.getId() == SUMMARY_ID) continue;
            Notification n = sbn.getNotification();
            if (n == null || n.extras == null) continue;
            if (n.extras.getBoolean(EXTRA_IS_UNDO, false) || n.extras.getBoolean(EXTRA_IS_TEST, false)) continue;
            String reminderId = n.extras.getString(EXTRA_REMINDER_ID);
            if (reminderId == null || reminderId.isEmpty() || TEST_ID.equals(reminderId)) continue;
            long shownAt = n.extras.getLong(EXTRA_SHOWN_AT, 0);
            if (!openTimes.has(reminderId)) {
                manager.cancel(sbn.getId());
                removedAny = true;
            } else {
                long currentAt = openTimes.optLong(reminderId, 0);
                if (currentAt > shownAt + 1000 && currentAt > now) {
                    manager.cancel(sbn.getId());
                    removedAny = true;
                }
            }
        }
        if (removedAny) updateSummary(context);
    }

    /** Cancels every scheduled alarm and clears every Amble notification from the shade. */
    static void cancelAll(Context context) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject scheduled = ReminderCheck.read(prefs, SCHEDULED);
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) {
            for (Iterator<String> ids = scheduled.keys(); ids.hasNext(); ) {
                alarms.cancel(appAlarmIntent(context, ids.next()));
            }
        }
        prefs.edit().remove(SCHEDULED).remove(DELIVERED).apply();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancelAll();
    }

    /** Replaces the app's scheduled rich reminders and arms AlarmManager for each coming one. */
    static void syncScheduled(Context context, JSONArray reminders, JSONObject openTimes) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject before = ReminderCheck.read(prefs, SCHEDULED);
        JSONObject next = new JSONObject();
        long now = System.currentTimeMillis();
        if (reminders != null) {
            for (int i = 0; i < reminders.length(); i++) {
                JSONObject r = reminders.optJSONObject(i);
                if (r == null) continue;
                String id = r.optString("id", "");
                if (id.isEmpty() || r.optLong("at", 0) <= now) continue;
                try {
                    next.put(id, r);
                } catch (JSONException ignored) {}
            }
        }
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) {
            for (Iterator<String> ids = before.keys(); ids.hasNext(); ) {
                String id = ids.next();
                if (!next.has(id)) alarms.cancel(appAlarmIntent(context, id));
            }
        }
        prefs.edit().putString(SCHEDULED, next.toString()).apply();
        armAll(context);
        if (openTimes != null) cleanupDelivered(context, openTimes);
    }

    /**
     * Arms AlarmManager for every future reminder in SCHEDULED (safe on boot, update, or snooze), and
     * shows any that came due in the last few hours with nothing to show it.
     */
    static void armAll(Context context) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject scheduled = ReminderCheck.read(prefs, SCHEDULED);
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms == null) return;
        long now = System.currentTimeMillis();
        boolean exact = canScheduleExact(context);
        for (Iterator<String> ids = scheduled.keys(); ids.hasNext(); ) {
            String id = ids.next();
            JSONObject r = scheduled.optJSONObject(id);
            if (r == null) continue;
            long at = r.optLong("at", 0);
            PendingIntent pi = appAlarmIntent(context, id);
            if (at <= now || hasPendingDone(context, id)) {
                alarms.cancel(pi);
                ReminderAlarm.showMissed(context, r);
            } else if (exact) {
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            }
        }
    }

    /** Schedules (or updates) one snoozed reminder directly in SCHEDULED and arms its alarm. */
    static void scheduleOne(Context context, JSONObject reminder) {
        if (reminder == null) return;
        String id = reminder.optString("id", "");
        long at = reminder.optLong("at", 0);
        if (id.isEmpty() || at <= System.currentTimeMillis()) return;
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject scheduled = ReminderCheck.read(prefs, SCHEDULED);
        try {
            scheduled.put(id, reminder);
        } catch (JSONException ignored) {}
        prefs.edit().putString(SCHEDULED, scheduled.toString()).apply();
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms == null) return;
        PendingIntent pi = appAlarmIntent(context, id);
        if (canScheduleExact(context)) {
            alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } else {
            alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
    }

    /**
     * Takes back the app's own alarm for a reminder the household has since moved, cleared or
     * finished on another device. Only one the household had for that very time (`before`): one it
     * never had hasn't synced yet, and one snoozed here has a time of its own. The app no longer
     * answers for that time then, so the check sets the alarm if the household brings it back (a
     * task opened again).
     */
    static void dropChanged(Context context, JSONObject before, JSONObject open) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject scheduled = ReminderCheck.read(prefs, SCHEDULED);
        JSONObject handed = ReminderCheck.read(prefs, ReminderCheck.HANDED);
        long now = System.currentTimeMillis();
        for (Iterator<String> ids = scheduled.keys(); ids.hasNext(); ) {
            String id = ids.next();
            JSONObject r = scheduled.optJSONObject(id);
            long at = r != null ? r.optLong("at", 0) : 0;
            if (at <= now || before.optLong(id, -1) != at || open.optLong(id, -1) == at) continue;
            cancelOneAlarm(context, id);
            handed.remove(id);
        }
        prefs.edit().putString(ReminderCheck.HANDED, handed.toString()).apply();
    }

    static void cancelOneAlarm(Context context, String reminderId) {
        if (reminderId == null || reminderId.isEmpty()) return;
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) alarms.cancel(appAlarmIntent(context, reminderId));
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject scheduled = ReminderCheck.read(prefs, SCHEDULED);
        if (scheduled.has(reminderId)) {
            scheduled.remove(reminderId);
            prefs.edit().putString(SCHEDULED, scheduled.toString()).apply();
        }
    }

    static PendingIntent appAlarmIntent(Context context, String reminderId) {
        Intent intent = new Intent(context, ReminderAlarm.class)
            .setData(Uri.parse("amble-app-reminder:" + Uri.encode(reminderId)))
            .putExtra("source", "app")
            .putExtra("reminderId", reminderId);
        return PendingIntent.getBroadcast(context, notificationId(reminderId), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Looks up a reminder's rich JSON from delivered or scheduled storage. */
    static JSONObject lookup(Context context, String reminderId) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject r = ReminderCheck.read(prefs, DELIVERED).optJSONObject(reminderId);
        if (r != null) return r;
        r = ReminderCheck.read(prefs, SCHEDULED).optJSONObject(reminderId);
        if (r != null) return r;
        return ReminderCheck.read(prefs, ReminderCheck.FOUND).optJSONObject(reminderId);
    }

    static void saveDelivered(Context context, String reminderId, JSONObject reminder) {
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject delivered = ReminderCheck.read(prefs, DELIVERED);
        long now = System.currentTimeMillis();
        for (Iterator<String> ids = delivered.keys(); ids.hasNext(); ) {
            JSONObject item = delivered.optJSONObject(ids.next());
            if (item != null && item.optLong("_savedAt", now) < now - KEEP_MS) ids.remove();
        }
        try {
            JSONObject copy = new JSONObject(reminder.toString());
            copy.put("_savedAt", now);
            delivered.put(reminderId, copy);
        } catch (JSONException ignored) {}
        prefs.edit().putString(DELIVERED, delivered.toString()).apply();
    }

    static boolean hasPendingDone(Context context, String reminderId) {
        JSONArray actions = readPendingActions(context);
        for (int i = 0; i < actions.length(); i++) {
            JSONObject a = actions.optJSONObject(i);
            if (a != null && "done".equals(a.optString("op")) && reminderId.equals(a.optString("reminderId"))) return true;
        }
        return false;
    }

    static JSONArray readPendingActions(Context context) {
        synchronized (ACTIONS_LOCK) {
            try {
                return new JSONArray(ReminderCheck.prefs(context).getString(PENDING_ACTIONS, "[]"));
            } catch (JSONException e) {
                return new JSONArray();
            }
        }
    }

    static void enqueuePendingAction(Context context, JSONObject entry) {
        synchronized (ACTIONS_LOCK) {
            JSONArray actions = readPendingActions(context);
            actions.put(entry);
            ReminderCheck.prefs(context).edit().putString(PENDING_ACTIONS, actions.toString()).commit();
        }
    }

    static boolean removePendingAction(Context context, String id) {
        synchronized (ACTIONS_LOCK) {
            JSONArray before = readPendingActions(context);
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
            if (found) ReminderCheck.prefs(context).edit().putString(PENDING_ACTIONS, after.toString()).commit();
            return found;
        }
    }

    static JSONArray drainPendingActions(Context context) {
        synchronized (ACTIONS_LOCK) {
            JSONArray queued = readPendingActions(context);
            if (queued.length() > 0) ReminderCheck.prefs(context).edit().putString(PENDING_ACTIONS, "[]").commit();
            return queued;
        }
    }

    static PendingIntent openIntent(Context context, String reminderId, String taskId, String listId, boolean isTest, int requestCode) {
        String uri;
        if (isTest) {
            uri = SCHEME + "://settings/notifications";
        } else if (listId != null && !listId.isEmpty()) {
            uri = SCHEME + "://list/" + Uri.encode(listId) + "?task=" + Uri.encode(taskId) + "&reminder=" + Uri.encode(reminderId) + "&from=reminder";
        } else {
            uri = SCHEME + "://task/" + Uri.encode(taskId) + "?reminder=" + Uri.encode(reminderId) + "&from=reminder";
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri), context, MainActivity.class);
        return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent actionBroadcast(Context context, String action, String reminderId, String token, int requestCode) {
        Uri data = Uri.parse("amble-notif://" + action + "/" + Uri.encode(reminderId) + (token != null ? "?t=" + Uri.encode(token) : ""));
        Intent intent = new Intent(action, data, context, ReminderActionReceiver.class)
            .putExtra("reminderId", reminderId);
        if (token != null) intent.putExtra("token", token);
        return PendingIntent.getBroadcast(context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static PendingIntent snoozeActivityIntent(Context context, String reminderId, int requestCode) {
        Intent intent = new Intent(context, ReminderSnoozeActivity.class)
            .setData(Uri.parse("amble-snooze://" + Uri.encode(reminderId)))
            .putExtra("reminderId", reminderId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Human-readable snooze time matching Amble's calm phrasing: "until 9:15 PM", "until tomorrow 9 AM". */
    static String formatSnoozePhrase(Context context, long targetMs) {
        Calendar now = Calendar.getInstance();
        Calendar target = Calendar.getInstance();
        target.setTimeInMillis(targetMs);
        String clock = DateFormat.getTimeFormat(context).format(target.getTime());
        if (sameDay(now, target)) return "until " + clock;
        Calendar tomorrow = (Calendar) now.clone();
        tomorrow.add(Calendar.DAY_OF_YEAR, 1);
        if (sameDay(tomorrow, target)) return "until tomorrow " + clock;
        String day = new SimpleDateFormat("EEE", Locale.getDefault()).format(target.getTime());
        long daysAhead = (targetMs - now.getTimeInMillis()) / (24L * 60 * 60 * 1000);
        if (daysAhead >= 6) day = new SimpleDateFormat("MMM d", Locale.getDefault()).format(target.getTime());
        return "until " + day + " " + clock;
    }

    private static boolean sameDay(Calendar a, Calendar b) {
        return a.get(Calendar.YEAR) == b.get(Calendar.YEAR) && a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR);
    }

    private static String buildBigText(
        String dueLabel,
        String fromName,
        String handedBackNote,
        String notes,
        String linkTitle,
        String linkUrl,
        int listCount,
        String listName
    ) {
        List<String> parts = new ArrayList<>();
        if (dueLabel != null) parts.add(dueLabel);
        if (handedBackNote != null) parts.add(fromName != null ? fromName + ": \"" + handedBackNote + "\"" : "\"" + handedBackNote + "\"");
        if (listName != null && listCount > 0) parts.add(listCount + " left on " + listName);
        if (notes != null) parts.add(notes);
        if (linkUrl != null) {
            String label = linkTitle != null ? linkTitle : hostOf(linkUrl);
            if (label != null) parts.add("Link: " + label);
        }
        if (parts.isEmpty()) return null;
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < parts.size(); i++) {
            if (i > 0) out.append('\n');
            out.append(parts.get(i));
        }
        return out.toString();
    }

    private static String expandedPhotoSummary(String dueLabel, String notes, int listCount, String listName, int openSteps, String subText) {
        if (listName != null && listCount > 0) return listCount + " on " + listName;
        if (openSteps > 0) return openSteps + (openSteps == 1 ? " step left" : " steps left");
        if (notes != null) {
            String first = notes.split("\n")[0].trim();
            if (!first.isEmpty()) return dueLabel != null ? dueLabel + " · " + first : first;
        }
        return dueLabel != null ? dueLabel : subText;
    }

    private static String hostOf(String url) {
        try {
            String host = Uri.parse(url).getHost();
            return host != null && host.startsWith("www.") ? host.substring(4) : host;
        } catch (Exception e) {
            return null;
        }
    }

    static String text(JSONObject obj, String key) {
        if (obj == null || obj.isNull(key)) return null;
        String v = obj.optString(key, "").trim();
        return v.isEmpty() ? null : v;
    }
}
