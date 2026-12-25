package dev.jonmartin.amble;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.util.ArrayMap;
import android.util.SizeF;
import android.view.View;
import android.widget.RemoteViews;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The home-screen widget: today's tasks and how full the day is, in the app's Material 3 colors.
 * The data lives in the app's WebView, which a widget can't read, so the app hands over a copy
 * whenever it changes (TodayWidgetPlugin), with its theme's colors for light and dark, and the
 * widget draws that until the day it's for is over. A task opens in the app; + opens quick add.
 * Nothing about it changes by itself but the day ending, so that's the one time it asks to be
 * drawn again, rather than every so often (which would wake a sleeping phone).
 */
public class TodayWidget extends AppWidgetProvider {

    static final String PREFS = "amble-widget";
    static final String KEY = "today";
    static final String HIDDEN = "hidden";
    private static final String DAY_ENDED = "dev.jonmartin.amble.DAY_ENDED";
    // How soon after that it's drawn again: the least Android allows without asking for exact alarms.
    private static final long WITHIN_MS = 10 * 60 * 1000;
    private static final String SCHEME = "dev.jonmartin.amble";
    // Before Android 12 the list can't scroll, so it shows what fits.
    private static final int ROWS_WITHOUT_SCROLLING = 4;
    // Shorter than this (in dp), an empty day leaves out its art to fit.
    private static final float ROOM_FOR_ART = 215f;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        for (int id : ids) manager.updateAppWidget(id, render(context));
        drawAgainAfterToday(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (DAY_ENDED.equals(intent.getAction())) refresh(context);
        else super.onReceive(context, intent);
    }

    @Override
    public void onDisabled(Context context) {
        context.getSystemService(AlarmManager.class).cancel(dayEnded(context));
    }

