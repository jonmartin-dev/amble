package dev.jonmartin.amble;

import android.accounts.Account;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.text.TextUtils;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The phone's background check for reminders set somewhere else: through Claude, or in Amble in a
 * browser. About every 15 minutes (the shortest Android allows for background work), while
 * reminders are on and the household syncs, it reads the household as the app does, from its file
 * in Google Drive or from the household's own server, and sets an alarm (ReminderAlarm) for each
 * of this person's coming reminders the app hasn't scheduled itself. The app tells it what it
 * scheduled whenever it runs (ReminderCheckPlugin), so nothing shows twice. Nothing but Drive or
 * the household's server is involved.
 */
public class ReminderCheck extends Worker {

    static final String PREFS = "amble-reminders";
    static final String ON = "on";
    static final String FILE_ID = "fileId";
    static final String EMAIL = "email";
    static final String MEMBER_ID = "memberId";
    /** The household's own server, when it syncs with one instead of Drive, and this phone's sign-in there. */
    static final String SERVER = "server";
    static final String SERVER_TOKEN = "serverToken";
    /** The file's checksum (or the server's version) when it was last read, so an unchanged household isn't downloaded again. */
    static final String MD5 = "md5";
    /** The server's ETag for the lightweight /sync/reminders endpoint. */
    static final String REMINDERS_ETAG = "remindersEtag";
    /** { reminder id: time } the app scheduled itself, as JSON. */
    static final String HANDED = "handed";
    /** { reminder id: { at, taskId, title, body } } this check found, as JSON; alarms are set from it. */
    static final String FOUND = "found";
    /** { reminder id: time } this phone has shown, as JSON, so nothing shows twice for the same time. */
    static final String SHOWN = "shown";
    /** { reminder id: time } the app scheduled once and has since finished, moved or cleared, as JSON. */
    static final String DROPPED = "dropped";
    /** { reminder id: time } open in the household when this check last read it, as JSON. */
    static final String SEEN = "seen";
    /** When checking this household began: reminders from before then went off, or didn't, somewhere else. */
    static final String SINCE = "since";

    private static final String TAG = "AmbleReminderCheck";
    private static final String WORK = "reminder-check";
    private static final String DRIVE = "https://www.googleapis.com/drive/v3/files/";
    private static final List<Scope> SCOPES = Arrays.asList(
        new Scope("https://www.googleapis.com/auth/drive.appdata"),
        new Scope("https://www.googleapis.com/auth/drive.file")
    );
    // As many as the app hands the phone (AHEAD in native.ts), well under Android's limit on alarms.
    private static final int AHEAD = 100;
    private static final int TIMEOUT_MS = 30_000;
    // Cap expanded sync state reads so a corrupted or malicious gzip stream cannot exhaust memory.
    private static final int MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

