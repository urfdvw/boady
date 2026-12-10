package io.github.urfdvw.boady;

import java.util.ArrayList;
import java.util.List;

/** Paths below a SAF tree, as the page sends them ("lib/x.py"). Pure; unit-tested. */
final class SafPaths {
    private SafPaths() {}

    /** The parts of a relative path; the empty path is the tree root. Refuses anything that
     *  could leave the tree or name nothing ("..", ".", empty parts, backslashes). */
    static List<String> split(String path) {
        List<String> out = new ArrayList<>();
        if (path == null || path.isEmpty()) return out;
        if (path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0) throw new IllegalArgumentException("bad path: " + path);
        for (String part : path.split("/", -1)) {
            if (part.isEmpty() || part.equals(".") || part.equals("..")) throw new IllegalArgumentException("bad path: " + path);
            out.add(part);
        }
        return out;
    }
}
