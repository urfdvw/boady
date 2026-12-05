package io.github.urfdvw.boady;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The CIRCUITPY drive through the Storage Access Framework (spec「设备连接 / MSC」: APK uses
 * SAF, only a drive the system has mounted). The page's File System Access shim calls these
 * ops with the tree URI the user picked and a path below it.
 */
final class Saf {
    static final int REQUEST_PICK = 4711;
    private static final String FILE_MIME = "application/octet-stream"; // keeps the name as given

    private final Activity activity;
    private final ContentResolver cr;
    private Bridge.Reply pending;

    Saf(Activity activity, Bridge bridge) {
        this.activity = activity;
        this.cr = activity.getContentResolver();
        bridge.asyncOp("saf.pick", (a, reply) -> {
            if (pending != null) pending.fail("AbortError: replaced by a new request");
            pending = reply;
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            activity.startActivityForResult(i, REQUEST_PICK);
        });
        bridge.op("saf.has", a -> has(Uri.parse(a.getString("uri"))));
        bridge.op("saf.kind", a -> {
            Entry e = resolve(Uri.parse(a.getString("uri")), a.optString("path", ""));
            return e == null ? JSONObject.NULL : (e.dir ? "directory" : "file");
        });
        bridge.op("saf.list", a -> list(Uri.parse(a.getString("uri")), a.optString("path", "")));
        bridge.op("saf.read", a -> read(Uri.parse(a.getString("uri")), a.getString("path")));
        bridge.op("saf.write", a -> {
            write(Uri.parse(a.getString("uri")), a.getString("path"), Base64.decode(a.getString("b64"), Base64.DEFAULT));
            return null;
        });
        bridge.op("saf.mkdir", a -> {
            dir(Uri.parse(a.getString("uri")), SafPaths.split(a.getString("path")), true);
            return null;
        });
        bridge.op("saf.remove", a -> {
            Uri tree = Uri.parse(a.getString("uri"));
            Entry e = resolve(tree, a.getString("path"));
            if (e == null) throw new FileNotFoundException("NotFoundError: " + a.getString("path"));
            if (!DocumentsContract.deleteDocument(cr, DocumentsContract.buildDocumentUriUsingTree(tree, e.id)))
                throw new IOException("could not delete " + a.getString("path"));
            return null;
        });
    }

    /** From MainActivity.onActivityResult. */
    void onPicked(int resultCode, Intent data) {
        Bridge.Reply r = pending;
        pending = null;
        if (r == null) return;
        Uri tree = data != null ? data.getData() : null;
        if (resultCode != Activity.RESULT_OK || tree == null) {
            r.fail("AbortError: no folder chosen");
            return;
        }
        try {
            cr.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            JSONObject o = new JSONObject();
            o.put("uri", tree.toString());
            o.put("name", name(tree, DocumentsContract.getTreeDocumentId(tree)));
            r.ok(o);
        } catch (Exception e) {
            r.fail(String.valueOf(e.getMessage()));
        }
    }

    private boolean has(Uri tree) {
        List<UriPermission> perms = cr.getPersistedUriPermissions();
        for (UriPermission p : perms) if (p.getUri().equals(tree) && p.isReadPermission() && p.isWritePermission()) return true;
        return false;
    }

    private static final class Entry {
        final String id;
        final boolean dir;

        Entry(String id, boolean dir) {
            this.id = id;
            this.dir = dir;
        }
    }

    private String name(Uri tree, String docId) {
        try (Cursor c = cr.query(DocumentsContract.buildDocumentUriUsingTree(tree, docId), new String[] {Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            return c != null && c.moveToFirst() ? c.getString(0) : "";
        }
    }

    /** The child called {@code name} of the directory {@code parentId}, or null. */
    private Entry child(Uri tree, String parentId, String name) {
        Uri kids = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId);
        String[] cols = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE};
        try (Cursor c = cr.query(kids, cols, null, null, null)) {
            while (c != null && c.moveToNext()) {
                if (name.equals(c.getString(1))) return new Entry(c.getString(0), Document.MIME_TYPE_DIR.equals(c.getString(2)));
            }
        }
        return null;
    }