    public ReminderCheck(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static JSONObject read(SharedPreferences prefs, String key) {
        try {
            return new JSONObject(prefs.getString(key, "{}"));
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    /** Checks about every 15 minutes while there's a network, from now on. */
    static void start(Context context) {
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(ReminderCheck.class, 15, TimeUnit.MINUTES)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build();
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.KEEP, request);
    }

    /** Stops checking, takes back every alarm it set, and clears stored server credentials. */
    static void stop(Context context) {
        WorkManager.getInstance(context).cancelUniqueWork(WORK);
        SharedPreferences prefs = prefs(context);
        prefs.edit().putBoolean(ON, false).apply();
        arm(context, prefs, new JSONObject());
        prefs
            .edit()
            .remove(MD5)
            .remove(REMINDERS_ETAG)
            .remove(HANDED)
            .remove(DROPPED)
            .remove(SEEN)
            .remove(SINCE)
            .remove(SERVER_TOKEN)
            .remove(SERVER)
            .remove(FILE_ID)
            .remove(EMAIL)
            .remove(MEMBER_ID)
            .apply();
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        SharedPreferences prefs = prefs(context);
        String fileId = prefs.getString(FILE_ID, null);
        String server = prefs.getString(SERVER, null);
        String memberId = prefs.getString(MEMBER_ID, null);
        if (!prefs.getBoolean(ON, false) || (fileId == null && server == null) || memberId == null) return Result.success();
        // Turned off in Android's settings: nothing it finds could show, until Amble opens and sees they're back.
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return Result.success();
        JSONObject found = read(prefs, FOUND);
        try {
            if (server != null) {
                String token = prefs.getString(SERVER_TOKEN, "");
                ServerReminders light = fromServerReminders(server, token, prefs);
                if (light != null) {
                    if (light.changed) {
                        found = light.coming;
                        settle(context, prefs, light.open);
                        Log.i(TAG, "Read reminders from server: " + found.length() + " coming");
                    }
                } else {
                    // Older server without /sync/reminders: fall back to full sync state.
                    JSONObject state = fromServer(server, token, prefs);
                    if (state != null) {
                        found = coming(state, memberId);
                        settle(context, prefs, openTimes(state, memberId));
                        Log.i(TAG, "Read the household from its server: " + found.length() + " coming reminders");
                    }
                }
                arm(context, prefs, found);
                return Result.success();
            }
            String token = token(context, prefs.getString(EMAIL, null));
            if (token == null) {
                Log.i(TAG, "Google wants a sign-in first; the app asks next time it opens");
            } else {
                String md5 = new JSONObject(getText(context, token, DRIVE + Uri.encode(fileId) + "?fields=md5Checksum", false)).optString("md5Checksum");
                if (md5.isEmpty() || !md5.equals(prefs.getString(MD5, null))) {
                    JSONObject state = new JSONObject(getText(context, token, DRIVE + Uri.encode(fileId) + "?alt=media", true));
                    found = coming(state, memberId);
                    settle(context, prefs, openTimes(state, memberId));
                    prefs.edit().putString(MD5, md5).apply();
                    Log.i(TAG, "Read the household: " + found.length() + " coming reminders");
                }
            }
        } catch (Exception e) {
            // Offline, signed out, or a file this version can't read: what it found before still
            // stands, and the next check tries again.
            Log.w(TAG, "Couldn't check the household: " + e);
        }
        // Every time, so alarms lost to a restart come back.
        arm(context, prefs, found);
        return Result.success();
    }

    /** A Drive token, given without asking, or null if Google wants the person to sign in again. */
    private static String token(Context context, String email) throws Exception {
        AuthorizationRequest.Builder request = AuthorizationRequest.builder().setRequestedScopes(SCOPES);
        if (email != null) request.setAccount(new Account(email, "com.google"));
        AuthorizationResult result = Tasks.await(Identity.getAuthorizationClient(context).authorize(request.build()), 30, TimeUnit.SECONDS);
        return result.hasResolution() ? null : result.getAccessToken();
    }

    /** The household as it is now: what's shown or set here for a reminder changed elsewhere goes. */
    private static void settle(Context context, SharedPreferences prefs, JSONObject open) {
        ReminderNotification.dropChanged(context, read(prefs, SEEN), open);
        ReminderNotification.cleanupDelivered(context, open);
        // Once the household has a change made in the app too, one it later has for that time is new:
        // a task opened again somewhere else.
        JSONObject dropped = read(prefs, DROPPED);
        for (Iterator<String> ids = dropped.keys(); ids.hasNext(); ) {
            String id = ids.next();
            if (open.optLong(id, -1) != dropped.optLong(id, -1)) ids.remove();
        }
        prefs.edit().putString(SEEN, open.toString()).putString(DROPPED, dropped.toString()).apply();
    }

    private static final class ServerReminders {
        final boolean changed;
        final JSONObject coming;
        final JSONObject open;

        ServerReminders(boolean changed, JSONObject coming, JSONObject open) {
            this.changed = changed;
            this.coming = coming;
            this.open = open;
        }
    }

    /**
     * Lightweight reminder check against GET /sync/reminders. Returns null when the server doesn't
     * have the endpoint, so the caller can fall back to /sync/state. A server from before it
     * answers a path it doesn't know with the app's page, not a 404.
     */
    private static ServerReminders fromServerReminders(String server, String token, SharedPreferences prefs) throws IOException, JSONException {
        HttpURLConnection connection = (HttpURLConnection) new URL(server + "/sync/reminders").openConnection();
        try {
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            String known = prefs.getString(REMINDERS_ETAG, null);
            if (known != null) connection.setRequestProperty("If-None-Match", known);
            int status = connection.getResponseCode();
            if (status == 404) return null;
            if (status == 304) return new ServerReminders(false, null, null);
            if (status != 200) throw new IOException("The server said " + status);
            String type = connection.getContentType();
            if (type == null || !type.startsWith("application/json")) return null;
            JSONObject body = new JSONObject(text(connection.getInputStream()));
            String etag = connection.getHeaderField("ETag");
            if (etag != null) prefs.edit().putString(REMINDERS_ETAG, etag).apply();
            JSONObject coming = body.optJSONObject("coming");
            JSONObject open = body.optJSONObject("open");
            return new ServerReminders(true, coming != null ? coming : new JSONObject(), open != null ? open : new JSONObject());
        } finally {
            connection.disconnect();
        }
    }

    /** The household from its own server, or null when it hasn't changed since the last check. */
    private static JSONObject fromServer(String server, String token, SharedPreferences prefs) throws IOException, JSONException {
        HttpURLConnection connection = (HttpURLConnection) new URL(server + "/sync/state").openConnection();
        try {
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            String known = prefs.getString(MD5, null);
            if (known != null) connection.setRequestProperty("If-None-Match", known);
            int status = connection.getResponseCode();
            if (status == 304) return null;
            // Signed out there: the app asks the person to sign in again next time it opens.
            if (status != 200) throw new IOException("The server said " + status);
            JSONObject state = new JSONObject(text(new GZIPInputStream(connection.getInputStream())));
            String etag = connection.getHeaderField("ETag");
            if (etag != null) prefs.edit().putString(MD5, etag).apply();
            return state;
        } finally {
            connection.disconnect();
        }
    }

    private static String getText(Context context, String token, String url, boolean gzip) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            int status = connection.getResponseCode();
            if (status == 401) {
                // Turned down: the next check asks for a fresh one.
                Identity.getAuthorizationClient(context).clearToken(ClearTokenRequest.builder().setToken(token).build());
            }
            if (status != 200) throw new IOException("Drive said " + status);
            InputStream stream = connection.getInputStream();
            return text(gzip ? new GZIPInputStream(stream) : stream);
        } finally {
            connection.disconnect();
        }
    }

