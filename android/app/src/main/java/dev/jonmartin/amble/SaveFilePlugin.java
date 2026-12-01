package dev.jonmartin.amble;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.UUID;
import org.json.JSONObject;

/**
 * Saves a file where the person picks on Android's own save screen (Downloads, Google Drive, etc.)
 * or opens a task attachment with Android's viewer via FileProvider. Supports chunked writes so
 * large backups and attachments don't spike WebView/JVM memory.
 */
@CapacitorPlugin(name = "SaveFile")
public class SaveFilePlugin extends Plugin {

    /** { name, mime } to { uri } of the file the person made, or uri: null when they back out. */
    @PluginMethod
    public void pick(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(call.getString("mime", "application/octet-stream"));
        intent.putExtra(Intent.EXTRA_TITLE, call.getString("name", "amble.amble"));
        startActivityForResult(call, intent, "picked");
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getData() != null ? result.getData().getData() : null;
        JSObject answer = new JSObject();
        answer.put("uri", result.getResultCode() == Activity.RESULT_OK && uri != null ? uri.toString() : JSONObject.NULL);
        call.resolve(answer);
    }

    /** { uri from pick, data: base64 chunk, append?: boolean }. Truncates on first chunk, appends after. */
    @PluginMethod
    public void write(PluginCall call) {
        String where = call.getString("uri");
        String data = call.getString("data");
        boolean append = Boolean.TRUE.equals(call.getBoolean("append", false));
        if (where == null || data == null) {
            call.reject("Nothing to save.");
            return;
        }
        Uri uri = Uri.parse(where);
        try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, append ? "wa" : "wt")) {
            if (out == null) throw new IOException("No stream");
            byte[] decoded = Base64.decode(data, Base64.DEFAULT);
            if (decoded.length > 0) out.write(decoded);
            call.resolve();
        } catch (Exception e) {
            try {
                DocumentsContract.deleteDocument(getContext().getContentResolver(), uri);
            } catch (Exception ignored) {
                // Left as it is; the person can delete it.
            }
            call.reject("Couldn't save the file there. Try somewhere else.");
        }
    }

    /** Starts a temporary file in cacheDir/shared for viewing an attachment natively. Returns { id }. */
    @PluginMethod
    public void beginOpen(PluginCall call) {
        String rawName = call.getString("name", "file");
        String safeName = rawName.replaceAll("[^a-zA-Z0-9._ -]", "_").trim();
        if (safeName.isEmpty() || safeName.equals(".") || safeName.equals("..")) safeName = "file";
        File dir = new File(getContext().getCacheDir(), "shared");
        if (!dir.exists()) dir.mkdirs();
        // Clean up older shared preview files (> 1 hour old) so cache stays small.
        File[] existing = dir.listFiles();
        long cutoff = System.currentTimeMillis() - 60L * 60 * 1000;
        if (existing != null) {
            for (File f : existing) if (f.isFile() && f.lastModified() < cutoff) f.delete();
        }
        String id = UUID.randomUUID().toString().replace("-", "").substring(0, 12) + "_" + safeName;
        File target = new File(dir, id);
        try (FileOutputStream out = new FileOutputStream(target, false)) {
            out.flush();
        } catch (IOException e) {
            call.reject("Couldn't prepare the file to open.");
            return;
        }
        JSObject res = new JSObject();
        res.put("id", id);
        call.resolve(res);
    }

    /** Appends a base64 chunk to a temporary file created by beginOpen. */
    @PluginMethod
    public void writeOpen(PluginCall call) {
        String id = call.getString("id");
        String data = call.getString("data");
        if (id == null || data == null || id.contains("/") || id.contains("\\") || id.contains("..")) {
            call.reject("Nothing to open.");
            return;
        }
        File target = new File(new File(getContext().getCacheDir(), "shared"), id);
        try (FileOutputStream out = new FileOutputStream(target, true)) {
            byte[] decoded = Base64.decode(data, Base64.DEFAULT);
            if (decoded.length > 0) out.write(decoded);
            call.resolve();
        } catch (Exception e) {
            target.delete();
            call.reject("Couldn't prepare the file to open.");
        }
    }

    /** Launches Android's viewer for a temporary file created by beginOpen / writeOpen. */
    @PluginMethod
    public void finishOpen(PluginCall call) {
        String id = call.getString("id");
        String mime = call.getString("mime", "application/octet-stream");
        if (id == null || id.contains("/") || id.contains("\\") || id.contains("..")) {
            call.reject("Nothing to open.");
            return;
        }
        File target = new File(new File(getContext().getCacheDir(), "shared"), id);
        if (!target.isFile()) {
            call.reject("That file is missing.");
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", target);
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, mime);
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.resolve();
        } catch (Exception e) {
            call.reject("No app on this phone can open that file.");
        }
    }
}
