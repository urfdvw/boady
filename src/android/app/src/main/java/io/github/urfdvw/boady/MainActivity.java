package io.github.urfdvw.boady;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.hardware.usb.UsbManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.OnBackInvokedDispatcher;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.Collections;
import org.json.JSONObject;

/**
 * boady's APK: a WebView showing the page the backend serves (the backend runs in the Pixel's
 * Linux terminal; the terminal forwards its port to this phone's localhost). The page is the
 * same as in desktop Chrome; this shell adds USB serial, the CIRCUITPY drive (SAF), a
 * foreground service while a board is connected, and notifications while in the background.
 */
public final class MainActivity extends Activity {
    static final String ORIGIN = "http://127.0.0.1:8765";
    static final String HOME = ORIGIN + "/";
    static final String TERMINAL_PACKAGE = "com.android.virtualization.terminal";
    private static final String OFFLINE = "file:///android_asset/offline.html";
    private static final String CHAT_CHANNEL = "chat";

    private WebView web;
    private Bridge bridge;
    private SerialHub serial;
    private Saf saf;
    private boolean resumed;
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setSupportMultipleWindows(false); // target=_blank and window.open come to shouldOverrideUrlLoading
        // the page keeps working for the board while boady is in the background
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        web.setWebViewClient(new Client());

        bridge = new Bridge();
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            throw new IllegalStateException("This Android System WebView is too old; update it from the Play Store.");
        }
        WebViewCompat.addWebMessageListener(web, Bridge.NAME, Collections.singleton(ORIGIN), bridge);
        serial = new SerialHub(this, bridge, open -> main.post(() -> BoardService.update(this, open > 0)));
        saf = new Saf(this, bridge);
        bridge.op("app.info", a -> new JSONObject().put("platform", "android").put("version", BuildInfo.version(this)));
        bridge.op("app.notify", a -> {
            notifyChat(a.optString("kind"));
            return null;
        });
        bridge.op("app.openTerminal", a -> {
            main.post(this::openTerminal);
            return null;
        });
        bridge.op("app.batterySettings", a -> {
            main.post(() -> startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)));
            return null;
        });

        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHAT_CHANNEL, getString(R.string.channel_chat), NotificationManager.IMPORTANCE_DEFAULT));
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
        // Back never closes the page (that would drop the board connection): it goes home.
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, () -> moveTaskToBack(true));
        web.loadUrl(HOME);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) serial.attached();
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        getSystemService(NotificationManager.class).cancel(2);
    }

    @Override
    protected void onPause() {
        resumed = false; // the WebView is not paused: it keeps serving the board
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        serial.destroy();
        BoardService.update(this, false);
        web.destroy();
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == Saf.REQUEST_PICK) saf.onPicked(result, data);
    }

    /** The launcher dot: a notification when a turn ends or an approval waits while boady is in the background. */
    private void notifyChat(String kind) {
        if (resumed) return;
        String title = getString("approval".equals(kind) ? R.string.approval : R.string.turn_ended);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, CHAT_CHANNEL)
                .setSmallIcon(R.drawable.ic_launcher)
                .setContentTitle(title)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build();
        getSystemService(NotificationManager.class).notify(2, n);
    }

    private void openTerminal() {
        Intent i = getPackageManager().getLaunchIntentForPackage(TERMINAL_PACKAGE);
        if (i == null) {
            i = new Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS); // where the Linux terminal is turned on
        }
        try {
            startActivity(i);
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private final class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            String url = u.toString();
            if (url.startsWith("boady:")) { // the offline page's buttons
                if ("boady:retry".equals(url)) view.loadUrl(HOME);
                else if ("boady:terminal".equals(url)) openTerminal();
                return true;
            }
            if (url.startsWith(ORIGIN + "/") || url.equals(ORIGIN)) return false;
            // everything else (Claude and GitHub sign-in, docs) opens in the browser
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (ActivityNotFoundException ignored) {
            }
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            // the page's process crashed or was killed for memory: start over instead of crashing the app
            recreate();
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
            // the backend is not running (or its port is not forwarded yet)
            if (req.isForMainFrame() && req.getUrl().toString().startsWith(ORIGIN)) view.loadUrl(OFFLINE);
        }
    }
}
