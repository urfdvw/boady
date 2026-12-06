package io.github.urfdvw.boady;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.net.Uri;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.webkit.JavaScriptExecutionException;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewOutcomeReceiver;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The bridge with a page reloaded while a request is on its way (review 2026-12-06 #1): the
 * answer goes to the page that asked, never to the page loaded since, whose own request ids
 * start at 1 again. Native events go to the newest page.
 */
@RunWith(AndroidJUnit4.class)
public class BridgeTest {
    private static final Uri ORIGIN = Uri.parse("http://127.0.0.1:8765");

    /** One page: what the bridge posted to it. */
    static final class Page extends JavaScriptReplyProxy {
        final List<String> got = new CopyOnWriteArrayList<>();

        @Override
        public void postMessage(String message) {
            got.add(message);
        }

        @Override
        public void postMessage(byte[] arrayBuffer) {}

        @Override
        public void executeJavaScript(String script, WebViewOutcomeReceiver<String, JavaScriptExecutionException> callback) {}
    }

    private static void send(Bridge b, Page page, String json) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> b.onPostMessage(null, new WebMessageCompat(json), ORIGIN, true, page));
    }

    /** Waits until everything the bridge posted to the main thread has run. */
    private static void drain() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {});
    }

    private static void reloadedWhileAsked(boolean async) throws Exception {
        Bridge b = new Bridge();
        CountDownLatch release = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(1);
        Bridge.Reply[] held = new Bridge.Reply[1];
        if (async) {
            b.asyncOp("slow", (args, reply) -> held[0] = reply);
        } else {
            b.op("slow", args -> {
                release.await(5, TimeUnit.SECONDS);
                done.countDown();
                return "old";
            });
        }
        b.op("never", args -> {
            new CountDownLatch(1).await(5, TimeUnit.SECONDS);
            return "new";
        });
        Page oldPage = new Page();
        Page newPage = new Page();
        send(b, oldPage, "{\"op\":\"hello\"}");
        send(b, oldPage, "{\"id\":\"1\",\"op\":\"slow\",\"args\":{}}");
        // the page reloads: its first request has id 1 again and is not answered yet
        send(b, newPage, "{\"op\":\"hello\"}");
        send(b, newPage, "{\"id\":\"1\",\"op\":\"never\",\"args\":{}}");
        if (async) {
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> held[0].ok("old"));
        } else {
            release.countDown();
            assertTrue(done.await(5, TimeUnit.SECONDS));
            Thread.sleep(200); // the worker posts its answer
        }
        drain();
        assertEquals(List.of(), newPage.got);
        assertEquals(1, oldPage.got.size());
        JSONObject r = new JSONObject(oldPage.got.get(0));
        assertEquals("1", r.getString("id"));
        assertEquals("old", r.getString("result"));
        // native events go to the newest page
        b.event("serial.data", new JSONObject().put("port", "p"));
        drain();
        assertEquals(1, newPage.got.size());
        assertEquals("serial.data", new JSONObject(newPage.got.get(0)).getString("event"));
        assertEquals(1, oldPage.got.size());
    }

    @Test
    public void aWorkerAnswerGoesToThePageThatAsked() throws Exception {
        reloadedWhileAsked(false);
    }

    @Test
    public void anAsyncAnswerGoesToThePageThatAsked() throws Exception {
        reloadedWhileAsked(true);
    }
}
