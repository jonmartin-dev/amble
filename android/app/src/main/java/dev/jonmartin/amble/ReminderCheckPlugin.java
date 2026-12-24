package dev.jonmartin.amble;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Iterator;
import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

/** The app's side of the background check for reminders set elsewhere (ReminderCheck). */
@CapacitorPlugin(name = "ReminderCheck")
public class ReminderCheckPlugin extends Plugin {

    /**
     * Checks the household for this person's reminders: in Drive { fileId, email, memberId }, or on
     * the household's own server { server, token, memberId }.
     */
    @PluginMethod
    public void start(PluginCall call) {
        String fileId = call.getString("fileId");
        String server = call.getString("server");
        String memberId = call.getString("memberId");
        if ((fileId == null && server == null) || memberId == null) {
            call.reject("Which household?", "FAILED");
            return;
        }
        String email = call.getString("email");
        String token = call.getString("token");
        Context context = getContext();
        SharedPreferences prefs = ReminderCheck.prefs(context);
        // Just turned on, or another household or person: start over from the household.
        boolean fresh =
            !prefs.getBoolean(ReminderCheck.ON, false) ||
            !Objects.equals(fileId, prefs.getString(ReminderCheck.FILE_ID, null)) ||
            !Objects.equals(server, prefs.getString(ReminderCheck.SERVER, null)) ||
            !memberId.equals(prefs.getString(ReminderCheck.MEMBER_ID, null)) ||
            !Objects.equals(email, prefs.getString(ReminderCheck.EMAIL, null));
        if (fresh) {
            ReminderCheck.arm(context, prefs, new JSONObject());
            prefs.edit().remove(ReminderCheck.MD5).remove(ReminderCheck.REMINDERS_ETAG).remove(ReminderCheck.SEEN).apply();
        }
        long now = System.currentTimeMillis();
        prefs
            .edit()
            .putBoolean(ReminderCheck.ON, true)
            .putString(ReminderCheck.FILE_ID, fileId)
            .putString(ReminderCheck.SERVER, server)
            .putString(ReminderCheck.SERVER_TOKEN, token)
            .putString(ReminderCheck.MEMBER_ID, memberId)
            .putString(ReminderCheck.EMAIL, email)
            .putLong(ReminderCheck.SINCE, fresh ? now : prefs.getLong(ReminderCheck.SINCE, now))
            .apply();
        ReminderCheck.start(context);
        call.resolve();
    }

    /** Reminders are off here, or sync is: no more checking, and its alarms are taken back. */
    @PluginMethod
    public void stop(PluginCall call) {
        ReminderCheck.stop(getContext());
        call.resolve();
    }

    /**
     * The reminders the app scheduled, { reminders: { id: time } }: the check leaves those to it. One
     * the app had and has no more was finished, moved or cleared there, so the check, which may have
     * found it too, leaves that time alone until the household says otherwise.
     */
    @PluginMethod
    public void handOver(PluginCall call) {
        Context context = getContext();
        SharedPreferences prefs = ReminderCheck.prefs(context);
        JSONObject before = ReminderCheck.read(prefs, ReminderCheck.HANDED);
        JSONObject handed = call.getObject("reminders", new JSObject());
        JSONObject dropped = ReminderCheck.read(prefs, ReminderCheck.DROPPED);
        long now = System.currentTimeMillis();
        try {
            for (Iterator<String> ids = before.keys(); ids.hasNext(); ) {
                String id = ids.next();
                long at = before.optLong(id, -1);
                if (at > now && handed.optLong(id, -1) != at) dropped.put(id, at);
            }
        } catch (JSONException ignored) {}
        for (Iterator<String> ids = dropped.keys(); ids.hasNext(); ) {
            String id = ids.next();
            long at = dropped.optLong(id, -1);
            // Gone by, or back in the app for that time (finished, then undone).
            if (at < now - ReminderAlarm.LATE_MS || handed.optLong(id, -1) == at) ids.remove();
        }
        prefs.edit().putString(ReminderCheck.HANDED, handed.toString()).putString(ReminderCheck.DROPPED, dropped.toString()).apply();
        ReminderCheck.arm(context, prefs, ReminderCheck.read(prefs, ReminderCheck.FOUND));
        call.resolve();
    }
}
