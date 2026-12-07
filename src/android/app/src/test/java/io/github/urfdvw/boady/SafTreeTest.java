package io.github.urfdvw.boady;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Before;
import org.junit.Test;

public class SafTreeTest {
    /** An in-memory provider that behaves like Android's FileSystemProvider: deleting a folder deletes everything in it. */
    static class MemDocs implements SafTree.Docs {
        final Map<String, String> parent = new HashMap<>();
        final Map<String, String> name = new HashMap<>();
        final Map<String, byte[]> data = new HashMap<>(); // files only
        final List<String> dirs = new ArrayList<>();
        String renameTo; // makes the next createFile come back under another name
        String renameDirTo; // ... and the next createDir
        int next = 1;

        MemDocs() {
            dirs.add("root");
        }

        String add(String parentId, String n, boolean dir) {
            String id = "d" + next++;
            parent.put(id, parentId);
            name.put(id, n);
            if (dir) dirs.add(id);
            else data.put(id, new byte[0]);
            return id;
        }

        @Override
        public List<SafTree.Doc> children(String dirId) throws IOException {
            List<SafTree.Doc> out = new ArrayList<>();
            for (Map.Entry<String, String> e : parent.entrySet()) {
                if (e.getValue().equals(dirId)) out.add(new SafTree.Doc(e.getKey(), name.get(e.getKey()), dirs.contains(e.getKey())));
            }
            return out;
        }

        @Override
        public SafTree.Doc createDir(String parentId, String n) {
            String given = renameDirTo != null ? renameDirTo : n;
            renameDirTo = null;
            return new SafTree.Doc(add(parentId, given, true), given, true);
        }

        @Override
        public SafTree.Doc createFile(String parentId, String n) {
            String given = renameTo != null ? renameTo : n;
            renameTo = null;
            return new SafTree.Doc(add(parentId, given, false), given, false);
        }

        @Override
        public void delete(String id) throws IOException {
            for (SafTree.Doc c : children(id)) delete(c.id); // recursive, like the real provider
            parent.remove(id);
            name.remove(id);
            data.remove(id);
            dirs.remove(id);
        }

        @Override
        public byte[] read(String id) {
            return data.get(id);
        }

        @Override
        public void write(String id, byte[] d) {
            data.put(id, d);
        }
    }

    private MemDocs docs;
    private SafTree tree;

    private static byte[] b(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    @Before
    public void setUp() {
        docs = new MemDocs();
        tree = new SafTree(docs, "root");
    }

    @Test
    public void writesCreatingFoldersAndReadsBack() throws IOException {
        tree.write("lib/sub/a.py", b("A"));
        assertEquals("directory", tree.kind("lib/sub"));
        assertEquals("file", tree.kind("lib/sub/a.py"));
        assertArrayEquals(b("A"), tree.read("lib/sub/a.py"));
        tree.write("lib/sub/a.py", b("B")); // overwrite, no second file
        assertEquals(1, tree.list("lib/sub").size());
        assertArrayEquals(b("B"), tree.read("lib/sub/a.py"));
        assertNull(tree.kind("nope"));
    }

    @Test
    public void refusesAFileTheProviderRenamed() throws IOException {
        docs.renameTo = "a (1).py";
        IOException e = assertThrows(IOException.class, () -> tree.write("a.py", b("A")));
        assertTrue(e.getMessage(), e.getMessage().contains("a (1).py"));
        assertTrue(tree.list("").isEmpty()); // the renamed file is removed again
    }

    /** Review 2026-12-07 #4: a renamed folder took the file, and the write reported success. */
    @Test
    public void refusesAFolderTheProviderRenamed() throws IOException {
        tree.write("keep.txt", b("k"));
        docs.renameDirTo = "lib (1)";
        IOException e = assertThrows(IOException.class, () -> tree.write("lib/driver.py", b("A")));
        assertTrue(e.getMessage(), e.getMessage().contains("lib (1)"));
        assertEquals(1, tree.list("").size()); // the renamed folder is removed again, nothing in it
        assertNull(tree.kind("lib (1)"));
        // a folder made on its own, and one deeper down
        docs.renameDirTo = "empty (1)";
        e = assertThrows(IOException.class, () -> tree.mkdir("empty"));
        assertTrue(e.getMessage(), e.getMessage().contains("empty (1)"));
        tree.mkdir("a");
        docs.renameDirTo = "b (1)";
        e = assertThrows(IOException.class, () -> tree.mkdir("a/b"));
        assertTrue(e.getMessage(), e.getMessage().contains("a/b"));
        assertEquals(2, tree.list("").size());
        assertTrue(tree.list("a").isEmpty());
    }

    @Test
    public void removesAFileAndAnEmptyFolder() throws IOException {
        tree.write("data.txt", b("x"));
        tree.mkdir("empty");
        tree.remove("data.txt");
        tree.remove("empty");
        assertTrue(tree.list("").isEmpty());
    }

    /** Review P2: the mirror knew "data" as a file; on the drive it is now a folder with a new file. */
    @Test
    public void neverDeletesAFolderWithFilesInIt() throws IOException {
        tree.write("data/new.txt", b("keep me"));
        IOException e = assertThrows(IOException.class, () -> tree.remove("data"));
        assertTrue(e.getMessage(), e.getMessage().startsWith("InvalidModificationError"));
        assertArrayEquals(b("keep me"), tree.read("data/new.txt"));
    }

    @Test
    public void removingSomethingMissingOrTheRootFails() {
        IOException missing = assertThrows(IOException.class, () -> tree.remove("ghost.py"));
        assertTrue(missing.getMessage().startsWith("NotFoundError"));
        assertThrows(IOException.class, () -> tree.remove(""));
    }

    @Test
    public void aFileInTheWayOfAFolderIsATypeMismatch() throws IOException {
        tree.write("lib", b("not a folder"));
        IOException e = assertThrows(IOException.class, () -> tree.write("lib/a.py", b("A")));
        assertTrue(e.getMessage().startsWith("TypeMismatchError"));
    }
}
