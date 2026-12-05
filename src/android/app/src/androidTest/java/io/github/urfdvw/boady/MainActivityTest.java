package io.github.urfdvw.boady;

import static androidx.test.espresso.intent.Intents.intending;
import static androidx.test.espresso.intent.matcher.IntentMatchers.isInternal;
import static org.hamcrest.Matchers.not;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.view.WindowInsets;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.espresso.intent.Intents;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.rule.GrantPermissionRule;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.UiObject2;
import androidx.test.uiautomator.Until;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The shell's WebView on a device or emulator, against a stand-in for the backend: a tiny
 * HTTP server on 127.0.0.1:8765 inside the test, serving a test page.
 */
@RunWith(AndroidJUnit4.class)
public class MainActivityTest {
    @Rule
    public GrantPermissionRule notifications = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS);

    private static final String PAGE = "<!doctype html><html><head><meta name=viewport content='width=device-width'>"
            + "<title>boady-test</title></head><body style='margin:0'>"
            + "<input id=f type=file accept='.uf2' style='display:block;width:100vw;height:90vh;font-size:40px'>"
            + "</body></html>";

    private ServerSocket server;
    private Thread serverThread;
    private ActivityScenario<MainActivity> scenario;
    private final UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());

    @Before
    public void setUp() throws Exception {
        server = new ServerSocket(8765, 16, InetAddress.getByName("127.0.0.1"));
        serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket s = server.accept()) {
                    InputStream in = s.getInputStream();
                    byte[] buf = new byte[8192];
                    in.read(buf); // the request line and headers; every path gets the page
                    byte[] body = PAGE.getBytes(StandardCharsets.UTF_8);
                    OutputStream out = s.getOutputStream();
                    out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + body.length
                            + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    out.write(body);
                } catch (IOException ignored) {
                }
            }
        });
        serverThread.start();
        scenario = ActivityScenario.launch(MainActivity.class);
        waitFor("document.title", "\"boady-test\"", 20000);
    }

    @After
    public void tearDown() throws Exception {
        if (scenario != null) scenario.close();
        server.close();
        serverThread.join(2000);
    }

    /** Runs JavaScript in the page and returns its JSON result. */
    private String js(String code) throws InterruptedException {
        AtomicReference<String> result = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        scenario.onActivity(a -> a.webView().evaluateJavascript(code, r -> {
            result.set(r);
            done.countDown();
        }));
        assertTrue("javascript did not answer", done.await(10, TimeUnit.SECONDS));
        return result.get();
    }

    private void waitFor(String code, String expected, long ms) throws InterruptedException {
        long end = System.currentTimeMillis() + ms;
        String got = null;
        while (System.currentTimeMillis() < end) {
            got = js(code);
            if (expected.equals(got)) return;
            Thread.sleep(200);
        }
        assertEquals(code, expected, got);
    }

    /** Review P1: confirm() shows a dialog and returns the user's answer (it returned false at once). */
    @Test
    public void confirmShowsADialogAndReturnsTheAnswer() throws Exception {
        js("window.r = 'pending'; setTimeout(() => { window.r = confirm('boady-confirm'); }, 0); 1");
        UiObject2 text = device.wait(Until.findObject(By.text("boady-confirm")), 5000);
        assertNotNull("no confirm dialog", text);
        device.findObject(By.res("android:id/button1")).click(); // OK
        waitFor("window.r", "true", 5000);
    }

    /** Review P1: prompt() shows a dialog and returns the typed text (it returned null at once). */
    @Test
    public void promptShowsADialogAndReturnsTheText() throws Exception {
        js("window.r = 'pending'; setTimeout(() => { window.r = prompt('boady-prompt', ''); }, 0); 1");
        assertNotNull("no prompt dialog", device.wait(Until.findObject(By.text("boady-prompt")), 5000));
        device.wait(Until.findObject(By.clazz("android.widget.EditText")), 2000).setText("new_file.py");
        device.findObject(By.res("android:id/button1")).click();
        waitFor("window.r", "\"new_file.py\"", 5000);
    }

    /** Review P2: a file input opens the system picker and receives the chosen file (a custom UF2). */
    @Test
    public void fileInputReceivesTheChosenFile() throws Exception {
        File f = new File(InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir(), "board.uf2");
        try (FileOutputStream o = new FileOutputStream(f)) {
            o.write(new byte[512]);
        }
        Intents.init();
        try {
            // the picker leaves the app: answer it with the file
            intending(not(isInternal())).respondWith(new Instrumentation.ActivityResult(Activity.RESULT_OK, new Intent().setData(Uri.fromFile(f))));
            int[] at = new int[2];
            AtomicReference<int[]> size = new AtomicReference<>();
            scenario.onActivity(a -> {
                a.webView().getLocationOnScreen(at);
                size.set(new int[] {a.webView().getWidth(), a.webView().getHeight()});
            });
            device.click(at[0] + size.get()[0] / 2, at[1] + size.get()[1] / 3); // a real tap: file inputs need a user gesture
            waitFor("document.getElementById('f').files.length", "1", 10000);
            assertEquals("\"board.uf2\"", js("document.getElementById('f').files[0].name"));
            assertEquals("512", js("document.getElementById('f').files[0].size"));
        } finally {
            Intents.release();
        }
    }

    /** Review P2: under Android 16's edge-to-edge the page stays clear of the status and navigation bars. */
    @Test
    public void pageIsNotUnderTheSystemBars() throws Exception {
        AtomicReference<int[]> r = new AtomicReference<>();
        scenario.onActivity(a -> {
            WebView w = a.webView();
            int[] at = new int[2];
            w.getLocationOnScreen(at);
            Insets bars = w.getRootWindowInsets().getInsets(WindowInsets.Type.systemBars());
            int screen = a.getWindow().getDecorView().getHeight();
            r.set(new int[] {at[1], bars.top, at[1] + w.getHeight(), screen - bars.bottom});
        });
        int[] v = r.get();
        assertTrue("status bar inset is 0: cannot check", v[1] > 0);
        assertTrue("page top " + v[0] + " is under the status bar (" + v[1] + ")", v[0] >= v[1]);
        assertTrue("page bottom " + v[2] + " is under the navigation bar (" + v[3] + ")", v[2] <= v[3]);
    }
}
