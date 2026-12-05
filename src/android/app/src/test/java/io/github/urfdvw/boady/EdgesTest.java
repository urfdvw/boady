package io.github.urfdvw.boady;

import static org.junit.Assert.assertArrayEquals;

import org.junit.Test;

public class EdgesTest {
    @Test
    public void barsOnEverySideAndTheKeyboardWhenTaller() {
        // status bar 40, navigation bar 30, no keyboard
        assertArrayEquals(new int[] {0, 40, 0, 30}, Edges.padding(new int[] {0, 40, 0, 30}, new int[] {0, 0, 0, 0}));
        // keyboard up (its inset includes the navigation bar area)
        assertArrayEquals(new int[] {0, 40, 0, 900}, Edges.padding(new int[] {0, 40, 0, 30}, new int[] {0, 0, 0, 900}));
        // landscape with a cutout on the left
        assertArrayEquals(new int[] {80, 0, 0, 30}, Edges.padding(new int[] {80, 0, 0, 30}, new int[] {0, 0, 0, 0}));
    }
}
