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
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The CIRCUITPY drive through the Storage Access Framework (spec「设备连接 / MSC」: APK uses
 * SAF, only a drive the system has mounted). The page's File System Access shim calls these
 * ops with the tree URI the user picked and a path below it; the path logic is
 * {@link SafTree}, this class supplies the documents.
 */
final class Saf {
    static final int REQUEST_PICK = 4711;
    private static final String FILE_MIME = "application/octet-stream"; // keeps the name as given

    private final ContentResolver cr;
    private final Activity activity;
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
            String k = tree(a).kind(a.optString("path", ""));
            return k == null ? JSONObject.NULL : k;
        });
        bridge.op("saf.list", a -> {
            JSONArray out = new JSONArray();
            for (SafTree.Doc d : tree(a).list(a.optString("path", ""))) {
                out.put(new JSONObject().put("name", d.name).put("kind", d.dir ? "directory" : "file"));
            }
            return out;
        });
        bridge.op("saf.read", a -> Base64.encodeToString(tree(a).read(a.getString("path")), Base64.NO_WRAP));
        bridge.op("saf.write", a -> {
            tree(a).write(a.getString("path"), Base64.decode(a.getString("b64"), Base64.DEFAULT));
            return null;
        });
        bridge.op("saf.mkdir", a -> {
            tree(a).mkdir(a.getString("path"));
            return null;
        });
        bridge.op("saf.remove", a -> {
            tree(a).remove(a.getString("path"));
            return null;
        });
    }

    private SafTree tree(JSONObject args) throws org.json.JSONException {
        Uri tree = Uri.parse(args.getString("uri"));
        return new SafTree(new ContentDocs(cr, tree), DocumentsContract.getTreeDocumentId(tree));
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
            String root = DocumentsContract.getTreeDocumentId(tree);
            String name = "";
            try (Cursor c = cr.query(DocumentsContract.buildDocumentUriUsingTree(tree, root), new String[] {Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) name = c.getString(0);
            }
            r.ok(new JSONObject().put("uri", tree.toString()).put("name", name));
        } catch (Exception e) {
            r.fail(String.valueOf(e.getMessage()));
        }
    }

    private boolean has(Uri tree) {
        List<UriPermission> perms = cr.getPersistedUriPermissions();
        for (UriPermission p : perms) if (p.getUri().equals(tree) && p.isReadPermission() && p.isWritePermission()) return true;
        return false;
    }

    /**
     * The children in a query's answer (document id, name, MIME type). No cursor means the
     * provider did not answer (the drive went away, the grant was lost): that is an error, not
     * an empty folder, or a folder with files would pass as empty and be removed, and a read of
     * the board would miss files (review 2026-12-05 #4, P1).
     */
    static List<SafTree.Doc> rows(Cursor c, String dirId) throws IOException {
        if (c == null) throw new IOException("NotReadableError: could not list " + dirId + " on the drive");
        List<SafTree.Doc> out = new ArrayList<>();
        while (c.moveToNext()) out.add(new SafTree.Doc(c.getString(0), c.getString(1), Document.MIME_TYPE_DIR.equals(c.getString(2))));
        return out;
    }

    /** How children are asked for (the content resolver; a stand-in in tests). */
    interface Query {
        Cursor children(Uri uri, String[] cols);
    }

    /** The documents of one tree through DocumentsContract. */
    static final class ContentDocs implements SafTree.Docs {
        private final ContentResolver cr;
        private final Uri tree;
        private final Query query;

        ContentDocs(ContentResolver cr, Uri tree) {
            this(cr, tree, (uri, cols) -> cr.query(uri, cols, null, null, null));
        }

        ContentDocs(ContentResolver cr, Uri tree, Query query) {
            this.cr = cr;
            this.tree = tree;
            this.query = query;
        }

        private Uri uri(String id) {
            return DocumentsContract.buildDocumentUriUsingTree(tree, id);
        }

        @Override
        public List<SafTree.Doc> children(String dirId) throws IOException {
            String[] cols = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE};
            try (Cursor c = query.children(DocumentsContract.buildChildDocumentsUriUsingTree(tree, dirId), cols)) {
                return rows(c, dirId);
            }
        }

        @Override
        public SafTree.Doc createDir(String parentId, String name) throws IOException {
            Uri made = DocumentsContract.createDocument(cr, uri(parentId), Document.MIME_TYPE_DIR, name);
            if (made == null) throw new IOException("could not create the folder " + name);
            return made(made, name, true);
        }

        @Override
        public SafTree.Doc createFile(String parentId, String name) throws IOException {
            Uri made = DocumentsContract.createDocument(cr, uri(parentId), FILE_MIME, name);
            if (made == null) throw new IOException("could not create " + name);
            return made(made, name, false);
        }

        /** The document just made, under the name the provider gave it (it may rename it). */
        private SafTree.Doc made(Uri made, String name, boolean dir) {
            String id = DocumentsContract.getDocumentId(made);
            String got = name;
            try (Cursor c = cr.query(uri(id), new String[] {Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) got = c.getString(0);
            }
            return new SafTree.Doc(id, got, dir);
        }

        @Override
        public void delete(String id) throws IOException {
            if (!DocumentsContract.deleteDocument(cr, uri(id))) throw new IOException("could not delete " + id);
        }

        @Override
        public byte[] read(String id) throws IOException {
            try (InputStream in = cr.openInputStream(uri(id))) {
                if (in == null) throw new IOException("cannot read " + id);
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] b = new byte[64 * 1024];
                for (int n; (n = in.read(b)) > 0; ) buf.write(b, 0, n);
                return buf.toByteArray();
            }
        }

        @Override
        public void write(String id, byte[] data) throws IOException {
            try (OutputStream out = cr.openOutputStream(uri(id), "wt")) {
                if (out == null) throw new IOException("cannot write " + id);
                out.write(data);
            }
        }
    }
}
