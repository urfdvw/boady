package io.github.urfdvw.boady;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.List;

/**
 * Paths below a SAF tree on top of document ids: what the page's drive handles need (resolve,
 * list, read, write, mkdir, remove). No Android types, so it is unit-tested with an in-memory
 * {@link Docs}; {@link Saf} supplies the real one (ContentResolver + DocumentsContract).
 */
final class SafTree {
    /** One document as the provider lists it. */
    static final class Doc {
        final String id;
        final String name;
        final boolean dir;

        Doc(String id, String name, boolean dir) {
            this.id = id;
            this.name = name;
            this.dir = dir;
        }
    }

    /** The document operations of one tree. */
    interface Docs {
        List<Doc> children(String dirId) throws IOException;

        /** Returns the new directory; its name is the one the provider actually gave it. */
        Doc createDir(String parentId, String name) throws IOException;

        /** Returns the new file; its name is the one the provider actually gave it. */
        Doc createFile(String parentId, String name) throws IOException;

        /** Deletes the document; a provider deletes a directory with everything in it. */
        void delete(String id) throws IOException;

        byte[] read(String id) throws IOException;

        void write(String id, byte[] data) throws IOException;
    }

    private final Docs docs;
    private final String rootId;

    SafTree(Docs docs, String rootId) {
        this.docs = docs;
        this.rootId = rootId;
    }

    private Doc child(String dirId, String name) throws IOException {
        for (Doc d : docs.children(dirId)) if (name.equals(d.name)) return d;
        return null;
    }

    /** The document at {@code path} ("" = the tree's root), or null. */
    Doc resolve(String path) throws IOException {
        Doc d = new Doc(rootId, "", true);
        for (String part : SafPaths.split(path)) {
            if (!d.dir) return null;
            d = child(d.id, part);
            if (d == null) return null;
        }
        return d;
    }

    /** "file", "directory" or null. */
    String kind(String path) throws IOException {
        Doc d = resolve(path);
        return d == null ? null : d.dir ? "directory" : "file";
    }

    List<Doc> list(String path) throws IOException {
        Doc d = resolve(path);
        if (d == null) throw new FileNotFoundException("NotFoundError: " + path);
        if (!d.dir) throw new IOException("TypeMismatchError: " + path + " is a file");
        return docs.children(d.id);
    }

    byte[] read(String path) throws IOException {
        Doc d = resolve(path);
        if (d == null || d.dir) throw new FileNotFoundException("NotFoundError: " + path);
        return docs.read(d.id);
    }

    /** The directory {@code path}, created (with its parents) when missing. */
    Doc mkdir(String path) throws IOException {
        return dir(SafPaths.split(path));
    }

    private Doc dir(List<String> parts) throws IOException {
        Doc d = new Doc(rootId, "", true);
        StringBuilder path = new StringBuilder();
        for (String part : parts) {
            path.append(path.length() == 0 ? "" : "/").append(part);
            Doc next = child(d.id, part);
            if (next == null) {
                next = docs.createDir(d.id, part);
                if (!part.equals(next.name)) { // renamed ("lib (1)"): what goes in it would land elsewhere (review 2026-12-07 #4)
                    docs.delete(next.id); // just made, so empty
                    throw new IOException("the drive would name " + path + " as " + next.name);
                }
            } else if (!next.dir) {
                throw new IOException("TypeMismatchError: " + part + " is a file");
            }
            d = next;
        }
        return d;
    }

    void write(String path, byte[] data) throws IOException {
        List<String> parts = SafPaths.split(path);
        if (parts.isEmpty()) throw new IOException("TypeMismatchError: the drive itself is not a file");
        String name = parts.remove(parts.size() - 1);
        Doc parent = dir(parts);
        Doc f = child(parent.id, name);
        if (f == null) {
            f = docs.createFile(parent.id, name);
            if (!name.equals(f.name)) { // the provider renamed it ("x (1).py"): not the file we meant
                docs.delete(f.id);
                throw new IOException("the drive would name " + path + " as " + f.name);
            }
        } else if (f.dir) {
            throw new IOException("TypeMismatchError: " + path + " is a folder");
        }
        docs.write(f.id, data);
    }

    /**
     * Deletes a file or an empty directory. A directory with anything in it is refused, as
     * File System Access's removeEntry() does without {recursive: true}: a provider would
     * delete everything in it, including files nobody chose to delete (review: P2).
     */
    void remove(String path) throws IOException {
        if (SafPaths.split(path).isEmpty()) throw new IOException("InvalidModificationError: the drive itself cannot be removed");
        Doc d = resolve(path);
        if (d == null) throw new FileNotFoundException("NotFoundError: " + path);
        if (d.dir && !docs.children(d.id).isEmpty()) throw new IOException("InvalidModificationError: " + path + " is a folder that is not empty");
        docs.delete(d.id);
    }
}
