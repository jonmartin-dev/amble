package dev.jonmartin.amble;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/**
 * Re-arms scheduled reminders after the phone restarts, the app updates, the clock or timezone
 * changes, or the person grants "Alarms and reminders".
 */
public class ReminderBootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        ReminderNotification.armAll(context);
        SharedPreferences prefs = ReminderCheck.prefs(context);
        if (prefs.getBoolean(ReminderCheck.ON, false)) {
            ReminderCheck.arm(context, prefs, ReminderCheck.read(prefs, ReminderCheck.FOUND));
        }
    }
}
