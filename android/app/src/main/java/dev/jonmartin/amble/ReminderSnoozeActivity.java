package dev.jonmartin.amble;

import android.app.DatePickerDialog;
import android.app.TimePickerDialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.TextUtils;
import android.text.format.DateFormat;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

/**
 * Lightweight translucent Material 3 bottom sheet launched from a notification's "Later…" button.
 * Lets the person pick 15 min, 1 hour, this evening, tomorrow morning, or any custom time (or mark
 * Done / open the task) right over whatever app they're in, without bringing Amble's WebView up.
 */
public class ReminderSnoozeActivity extends AppCompatActivity {

    private static final String SCHEME = "dev.jonmartin.amble";

    private String reminderId;
    private JSONObject reminder;
    private JSONObject palette;
    private View sheet;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                closeSheet();
            }
        });
        renderFromIntent(getIntent(), true);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        renderFromIntent(intent, false);
    }

    private void renderFromIntent(Intent intent, boolean animate) {
        reminderId = intent != null ? intent.getStringExtra("reminderId") : null;
        reminder = reminderId != null ? ReminderNotification.lookup(this, reminderId) : null;
        if (reminder == null) {
            finish();
            return;
        }
        palette = ReminderNotification.activePalette(this);

        int surface = ReminderNotification.parseColor(palette, "surface", 0xFFF4FBF7);
        int rowBg = ReminderNotification.parseColor(palette, "row", 0xFFE3EAE6);
        int onSurface = ReminderNotification.parseColor(palette, "onSurface", 0xFF171D1A);
        int onVariant = ReminderNotification.parseColor(palette, "onSurfaceVariant", 0xFF3F4945);
        int primary = ReminderNotification.parseColor(palette, "primary", 0xFF2E6A57);
        int secondaryContainer = ReminderNotification.parseColor(palette, "secondaryContainer", 0xFFCDE9DD);
        int onSecondaryContainer = ReminderNotification.parseColor(palette, "onSecondaryContainer", 0xFF082019);
        int outline = ReminderNotification.parseColor(palette, "outline", 0xFF6F7975);

        // Full-screen tap-to-dismiss scrim holding the rounded sheet at the bottom.
        FrameLayout root = new FrameLayout(this);
        root.setOnClickListener(v -> closeSheet());

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setClickable(true);
        card.setBackground(roundedTop(surface, dp(28)));
        int hPad = dp(20);
        int baseBottom = dp(20);
        card.setPadding(hPad, dp(12), hPad, baseBottom);
        sheet = card;

        ViewCompat.setOnApplyWindowInsetsListener(card, (v, insets) -> {
            Insets nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars());
            v.setPadding(hPad, dp(12), hPad, baseBottom + nav.bottom);
            return insets;
        });

        // Handle pill.
        View handle = new View(this);
        GradientDrawable handleBg = new GradientDrawable();
        handleBg.setColor((outline & 0x00FFFFFF) | 0x66000000);
        handleBg.setCornerRadius(dp(3));
        handle.setBackground(handleBg);
        LinearLayout.LayoutParams handleLp = new LinearLayout.LayoutParams(dp(36), dp(4));
        handleLp.gravity = Gravity.CENTER_HORIZONTAL;
        handleLp.bottomMargin = dp(16);
        card.addView(handle, handleLp);

        // Its group, then its title. The task's size stays out of this line: "Snooze · 1 h 30 min"
        // reads as how long the snooze is.
        String group = ReminderNotification.text(reminder, "groupName");
        TextView eyebrow = label(group != null ? "Snooze · " + group : "Snooze reminder", 13, onVariant, false);
        card.addView(eyebrow);

        TextView titleView = label(reminder.optString("title", ""), 22, onSurface, true);
        titleView.setMaxLines(2);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        titleLp.topMargin = dp(2);
        titleLp.bottomMargin = dp(16);
        card.addView(titleView, titleLp);

        // Quick snooze options, shaped like Amble's M3 Expressive grouped rows.
        List<Choice> choices = buildChoices();
        int totalRows = choices.size() + 1; // + "Pick a time…"
        for (int i = 0; i < choices.size(); i++) {
            Choice c = choices.get(i);
            card.addView(choiceRow(c.label, c.hint, i, totalRows, rowBg, onSurface, onVariant, primary, () -> pickSnooze(c.atMs)));
        }
        card.addView(choiceRow("Pick a time…", "Choose day and time", choices.size(), totalRows, rowBg, onSurface, onVariant, primary, this::pickCustomTime));

        // Calm footer: Mark done (silent) and Open task/list.
        LinearLayout footer = new LinearLayout(this);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams footerLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        footerLp.topMargin = dp(16);

        boolean isTest = reminder.optBoolean("isTest", false) || ReminderNotification.TEST_ID.equals(reminderId);
        String listName = ReminderNotification.text(reminder, "listName");
        String openLabel = isTest ? "Open settings" : (listName != null ? "Open " + listName : "Open task");

        TextView doneBtn = pillButton("Mark done", secondaryContainer, onSecondaryContainer, primary);
        doneBtn.setOnClickListener(v -> {
            ReminderActionReceiver.applyDone(this, reminderId);
            Toast.makeText(this, isTest ? "Done (sample)" : "Done: " + reminder.optString("title", ""), Toast.LENGTH_SHORT).show();
            closeSheet();
        });
        LinearLayout.LayoutParams doneLp = new LinearLayout.LayoutParams(0, dp(46), 1f);
        doneLp.rightMargin = dp(8);
        footer.addView(doneBtn, doneLp);

        TextView openBtn = pillButton(openLabel, rowBg, primary, primary);
        openBtn.setOnClickListener(v -> openInAmble());
        LinearLayout.LayoutParams openLp = new LinearLayout.LayoutParams(0, dp(46), 1f);
        footer.addView(openBtn, openLp);

        card.addView(footer, footerLp);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        // On foldables / tablets, keep the sheet a comfortable column width.
        int maxWidth = dp(520);
        int screenWidth = getResources().getDisplayMetrics().widthPixels;
        if (screenWidth > maxWidth) {
            cardLp.width = maxWidth;
            cardLp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        }
        root.addView(card, cardLp);
        setContentView(root);

        // Gentle Material rise-in animation on first open.
        if (animate) {
            card.setTranslationY(dp(120));
            card.setAlpha(0f);
            card.animate().translationY(0f).alpha(1f).setDuration(220).setInterpolator(new DecelerateInterpolator(2f)).start();
        }
    }

    private List<Choice> buildChoices() {
        List<Choice> out = new ArrayList<>();
        Calendar now = Calendar.getInstance();
        long nowMs = now.getTimeInMillis();

        // In 15 minutes (exact).
        long in15 = nowMs + 15L * 60_000;
        out.add(new Choice("In 15 minutes", clockFor(in15), in15));

        // In an hour, rounded up to 5 minutes, as in ReminderSheet.tsx.
        long in60 = ((nowMs + 60L * 60_000 + 5L * 60_000 - 1) / (5L * 60_000)) * (5L * 60_000);
        out.add(new Choice("In an hour", clockFor(in60), in60));

        // This evening (6 PM) when before 5 PM.
        if (now.get(Calendar.HOUR_OF_DAY) < 17) {
            Calendar evening = (Calendar) now.clone();
            evening.set(Calendar.HOUR_OF_DAY, 18);
            evening.set(Calendar.MINUTE, 0);
            evening.set(Calendar.SECOND, 0);
            evening.set(Calendar.MILLISECOND, 0);
            out.add(new Choice("This evening", clockFor(evening.getTimeInMillis()), evening.getTimeInMillis()));
        }

        // Tomorrow morning (9 AM).
        Calendar tomorrow = (Calendar) now.clone();
        tomorrow.add(Calendar.DAY_OF_YEAR, 1);
        tomorrow.set(Calendar.HOUR_OF_DAY, 9);
        tomorrow.set(Calendar.MINUTE, 0);
        tomorrow.set(Calendar.SECOND, 0);
        tomorrow.set(Calendar.MILLISECOND, 0);
        String tmrwDay = new SimpleDateFormat("EEE", Locale.getDefault()).format(tomorrow.getTime());
        out.add(new Choice("Tomorrow morning", tmrwDay + " " + clockFor(tomorrow.getTimeInMillis()), tomorrow.getTimeInMillis()));

        return out;
    }

    private void pickSnooze(long targetMs) {
        String phrase = ReminderActionReceiver.applySnooze(this, reminderId, targetMs);
        if (phrase != null) Toast.makeText(this, "Snoozed " + phrase, Toast.LENGTH_SHORT).show();
        closeSheet();
    }

    private void pickCustomTime() {
        Calendar init = Calendar.getInstance();
        init.add(Calendar.HOUR_OF_DAY, 2);
        init.set(Calendar.MINUTE, 0);
        init.set(Calendar.SECOND, 0);
        init.set(Calendar.MILLISECOND, 0);

        DatePickerDialog datePicker = new DatePickerDialog(
            this,
            (view, year, month, dayOfMonth) -> {
                TimePickerDialog timePicker = new TimePickerDialog(
                    this,
                    (tp, hourOfDay, minute) -> {
                        Calendar chosen = Calendar.getInstance();
                        chosen.set(year, month, dayOfMonth, hourOfDay, minute, 0);
                        chosen.set(Calendar.MILLISECOND, 0);
                        if (chosen.getTimeInMillis() <= System.currentTimeMillis() + 30_000) {
                            Toast.makeText(this, "Pick a time in the future.", Toast.LENGTH_SHORT).show();
                            return;
                        }
                        pickSnooze(chosen.getTimeInMillis());
                    },
                    init.get(Calendar.HOUR_OF_DAY),
                    init.get(Calendar.MINUTE),
                    DateFormat.is24HourFormat(this)
                );
                timePicker.show();
            },
            init.get(Calendar.YEAR),
            init.get(Calendar.MONTH),
            init.get(Calendar.DAY_OF_MONTH)
        );
        datePicker.getDatePicker().setMinDate(System.currentTimeMillis() - 60_000);
        datePicker.show();
    }

    private void openInAmble() {
        NotificationManagerCompat.from(this).cancel(ReminderNotification.notificationId(reminderId));
        ReminderNotification.updateSummary(this);
        boolean isTest = reminder.optBoolean("isTest", false) || ReminderNotification.TEST_ID.equals(reminderId);
        String taskId = reminder.optString("taskId", "");
        String listId = ReminderNotification.text(reminder, "listId");
        String uri;
        if (isTest) {
            uri = SCHEME + "://settings/notifications";
        } else if (listId != null) {
            uri = SCHEME + "://list/" + Uri.encode(listId) + "?task=" + Uri.encode(taskId) + "&reminder=" + Uri.encode(reminderId) + "&from=reminder";
        } else {
            uri = SCHEME + "://task/" + Uri.encode(taskId) + "?reminder=" + Uri.encode(reminderId) + "&from=reminder";
        }
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(uri), this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        startActivity(open);
        finish();
    }

    private void closeSheet() {
        if (sheet == null) {
            finish();
            return;
        }
        sheet.animate().translationY(dp(80)).alpha(0f).setDuration(140).withEndAction(() -> {
            finish();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0);
            } else {
                suppressCloseTransition();
            }
        }).start();
    }

    @SuppressWarnings("deprecation")
    private void suppressCloseTransition() {
        overridePendingTransition(0, 0);
    }

    private View choiceRow(String title, String hint, int index, int count, int bg, int fg, int subFg, int rippleColor, Runnable onClick) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(18), dp(14), dp(18), dp(14));
        row.setMinimumHeight(dp(52));
        float outer = dp(20);
        float inner = dp(4);
        float top = index == 0 ? outer : inner;
        float bottom = index == count - 1 ? outer : inner;
        row.setBackground(ripple(roundedBox(bg, top, bottom), rippleColor));
        row.setOnClickListener(v -> onClick.run());

        TextView left = label(title, 16, fg, false);
        LinearLayout.LayoutParams leftLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        row.addView(left, leftLp);

        TextView right = label(hint, 14, subFg, false);
        row.addView(right);

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        if (index > 0) lp.topMargin = dp(2);
        row.setLayoutParams(lp);
        return row;
    }

    private TextView pillButton(String text, int bg, int fg, int rippleColor) {
        TextView btn = label(text, 14, fg, true);
        btn.setGravity(Gravity.CENTER);
        btn.setSingleLine(true);
        btn.setEllipsize(TextUtils.TruncateAt.END);
        btn.setPadding(dp(14), 0, dp(14), 0);
        btn.setBackground(ripple(roundedBox(bg, dp(23), dp(23)), rippleColor));
        return btn;
    }

    private TextView label(String text, float sp, int color, boolean medium) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        tv.setTextColor(color);
        if (medium) tv.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return tv;
    }

    private String clockFor(long ms) {
        return DateFormat.getTimeFormat(this).format(ms);
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private static GradientDrawable roundedTop(int color, float r) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadii(new float[] { r, r, r, r, 0, 0, 0, 0 });
        return d;
    }

    private static GradientDrawable roundedBox(int color, float top, float bottom) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadii(new float[] { top, top, top, top, bottom, bottom, bottom, bottom });
        return d;
    }

    private static RippleDrawable ripple(GradientDrawable content, int accent) {
        int pressed = (accent & 0x00FFFFFF) | 0x22000000;
        return new RippleDrawable(ColorStateList.valueOf(pressed), content, content);
    }

    private static final class Choice {
        final String label;
        final String hint;
        final long atMs;

        Choice(String label, String hint, long atMs) {
            this.label = label;
            this.hint = hint;
            this.atMs = atMs;
        }
    }
}
