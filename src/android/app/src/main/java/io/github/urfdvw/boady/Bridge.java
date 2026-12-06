package io.github.urfdvw.boady;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The page's only way to the phone: a WebMessage channel named {@code boadyNative}, open only
 * to the backend's origin. The page sends {@code {id, op, args}}; the answer is
 * {@code {id, ok, result | error}}. Native events (serial data, plug / unplug) are
 * {@code {event, ...}}. Byte payloads travel as base64.
 */
final class Bridge implements WebViewCompat.WebMessageListener {
    static final String NAME = "boadyNative";
    private static final String TAG = "boady.bridge";

    interface Op {
        /** Runs on a worker thread; returns the result (JSON value or null) or throws. */
        Object run(JSONObject args) throws Exception;
    }

    interface AsyncOp {
        /** Runs on the main thread; must call {@code reply} or {@code fail} exactly once. */
        void run(JSONObject args, Reply reply);
    }

    interface Reply {
        void ok(Object result);

        void fail(String error);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newCachedThreadPool();
    private final java.util.Map<String, Op> ops = new java.util.HashMap<>();
    private final java.util.Map<String, AsyncOp> asyncOps = new java.util.HashMap<>();
    private JavaScriptReplyProxy proxy;

    void op(String name, Op op) {
        ops.put(name, op);
    }

    void asyncOp(String name, AsyncOp op) {
        asyncOps.put(name, op);
    }

    @Override
    public void onPostMessage(WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy replyProxy) {
        if (!isMainFrame) return;
        proxy = replyProxy; // the newest page; events go there
        final JSONObject m;
        try {
            m = new JSONObject(message.getData());
        } catch (JSONException | NullPointerException e) {
            return;
        }
        final String id = m.optString("id", null);
        final String name = m.optString("op", "");
        final JSONObject args = m.optJSONObject("args") != null ? m.optJSONObject("args") : new JSONObject();
        if (id == null) return; // "hello": only registers the proxy
        // the answer goes to the page that asked: a page loaded since numbers its requests from
        // 1 again and would take it for its own (review 2026-12-06 #1)
        final JavaScriptReplyProxy asker = replyProxy;
        Reply reply = new Reply() {
            public void ok(Object result) {
                answer(asker, id, true, result, null);
            }

            public void fail(String error) {
                answer(asker, id, false, null, error);
            }
        };
        AsyncOp a = asyncOps.get(name);
        if (a != null) {
            a.run(args, reply);
            return;
        }
        Op op = ops.get(name);
        if (op == null) {
            reply.fail("unknown op " + name);
            return;
        }
        io.execute(() -> {
            try {
                reply.ok(op.run(args));
            } catch (Exception e) {
                Log.w(TAG, name + " failed", e);
                reply.fail(e.getMessage() != null ? e.getMessage() : e.toString());
            }
        });
    }

    private void answer(JavaScriptReplyProxy to, String id, boolean ok, Object result, String error) {
        JSONObject r = new JSONObject();
        try {
            r.put("id", id);
            r.put("ok", ok);
            if (ok) r.put("result", result == null ? JSONObject.NULL : result);
            else r.put("error", error);
        } catch (JSONException e) {
            return;
        }
        post(to, r.toString());
    }

    /** A native event for the page. */
    void event(String name, JSONObject fields) {
        try {
            fields.put("event", name);
        } catch (JSONException e) {
            return;
        }
        String s = fields.toString();
        main.post(() -> send(proxy, s)); // the newest page
    }

    private void post(JavaScriptReplyProxy to, String s) {
        main.post(() -> send(to, s));
    }

    private static void send(JavaScriptReplyProxy to, String s) {
        if (to == null) return;
        try {
            to.postMessage(s);
        } catch (Exception e) {
            Log.w(TAG, "page gone", e);
        }
    }
}