    private Entry resolve(Uri tree, String path) {
        Entry e = new Entry(DocumentsContract.getTreeDocumentId(tree), true);
        for (String part : SafPaths.split(path)) {
            if (!e.dir) return null;
            e = child(tree, e.id, part);
            if (e == null) return null;
        }
        return e;
    }

    /** The directory {@code parts}, created when {@code create}. */
    private Entry dir(Uri tree, List<String> parts, boolean create) throws IOException {
        Entry e = new Entry(DocumentsContract.getTreeDocumentId(tree), true);
        for (String part : parts) {
            Entry next = child(tree, e.id, part);
            if (next == null) {
                if (!create) throw new FileNotFoundException("NotFoundError: " + part);
                Uri made = DocumentsContract.createDocument(cr, DocumentsContract.buildDocumentUriUsingTree(tree, e.id), Document.MIME_TYPE_DIR, part);
                if (made == null) throw new IOException("could not create the folder " + part);
                next = new Entry(DocumentsContract.getDocumentId(made), true);
            } else if (!next.dir) {
                throw new IOException("TypeMismatchError: " + part + " is a file");
            }
            e = next;
        }
        return e;
    }

    private JSONArray list(Uri tree, String path) throws IOException {
        Entry d = resolve(tree, path);
        if (d == null) throw new FileNotFoundException("NotFoundError: " + path);
        if (!d.dir) throw new IOException("TypeMismatchError: " + path + " is a file");
        JSONArray out = new JSONArray();
        String[] cols = {Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE};
        try (Cursor c = cr.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, d.id), cols, null, null, null)) {
            while (c != null && c.moveToNext()) {
                JSONObject o = new JSONObject();
                o.put("name", c.getString(0));
                o.put("kind", Document.MIME_TYPE_DIR.equals(c.getString(1)) ? "directory" : "file");
                out.put(o);
            }
        } catch (org.json.JSONException e) {
            throw new IOException(e);
        }
        return out;
    }

    private String read(Uri tree, String path) throws IOException {
        Entry e = resolve(tree, path);
        if (e == null || e.dir) throw new FileNotFoundException("NotFoundError: " + path);
        try (InputStream in = cr.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, e.id))) {
            if (in == null) throw new IOException("cannot read " + path);
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] b = new byte[64 * 1024];
            for (int n; (n = in.read(b)) > 0; ) buf.write(b, 0, n);
            return Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP);
        }
    }

    private void write(Uri tree, String path, byte[] data) throws IOException {
        List<String> parts = SafPaths.split(path);
        if (parts.isEmpty()) throw new IOException("bad path");
        String name = parts.remove(parts.size() - 1);
        Entry parent = dir(tree, parts, true);
        Entry f = child(tree, parent.id, name);
        Uri doc;
        if (f == null) {
            doc = DocumentsContract.createDocument(cr, DocumentsContract.buildDocumentUriUsingTree(tree, parent.id), FILE_MIME, name);
            if (doc == null) throw new IOException("could not create " + path);
            String got = name(tree, DocumentsContract.getDocumentId(doc));
            if (!name.equals(got)) { // the provider renamed it ("x (1).py"): not the file we meant
                DocumentsContract.deleteDocument(cr, doc);
                throw new IOException("the drive would name " + path + " as " + got);
            }
        } else if (f.dir) {
            throw new IOException("TypeMismatchError: " + path + " is a folder");
        } else {
            doc = DocumentsContract.buildDocumentUriUsingTree(tree, f.id);
        }
        try (OutputStream out = cr.openOutputStream(doc, "wt")) {
            if (out == null) throw new IOException("cannot write " + path);
            out.write(data);
        }
    }
}