    /** Draws every Amble widget again, after the app handed over a new day. */
    static void refresh(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, TodayWidget.class));
        for (int id : ids) manager.updateAppWidget(id, render(context));
        if (ids.length > 0) drawAgainAfterToday(context);
    }

    private static PendingIntent dayEnded(Context context) {
        Intent intent = new Intent(context, TodayWidget.class).setAction(DAY_ENDED);
        return PendingIntent.getBroadcast(context, 3, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Once the day it shows is over, and the phone is awake anyway: an alarm that wakes nothing. */
    private static void drawAgainAfterToday(Context context) {
        JSONObject day = saved(context);
        long over = day == null ? 0 : day.optLong("validUntil");
        if (over > System.currentTimeMillis()) context.getSystemService(AlarmManager.class).setWindow(AlarmManager.RTC, over + 1000, WITHIN_MS, dayEnded(context));
    }

    /** Hides a task finished from the notification shade right away, before Amble next opens. */
    static void hideTask(Context context, String taskId) {
        if (taskId == null || taskId.isEmpty()) return;
        JSONObject hidden = hiddenIds(context);
        try {
            hidden.put(taskId, true);
        } catch (Exception ignored) {}
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(HIDDEN, hidden.toString()).apply();
        refresh(context);
    }

    /** Brings a task back on the widget when Done is undone from the notification shade. */
    static void restoreHiddenTask(Context context, String taskId) {
        if (taskId == null || taskId.isEmpty()) return;
        JSONObject hidden = hiddenIds(context);
        if (!hidden.has(taskId)) return;
        hidden.remove(taskId);
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(HIDDEN, hidden.toString()).apply();
        refresh(context);
    }

    private static JSONObject hiddenIds(Context context) {
        String json = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(HIDDEN, "{}");
        try {
            return new JSONObject(json);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    /** On Android 12 and up the home screen picks the version for the widget's size by itself. */
    private static RemoteViews render(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return render(context, false);
        Map<SizeF, RemoteViews> sizes = new ArrayMap<>();
        sizes.put(new SizeF(180f, 110f), render(context, true));
        sizes.put(new SizeF(180f, ROOM_FOR_ART), render(context, false));
        return new RemoteViews(sizes);
    }

    private static RemoteViews render(Context context, boolean compact) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_today);
        JSONObject day = saved(context);
        Palette colors = new Palette(context, day == null ? null : day.optJSONObject("colors"));

        colors.tint(views, R.id.widget_surface, "surface");
        colors.tint(views, R.id.widget_add_shape, "primaryContainer");
        colors.tint(views, R.id.widget_add_icon, "onPrimaryContainer");
        colors.text(views, R.id.widget_title, "onSurface");
        colors.text(views, R.id.widget_date, "onSurfaceVariant");
        colors.text(views, R.id.widget_note, "onSurfaceVariant");
        colors.tint(views, R.id.widget_empty_shape, "secondaryContainer");
        colors.tint(views, R.id.widget_empty_icon, "onSecondaryContainer");
        colors.text(views, R.id.widget_empty_title, "onSurface");
        colors.text(views, R.id.widget_empty_text, "onSurfaceVariant");
        // The home screen reuses the views it drew last time, so each part is set every time.
        views.setViewVisibility(R.id.widget_load, View.VISIBLE);
        views.setViewVisibility(R.id.widget_bar, View.VISIBLE);
        views.setViewVisibility(R.id.widget_list, View.GONE);
        views.setViewVisibility(R.id.widget_rows, View.GONE);
        views.setViewVisibility(R.id.widget_note, View.GONE);
        views.setViewVisibility(R.id.widget_empty, View.GONE);
        views.setViewVisibility(R.id.widget_empty_art, compact ? View.GONE : View.VISIBLE);
        views.setViewVisibility(R.id.widget_empty_title, View.VISIBLE);
        views.setTextViewText(R.id.widget_empty_text, context.getString(R.string.widget_clear_text));
        views.setOnClickPendingIntent(R.id.widget_header, open(context, "today", 0));
        views.setOnClickPendingIntent(android.R.id.background, open(context, "today", 0));
        views.setOnClickPendingIntent(R.id.widget_add, open(context, "add", 1));

        // A day that's over says nothing about today: the app fills it in next time it opens.
        if (day == null || day.optLong("validUntil") < System.currentTimeMillis()) {
            views.setTextViewText(R.id.widget_date, "");
            views.setViewVisibility(R.id.widget_load, View.GONE);
            views.setViewVisibility(R.id.widget_bar, View.GONE);
            views.setViewVisibility(R.id.widget_empty_title, View.GONE);
            views.setTextViewText(R.id.widget_empty_text, context.getString(R.string.widget_stale_text));
            views.setViewVisibility(R.id.widget_empty, View.VISIBLE);
            return views;
        }

        views.setTextViewText(R.id.widget_date, day.optString("date"));
        boolean heavy = day.optBoolean("heavy");
        views.setTextViewText(R.id.widget_load, day.optString("load"));
        colors.pill(views, R.id.widget_load, heavy ? "warmContainer" : "secondaryContainer", heavy ? "onWarmContainer" : "onSecondaryContainer");
        // Anything planned shows at least a sliver; nothing planned, an empty track.
        int percent = day.optInt("percent");
        views.setProgressBar(R.id.widget_bar, 100, percent > 0 ? Math.max(percent, 2) : 0, false);
        colors.bar(views, R.id.widget_bar, heavy ? "warm" : "primary", "track");

        JSONArray rawTasks = day.optJSONArray("tasks");
        JSONObject hidden = hiddenIds(context);
        JSONArray tasks = new JSONArray();
        if (rawTasks != null) {
            for (int i = 0; i < rawTasks.length(); i++) {
                JSONObject task = rawTasks.optJSONObject(i);
                if (task != null && !hidden.optBoolean(task.optString("id"), false)) tasks.put(task);
            }
        }
        int count = tasks.length();
        if (count == 0) {
            if (rawTasks != null && rawTasks.length() > 0) {
                // Every remaining task was finished from the notification shade before the app reopened.
                views.setTextViewText(R.id.widget_load, "All done");
                colors.pill(views, R.id.widget_load, "secondaryContainer", "onSecondaryContainer");
                views.setProgressBar(R.id.widget_bar, 100, 0, false);
                colors.bar(views, R.id.widget_bar, "primary", "track");
            }
            views.setViewVisibility(R.id.widget_empty, View.VISIBLE);
            return views;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            RemoteViews.RemoteCollectionItems.Builder items = new RemoteViews.RemoteCollectionItems.Builder().setHasStableIds(true).setViewTypeCount(1);
            for (int i = 0; i < count; i++) {
                JSONObject task = tasks.optJSONObject(i);
                RemoteViews row = row(context, colors, task, i, count);
                row.setOnClickFillInIntent(R.id.row, new Intent().setData(link("task/" + task.optString("id"))));
                items.addItem(task.optString("id").hashCode(), row);
            }
            views.setRemoteAdapter(R.id.widget_list, items.build());
            Intent template = new Intent(Intent.ACTION_VIEW).setClass(context, MainActivity.class);
            views.setPendingIntentTemplate(
                R.id.widget_list,
                PendingIntent.getActivity(context, 2, template, PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT)
            );
            views.setViewVisibility(R.id.widget_list, View.VISIBLE);
        } else {
            views.removeAllViews(R.id.widget_rows);
            int shown = Math.min(count, ROWS_WITHOUT_SCROLLING);
            for (int i = 0; i < shown; i++) {
                JSONObject task = tasks.optJSONObject(i);
                RemoteViews row = row(context, colors, task, i, shown);
                row.setOnClickPendingIntent(R.id.row, open(context, "task/" + task.optString("id"), 10 + i));
                views.addView(R.id.widget_rows, row);
            }
            views.setViewVisibility(R.id.widget_rows, View.VISIBLE);
            if (count > shown) note(views, "and " + (count - shown) + " more");
        }
        return views;
    }

    /** Row `i` of `count`, shaped as part of one group: round where it starts and ends, joined between. */
    private static RemoteViews row(Context context, Palette colors, JSONObject task, int i, int count) {
        RemoteViews row = new RemoteViews(context.getPackageName(), R.layout.widget_today_row);
        int shape = count == 1 ? R.drawable.widget_row_single
            : i == 0 ? R.drawable.widget_row_first
            : i == count - 1 ? R.drawable.widget_row_last
            : R.drawable.widget_row_middle;
        row.setImageViewResource(R.id.row_shape, shape);
        row.setTextViewText(R.id.row_title, task.optString("title"));
        row.setTextViewText(R.id.row_label, task.optString("label"));
        colors.tint(row, R.id.row_shape, "row");
        colors.tint(row, R.id.row_ring, task.optBoolean("mustDo") ? "primary" : "outline");
        colors.text(row, R.id.row_title, "onSurface");
        colors.text(row, R.id.row_label, task.optBoolean("due") ? "warm" : "onSurfaceVariant");
        return row;
    }

    private static void note(RemoteViews views, String text) {
        views.setTextViewText(R.id.widget_note, text);
        views.setViewVisibility(R.id.widget_note, View.VISIBLE);
    }

    private static Uri link(String path) {
        return Uri.parse(SCHEME + "://" + path);
    }

    /** Opens the app at `path` (the app's App plugin passes the link to the page). */
    private static PendingIntent open(Context context, String path, int code) {
        Intent intent = new Intent(Intent.ACTION_VIEW, link(path), context, MainActivity.class);
        return PendingIntent.getActivity(context, code, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static JSONObject saved(Context context) {
        String json = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null);
        if (json == null) return null;
        try {
            return new JSONObject(json);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * The app's theme colors, light and dark. Android 12 and up switch between them by themselves
     * when the phone goes dark; before that, the widget takes the ones for now.
     */
    private static final class Palette {

        // Amble's default theme (Grove), until the app hands over its own.
        private static final String DEFAULTS =
            "{\"light\":{\"surface\":\"#F4FBF7\",\"row\":\"#E3EAE6\",\"onSurface\":\"#171D1A\",\"onSurfaceVariant\":\"#3F4945\"," +
            "\"primary\":\"#2E6A57\",\"primaryContainer\":\"#B1F0D7\",\"onPrimaryContainer\":\"#002117\"," +
            "\"secondaryContainer\":\"#CDE9DD\",\"onSecondaryContainer\":\"#082019\",\"outline\":\"#6F7975\",\"track\":\"#D7E7E0\"," +
            "\"warm\":\"#8B5000\",\"warmContainer\":\"#FFDCBE\",\"onWarmContainer\":\"#2C1600\"}," +
            "\"dark\":{\"surface\":\"#0F1512\",\"row\":\"#252B28\",\"onSurface\":\"#DEE4DF\",\"onSurfaceVariant\":\"#BFC9C3\"," +
            "\"primary\":\"#95D4BD\",\"primaryContainer\":\"#0F513F\",\"onPrimaryContainer\":\"#B1F0D7\"," +
            "\"secondaryContainer\":\"#334B42\",\"onSecondaryContainer\":\"#CDE9DD\",\"outline\":\"#89938E\",\"track\":\"#2C3A34\"," +
            "\"warm\":\"#FFB870\",\"warmContainer\":\"#6A3C00\",\"onWarmContainer\":\"#FFDCBE\"}}";

        private final JSONObject light;
        private final JSONObject dark;
        private final boolean night;

        Palette(Context context, JSONObject given) {
            JSONObject defaults;
            try {
                defaults = new JSONObject(DEFAULTS);
            } catch (Exception e) {
                throw new IllegalStateException(e);
            }
            JSONObject colors = given != null && given.has("light") && given.has("dark") ? given : defaults;
            light = colors.optJSONObject("light");
            dark = colors.optJSONObject("dark");
            night = (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        }

        private static int parse(JSONObject from, String key) {
            try {
                return Color.parseColor(from.optString(key, "#808080"));
            } catch (IllegalArgumentException e) {
                return Color.GRAY;
            }
        }

        private void set(RemoteViews views, int id, String method, String key) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                views.setColorInt(id, method, parse(light, key), parse(dark, key));
            } else {
                views.setInt(id, method, parse(night ? dark : light, key));
            }
        }

        /** Colors a white shape or icon. */
        void tint(RemoteViews views, int id, String key) {
            set(views, id, "setColorFilter", key);
        }

        void text(RemoteViews views, int id, String key) {
            set(views, id, "setTextColor", key);
        }

        /**
         * A text on a tinted pill (Android 12 and up; before that it keeps the default theme's, since
         * an older widget can't tint a background).
         */
        void pill(RemoteViews views, int id, String background, String text) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
            views.setColorStateList(id, "setBackgroundTintList", ColorStateList.valueOf(parse(light, background)), ColorStateList.valueOf(parse(dark, background)));
            text(views, id, text);
        }

        /** The load bar's fill and track (Android 12 and up; before that it keeps the default theme's). */
        void bar(RemoteViews views, int id, String fill, String track) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
            views.setColorStateList(id, "setProgressTintList", ColorStateList.valueOf(parse(light, fill)), ColorStateList.valueOf(parse(dark, fill)));
            views.setColorStateList(id, "setProgressBackgroundTintList", ColorStateList.valueOf(parse(light, track)), ColorStateList.valueOf(parse(dark, track)));
        }
    }
}
