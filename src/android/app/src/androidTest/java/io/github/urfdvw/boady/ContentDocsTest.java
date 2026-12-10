package io.github.urfdvw.boady;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.database.MatrixCursor;
import android.net.Uri;
import android.provider.DocumentsContract.Document;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.IOException;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The drive's documents with the real Android classes (DocumentsContract URIs, cursors):
 * a provider that gives no answer is an error, never an empty folder (review 2026-12-05 #4, P1).
 */
@RunWith(AndroidJUnit4.class)
public class ContentDocsTest {
    private static final Uri TREE = Uri.parse("content://com.android.externalstorage.documents/tree/1234-5678%3A");

    private static Saf.ContentDocs docs(Saf.Query q) {
        return new Saf.ContentDocs(InstrumentationRegistry.getInstrumentation().getTargetContext().getContentResolver(), TREE, q);
    }

    @Test
    public void listsWhatTheProviderAnswers() throws IOException {
        String[] asked = new String[1];
        List<SafTree.Doc> got = docs((uri, cols) -> {
            asked[0] = uri.toString();
            MatrixCursor c = new MatrixCursor(cols);
            c.addRow(new Object[] {"1234-5678:code.py", "code.py", "text/x-python"});
            c.addRow(new Object[] {"1234-5678:lib", "lib", Document.MIME_TYPE_DIR});
            return c;
        }).children("1234-5678:");
        assertTrue(asked[0], asked[0].endsWith("/children"));
        assertEquals(2, got.size());
        assertEquals("code.py", got.get(0).name);
        assertTrue(!got.get(0).dir && got.get(1).dir);
    }

    @Test
    public void noAnswerFailsListingRemovingAndReading() {
        SafTree tree = new SafTree(docs((uri, cols) -> null), "1234-5678:");
        IOException list = assertThrows(IOException.class, () -> tree.list(""));
        assertTrue(list.getMessage(), list.getMessage().startsWith("NotReadableError"));
        assertThrows(IOException.class, () -> tree.remove("data")); // never taken for an empty folder
        assertThrows(IOException.class, () -> tree.kind("code.py"));
    }
}
