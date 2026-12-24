package dev.jonmartin.amble;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The app's bridge to Amble's native rich reminder notifications (ReminderNotification,
 * ReminderActionReceiver, ReminderSnoozeActivity). Handles permissions, exact alarms, rich
 * reminder scheduling, photo preview caching, auto-cleanup of finished tasks, and draining
 * background shade actions.
 */
@CapacitorPlugin(
    name = "Reminders",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = RemindersPlugin.DISPLAY) }
)
public class RemindersPlugin extends Plugin {

    static final String DISPLAY = "display";
    private static volatile WeakReference<RemindersPlugin> active = new WeakReference<>(null);

    @Override
    public void load() {
        super.load();
        active = new WeakReference<>(this);
    }

    @Override
    protected void handleOnDestroy() {
        RemindersPlugin current = active.get();
        if (current == this) active = new WeakReference<>(null);
        super.handleOnDestroy();
    }

    /** Wakes the running WebView immediately after Done, Snooze or Undo in the shade. */
    static void notifyPendingAction() {
        RemindersPlugin plugin = active.get();
        if (plugin != null) plugin.notifyListeners("action", new JSObject(), true);
    }

    @PluginMethod
    @Override
    public void checkPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            resolveDisplay(call);
            return;
        }
        // If Android settings revoked notifications even after granting, report denied cleanly.
        if (getPermissionState(DISPLAY) == PermissionState.GRANTED && !ReminderNotification.notificationsEnabled(getContext())) {
            JSObject res = new JSObject();
            res.put(DISPLAY, "denied");
            call.resolve(res);
            return;
        }
        super.checkPermissions(call);
    }

    @PluginMethod
    @Override
    public void requestPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState(DISPLAY) == PermissionState.GRANTED) {
            resolveDisplay(call);
            return;
        }
        requestPermissionForAlias(DISPLAY, call, "permissionsCallback");
    }

    @PermissionCallback
    private void permissionsCallback(PluginCall call) {
        resolveDisplay(call);
    }

    private void resolveDisplay(PluginCall call) {
        JSObject res = new JSObject();
        res.put(DISPLAY, ReminderNotification.notificationsEnabled(getContext()) ? "granted" : "denied");
        call.resolve(res);
    }

    @PluginMethod
    public void checkExact(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", ReminderNotification.canScheduleExact(getContext()));
        call.resolve(res);
    }

    @PluginMethod
    public void requestExact(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !ReminderNotification.canScheduleExact(getContext())) {
            Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + getActivity().getPackageName()));
            startActivityForResult(call, intent, "exactCallback");
            return;
        }
        checkExact(call);
    }

    @ActivityCallback
    private void exactCallback(PluginCall call, ActivityResult result) {
        ReminderNotification.armAll(getContext());
        checkExact(call);
    }

    /**
     * Replaces scheduled rich reminders, saves theme colors, arms alarms, and auto-cleans
     * delivered notifications for tasks that were completed or moved.
     */
    @PluginMethod
    public void sync(PluginCall call) {
        Context context = getContext();
        JSObject colors = call.getObject("colors");
        if (colors != null) ReminderNotification.saveColors(context, colors);
        JSArray reminders = call.getArray("reminders");
        JSObject open = call.getObject("open");
        ReminderNotification.syncScheduled(context, reminders, open);
        call.resolve();
    }

    /** Shows one rich notification right away (a reminder due now, or the interactive sample). */
    @PluginMethod
    public void show(PluginCall call) {
        Context context = getContext();
        JSObject colors = call.getObject("colors");
        if (colors != null) ReminderNotification.saveColors(context, colors);
        JSObject reminder = call.getObject("reminder");
        // The sample can be shown any number of times; a reminder once for its time.
        boolean ok = reminder != null && (reminder.optBoolean("isTest", false) ? ReminderNotification.show(context, reminder, false) : ReminderAlarm.showOnce(context, reminder));
        JSObject res = new JSObject();
        res.put("ok", ok);
        call.resolve(res);
    }

    /** Stops all scheduled alarms and clears delivered Amble notifications. */
    @PluginMethod
    public void cancelAll(PluginCall call) {
        ReminderNotification.cancelAll(getContext());
        call.resolve();
    }

    /** Stores a small photo preview on disk so expanded BigPictureStyle works offline. */
    @PluginMethod
    public void cachePhoto(PluginCall call) {
        String fileId = call.getString("fileId");
        String data = call.getString("data");
        if (fileId == null || fileId.isEmpty() || data == null || data.isEmpty()) {
            call.resolve();
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            File target = ReminderNotification.photoFile(getContext(), fileId);
            try (FileOutputStream out = new FileOutputStream(target)) {
                out.write(bytes);
            }
        } catch (IOException | IllegalArgumentException ignored) {}
        call.resolve();
    }

    /** Removes cached notification thumbnails no longer referenced by any coming reminder. */
    @PluginMethod
    public void prunePhotos(PluginCall call) {
        Set<String> keep = new HashSet<>();
        JSArray ids = call.getArray("keep");
        if (ids != null) {
            for (int i = 0; i < ids.length(); i++) {
                String id = ids.optString(i, "");
                if (!id.isEmpty()) keep.add(ReminderNotification.photoFile(getContext(), id).getName());
            }
        }
        File[] files = ReminderNotification.photoDir(getContext()).listFiles();
        if (files != null) {
            for (File f : files) if (!keep.contains(f.getName())) f.delete();
        }
        call.resolve();
    }

    /** Returns and clears all background Done / Reopen / Snooze actions made from the shade. */
    @PluginMethod
    public void drainActions(PluginCall call) {
        JSONArray queued = ReminderNotification.drainPendingActions(getContext());
        JSArray out = new JSArray();
        for (int i = 0; i < queued.length(); i++) {
            JSONObject item = queued.optJSONObject(i);
            if (item != null) out.put(item);
        }
        JSObject res = new JSObject();
        res.put("actions", out);
        call.resolve(res);
    }
}
