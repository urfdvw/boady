package io.github.urfdvw.boady;

/**
 * Space the page must leave around itself (Android 16 draws every app edge to edge, under the
 * status bar, the navigation bar, a display cutout and the keyboard). Pure; unit-tested.
 */
final class Edges {
    private Edges() {}

    /**
     * Padding {left, top, right, bottom} for the page: the system bars and cutout on every side,
     * and at the bottom the keyboard when it is taller. Arrays are {left, top, right, bottom}.
     */
    static int[] padding(int[] barsAndCutout, int[] ime) {
        return new int[] {barsAndCutout[0], barsAndCutout[1], barsAndCutout[2], Math.max(barsAndCutout[3], ime[3])};
    }
}