    private static String text(InputStream in) throws IOException {
        try (InputStream stream = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int total = 0;
            for (int n; (n = stream.read(buffer)) > 0; ) {
                total += n;
                if (total > MAX_RESPONSE_BYTES) throw new IOException("Sync response exceeded " + MAX_RESPONSE_BYTES + " bytes");
                out.write(buffer, 0, n);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    /**
     * Every reminder for `memberId` on an open task in the household state, as { reminderId: fireAt }.
     * Used to clear delivered notifications once a task is completed or moved on another device.
     */
    static JSONObject openTimes(JSONObject state, String memberId) throws JSONException {
        JSONObject tables = state.getJSONObject("tables");
        Map<String, JSONObject> tasks = rows(tables.optJSONObject("tasks"));
        JSONObject out = new JSONObject();
        for (JSONObject r : rows(tables.optJSONObject("reminders")).values()) {
            JSONObject task = tasks.get(r.optString("task_id"));
            if (!memberId.equals(r.optString("member_id"))) continue;
            if (task == null || !"open".equals(task.optString("status"))) continue;
            out.put(r.optString("id"), r.optLong("fire_at"));
        }
        return out;
    }

    /**
     * This person's coming reminders on open tasks in a household's state (server/sync/state.ts),
     * and those due in the last few hours, in case this is the first the phone hears of them,
     * soonest first, with full rich context matching server/notify/reminders.ts.
     */
    static JSONObject coming(JSONObject state, String memberId) throws JSONException {
        JSONObject tables = state.getJSONObject("tables");
        Map<String, JSONObject> tasks = rows(tables.optJSONObject("tasks"));
        Map<String, JSONObject> members = rows(tables.optJSONObject("members"));
        Map<String, JSONObject> groups = rows(tables.optJSONObject("groups"));
        Map<String, JSONObject> subtasks = rows(tables.optJSONObject("subtasks"));
        Map<String, JSONObject> listItems = rows(tables.optJSONObject("list_items"));
        Map<String, JSONObject> links = rows(tables.optJSONObject("task_links"));
        JSONObject member = members.get(memberId);

        long now = System.currentTimeMillis();
        List<JSONObject> mine = new ArrayList<>();
        for (JSONObject r : rows(tables.optJSONObject("reminders")).values()) {
            JSONObject task = tasks.get(r.optString("task_id"));
            if (!memberId.equals(r.optString("member_id")) || r.optLong("fire_at") <= now - ReminderAlarm.LATE_MS) continue;
            if (task == null || !"open".equals(task.optString("status"))) continue;
            String groupId = text(task, "group_id");
            JSONObject group = groupId != null ? groups.get(groupId) : null;
            String priv = group != null ? text(group, "private_to") : null;
            if (priv != null && !memberId.equals(priv)) continue;
            mine.add(r);
        }
        mine.sort((a, b) -> Long.compare(a.optLong("fire_at"), b.optLong("fire_at")));

        Map<String, List<JSONObject>> subsByTask = new HashMap<>();
        for (JSONObject s : subtasks.values()) {
            String tid = s.optString("task_id");
            subsByTask.computeIfAbsent(tid, k -> new ArrayList<>()).add(s);
        }
        for (List<JSONObject> list : subsByTask.values()) list.sort((a, b) -> Integer.compare(a.optInt("sort_order"), b.optInt("sort_order")));

        Map<String, List<JSONObject>> itemsByList = new HashMap<>();
        for (JSONObject item : listItems.values()) {
            if (!item.isNull("checked_at")) continue;
            String gid = item.optString("group_id");
            itemsByList.computeIfAbsent(gid, k -> new ArrayList<>()).add(item);
        }
        for (List<JSONObject> list : itemsByList.values()) {
            list.sort((a, b) -> {
                int c = Integer.compare(a.optInt("sort_order"), b.optInt("sort_order"));
                return c != 0 ? c : Long.compare(a.optLong("created_at"), b.optLong("created_at"));
            });
        }

        Map<String, JSONObject> linkByTask = new HashMap<>();
        for (JSONObject l : links.values()) {
            String tid = l.optString("task_id");
            if (!linkByTask.containsKey(tid)) linkByTask.put(tid, l);
        }

        JSONObject found = new JSONObject();
        for (JSONObject r : mine.subList(0, Math.min(AHEAD, mine.size()))) {
            JSONObject task = tasks.get(r.optString("task_id"));
            String rid = r.optString("id");
            String tid = task.optString("id");
            long at = r.optLong("fire_at");

            String groupId = text(task, "group_id");
            JSONObject group = groupId != null ? groups.get(groupId) : null;
            String groupName = group != null ? text(group, "name") : null;

            String rawListId = text(task, "list_id");
            JSONObject rawList = rawListId != null ? groups.get(rawListId) : null;
            String listPriv = rawList != null ? text(rawList, "private_to") : null;
            JSONObject list = rawList != null && (listPriv == null || memberId.equals(listPriv)) ? rawList : null;
            String listId = list != null ? list.optString("id") : null;
            String listName = list != null ? text(list, "name") : null;
            boolean isPrivate = (group != null && text(group, "private_to") != null) || (list != null && text(list, "private_to") != null);

            String creatorId = text(task, "created_by_id");
            String fromName = null;
            if (creatorId != null && !memberId.equals(creatorId)) {
                JSONObject creator = members.get(creatorId);
                String full = creator != null ? text(creator, "name") : null;
                if (full != null) fromName = full.split("\\s+")[0];
            }

            List<JSONObject> taskSubs = subsByTask.getOrDefault(tid, Arrays.asList());
            JSONArray openSteps = new JSONArray();
            int stepsDone = 0;
            for (JSONObject s : taskSubs) {
                if (s.optInt("done", 0) != 0 || s.optBoolean("done", false)) stepsDone++;
                else if (openSteps.length() < 6) openSteps.put(s.optString("title"));
            }

            List<JSONObject> openList = listId != null ? itemsByList.getOrDefault(listId, Arrays.asList()) : Arrays.asList();
            JSONArray openItems = new JSONArray();
            for (int i = 0; i < Math.min(6, openList.size()); i++) {
                JSONObject it = openList.get(i);
                String q = text(it, "quantity");
                openItems.put(q != null ? it.optString("name") + " (" + q + ")" : it.optString("name"));
            }

            boolean mustDo = task.optInt("must_do", 0) != 0 || task.optBoolean("must_do", false);
            int est = task.isNull("estimate_minutes") ? 0 : task.optInt("estimate_minutes", 0);
            String dueLabel = dueLabel(task, member, at);
            String handedNote = text(task, "handed_back_note");
            String notes = text(task, "notes");
            if (notes != null) {
                notes = notes.replace("\r\n", "\n").trim();
                if (notes.length() > 600) notes = notes.substring(0, 599) + "…";
            }

            List<String> subParts = new ArrayList<>();
            String topName = groupName != null ? groupName : (listName != null && !listName.equals(task.optString("title")) ? listName : null);
            if (topName != null) subParts.add(topName);
            if (mustDo) subParts.add("Must do");
            if (est > 0) subParts.add(est < 60 ? est + " min" : (est % 60 == 0 ? (est / 60) + " h" : (est / 60) + " h " + (est % 60) + " min"));
            if (fromName != null) subParts.add("From " + fromName);
            String subText = subParts.isEmpty() ? null : TextUtils.join(" · ", subParts.subList(0, Math.min(2, subParts.size())));

            String body = body(task, member, at);
            if (body == null && listId != null && listName != null) {
                body = openList.isEmpty() ? "Open " + listName : openList.size() + " on " + listName;
            } else if (body == null && openSteps.length() > 0) {
                int left = taskSubs.size() - stepsDone;
                body = left + (left == 1 ? " step left: " : " steps left: ") + openSteps.optString(0);
            } else if (body == null && dueLabel != null) {
                body = dueLabel;
            }

            JSONObject link = linkByTask.get(tid);
            JSONObject one = new JSONObject()
                .put("id", rid)
                .put("at", at)
                .put("taskId", tid)
                .put("title", task.optString("title"))
                .put("isPrivate", isPrivate)
                .put("mustDo", mustDo)
                .put("steps", openSteps)
                .put("stepsTotal", taskSubs.size())
                .put("stepsDone", stepsDone)
                .put("listItems", openItems)
                .put("listCount", openList.size());
            if (body != null) one.put("body", body);
            if (subText != null) one.put("subText", subText);
            if (notes != null && !notes.isEmpty()) one.put("notes", notes);
            if (dueLabel != null) one.put("dueLabel", dueLabel);
            if (groupName != null) one.put("groupName", groupName);
            if (listId != null) one.put("listId", listId);
            if (listName != null) one.put("listName", listName);
            if (est > 0) one.put("estimateMinutes", est);
            if (fromName != null) one.put("fromName", fromName);
            if (handedNote != null) one.put("handedBackNote", handedNote);
            if (link != null) {
                one.put("linkUrl", text(link, "url"));
                String lt = text(link, "title");
                if (lt != null) one.put("linkTitle", lt);
            }
            found.put(rid, one);
        }
        return found;
    }

    private static String dueLabel(JSONObject task, JSONObject member, long at) {
        String due = text(task, "due_date");
        if (due == null || member == null) return null;
        String tz = text(member, "timezone");
        Calendar day = Calendar.getInstance(tz == null ? TimeZone.getDefault() : TimeZone.getTimeZone(tz));
        day.setTimeInMillis(at);
        if (day.get(Calendar.HOUR_OF_DAY) < member.optInt("day_cutoff_hour", 4)) day.add(Calendar.DAY_OF_MONTH, -1);
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT);
        format.setTimeZone(day.getTimeZone());
        if (due.equals(format.format(day.getTime()))) return "Due today";
        Calendar next = (Calendar) day.clone();
        next.add(Calendar.DAY_OF_MONTH, 1);
        if (due.equals(format.format(next.getTime()))) return "Due tomorrow";
        Calendar prev = (Calendar) day.clone();
        prev.add(Calendar.DAY_OF_MONTH, -1);
        if (due.equals(format.format(prev.getTime()))) return "Due yesterday";
        return null;
    }

    /** A table's living rows by id, each as { column: value }. */
    private static Map<String, JSONObject> rows(JSONObject table) throws JSONException {
        Map<String, JSONObject> out = new HashMap<>();
        if (table == null) return out;
        JSONArray cols = table.getJSONArray("cols");
        Map<String, String> dead = new HashMap<>();
        JSONArray removed = table.optJSONArray("dead");
        for (int i = 0; removed != null && i < removed.length(); i++) dead.put(removed.getJSONArray(i).getString(0), removed.getJSONArray(i).getString(1));
        JSONArray rows = table.getJSONArray("rows");
        for (int i = 0; i < rows.length(); i++) {
            JSONArray row = rows.getJSONArray(i);
            String gone = dead.get(row.getString(0));
            JSONArray times = row.optJSONArray(2);
            if (gone != null && times != null && gone.compareTo(latest(times)) > 0) continue;
            JSONArray values = row.getJSONArray(1);
            JSONObject obj = new JSONObject();
            for (int c = 0; c < cols.length(); c++) obj.put(cols.getString(c), values.opt(c));
            out.put(obj.optString("id"), obj);
        }
        return out;
    }

    private static String latest(JSONArray times) {
        String max = "";
        for (int i = 0; i < times.length(); i++) if (times.optString(i).compareTo(max) > 0) max = times.optString(i);
        return max;
    }

    /** The line under the title, as the app words it (reminderBody in server/notify/reminders.ts). */
    private static String body(JSONObject task, JSONObject member, long at) {
        String due = text(task, "due_date");
        if (due != null && member != null) {
            String tz = text(member, "timezone");
            Calendar day = Calendar.getInstance(tz == null ? TimeZone.getDefault() : TimeZone.getTimeZone(tz));
            day.setTimeInMillis(at);
            // The planning day turns over at the cutoff (4am), not midnight.
            if (day.get(Calendar.HOUR_OF_DAY) < member.optInt("day_cutoff_hour", 4)) day.add(Calendar.DAY_OF_MONTH, -1);
            SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT);
            format.setTimeZone(day.getTimeZone());
            if (due.equals(format.format(day.getTime()))) return "Due today";
            day.add(Calendar.DAY_OF_MONTH, 1);
            if (due.equals(format.format(day.getTime()))) return "Due tomorrow";
        }
        String notes = text(task, "notes");
        if (notes == null) return null;
        for (String line : notes.split("\n")) {
            String note = line.trim();
            if (!note.isEmpty()) return note.length() > 120 ? note.substring(0, 119) + "…" : note;
        }
        return null;
    }

    private static String text(JSONObject row, String col) {
        return row.isNull(col) ? null : row.optString(col);
    }

    /**
     * Sets an alarm for each reminder found that the app hasn't scheduled and that hasn't shown,
     * shows one that came due since the last check, and takes back the ones no longer wanted.
     */
    static void arm(Context context, SharedPreferences prefs, JSONObject found) {
        JSONObject handed = read(prefs, HANDED);
        JSONObject shown = read(prefs, SHOWN);
        JSONObject dropped = read(prefs, DROPPED);
        long since = prefs.getLong(SINCE, System.currentTimeMillis());
        JSONObject before = read(prefs, FOUND);
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        for (Iterator<String> ids = before.keys(); ids.hasNext(); ) {
            String id = ids.next();
            if (!found.has(id)) alarms.cancel(alarm(context, id, before.optJSONObject(id)));
        }
        long now = System.currentTimeMillis();
        boolean exact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarms.canScheduleExactAlarms();
        for (Iterator<String> ids = found.keys(); ids.hasNext(); ) {
            String id = ids.next();
            JSONObject reminder = found.optJSONObject(id);
            if (reminder == null) continue;
            long at = reminder.optLong("at");
            PendingIntent intent = alarm(context, id, reminder);
            if (handed.optLong(id, -1) == at || shown.optLong(id, -1) == at || dropped.optLong(id, -1) == at || ReminderNotification.hasPendingDone(context, id)) {
                alarms.cancel(intent);
            } else if (at <= now) {
                alarms.cancel(intent);
                if (at > since) ReminderAlarm.showMissed(context, reminder);
            } else if (exact) {
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, intent);
            } else {
                alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, intent);
            }
        }
        prefs.edit().putString(FOUND, found.toString()).apply();
    }

    private static PendingIntent alarm(Context context, String id, JSONObject reminder) {
        Intent intent = new Intent(context, ReminderAlarm.class)
            .setData(Uri.parse("amble-reminder:" + Uri.encode(id)))
            .putExtra("source", "check")
            .putExtra("reminderId", id);
        if (reminder != null) {
            intent
                .putExtra("taskId", reminder.optString("taskId"))
                .putExtra("title", reminder.optString("title"))
                .putExtra("body", reminder.isNull("body") ? null : reminder.optString("body"))
                .putExtra("at", reminder.optLong("at"));
        }
        return PendingIntent.getBroadcast(context, ReminderAlarm.notificationId(id), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
