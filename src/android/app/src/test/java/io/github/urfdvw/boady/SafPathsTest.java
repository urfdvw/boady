package io.github.urfdvw.boady;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class SafPathsTest {
    @Test
    public void splitsRelativePaths() {
        assertEquals(Arrays.asList("lib", "x.py"), SafPaths.split("lib/x.py"));
        assertEquals(Collections.singletonList("code.py"), SafPaths.split("code.py"));
        assertEquals(Collections.emptyList(), SafPaths.split(""));
    }

    @Test
    public void refusesPathsThatLeaveOrNameNothing() {
        for (String bad : new String[] {"../x", "a/../b", "./a", "a//b", "/a", "a/", "a\\b"}) {
            assertThrows(bad, IllegalArgumentException.class, () -> SafPaths.split(bad));
        }
    }
}
