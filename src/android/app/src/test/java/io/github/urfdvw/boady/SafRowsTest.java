package io.github.urfdvw.boady;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.database.Cursor;
import java.io.IOException;
import java.lang.reflect.Proxy;
import java.util.List;
import org.junit.Test;

/** Review 2026-12-05 #4, P1: a provider that gives no cursor is not an empty folder. */
public class SafRowsTest {
    /** A cursor over rows of (document id, name, MIME type). */
    private static Cursor cursor(String[][] rows) {
        int[] at = {-1};
        return (Cursor) Proxy.newProxyInstance(Cursor.class.getClassLoader(), new Class<?>[] {Cursor.class}, (p, m, a) -> {
            switch (m.getName()) {
                case "moveToNext":
                    return ++at[0] < rows.length;
                case "getString":
                    return rows[at[0]][(Integer) a[0]];
                case "close":
                    return null;
                default:
                    throw new UnsupportedOperationException(m.getName());
            }
        });
    }

    @Test
    public void noCursorIsAnErrorNotAnEmptyFolder() {
        IOException e = assertThrows(IOException.class, () -> Saf.rows(null, "lib"));
        assertTrue(e.getMessage(), e.getMessage().startsWith("NotReadableError"));
    }

    @Test
    public void readsTheRows() throws IOException {
        List<SafTree.Doc> got = Saf.rows(cursor(new String[][] {{"1", "a.py", "text/x-python"}, {"2", "lib", "vnd.android.document/directory"}}), "root");
        assertEquals(2, got.size());
        assertEquals("a.py", got.get(0).name);
        assertTrue(!got.get(0).dir && got.get(1).dir);
    }

    @Test
    public void aFolderThatCannotBeListedIsNotRemoved() throws IOException {
        SafTreeTest.MemDocs docs = new SafTreeTest.MemDocs() {
            @Override
            public List<SafTree.Doc> children(String dirId) throws IOException {
                if (!dirId.equals("root")) return Saf.rows(null, dirId); // the provider gives no answer
                return super.children(dirId);
            }
        };
        String data = docs.add("root", "data", true);
        docs.add(data, "new.txt", false);
        SafTree tree = new SafTree(docs, "root");
        assertThrows(IOException.class, () -> tree.remove("data"));
        assertEquals(1, docs.children("root").size());
    }
}
