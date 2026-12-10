package io.github.urfdvw.boady;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbManager;
import android.util.Base64;
import com.hoho.android.usbserial.driver.UsbSerialDriver;
import com.hoho.android.usbserial.driver.UsbSerialPort;
import com.hoho.android.usbserial.driver.UsbSerialProber;
import com.hoho.android.usbserial.util.SerialInputOutputManager;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * USB serial through usb-serial-for-android, shaped for the page's {@code navigator.serial}
 * shim (spec「运行形态 / APK 模式」). Each port of each driver is one Web Serial port; its id is
 * {@code <device name>#<port number>}, so a CircuitPython board with a data port has two.
 */
final class SerialHub {
    private static final String ACTION_PERMISSION = "io.github.urfdvw.boady.USB_PERMISSION";

    interface OpenCount {
        void changed(int open);
    }

    private static final class Open {
        final UsbSerialPort port;
        final SerialInputOutputManager io;

        Open(UsbSerialPort port, SerialInputOutputManager io) {
            this.port = port;
            this.io = io;
        }
    }

    private final Activity activity;
    private final Bridge bridge;
    private final OpenCount openCount;
    private final UsbManager usb;
    private final Map<String, Open> open = new HashMap<>();

    SerialHub(Activity activity, Bridge bridge, OpenCount openCount) {
        this.activity = activity;
        this.bridge = bridge;
        this.openCount = openCount;
        this.usb = (UsbManager) activity.getSystemService(Context.USB_SERVICE);

        bridge.op("serial.getPorts", a -> ports(true));
        bridge.asyncOp("serial.requestPort", this::requestPort);
        bridge.op("serial.open", a -> {
            open(a.getString("port"), a.optInt("baudRate", 115200));
            return null;
        });
        bridge.op("serial.setSignals", a -> {
            UsbSerialPort p = openPort(a.getString("port"));
            if (a.has("dataTerminalReady")) p.setDTR(a.getBoolean("dataTerminalReady"));
            if (a.has("requestToSend")) p.setRTS(a.getBoolean("requestToSend"));
            return null;
        });
        bridge.op("serial.write", a -> {
            openPort(a.getString("port")).write(Base64.decode(a.getString("b64"), Base64.DEFAULT), 2000);
            return null;
        });
        bridge.op("serial.close", a -> {
            close(a.getString("port"));
            return null;
        });

        IntentFilter f = new IntentFilter();
        f.addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED);
        f.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
        activity.registerReceiver(plug, f, Context.RECEIVER_EXPORTED);
    }

    void destroy() {
        activity.unregisterReceiver(plug);
        for (String id : new ArrayList<>(open.keySet())) close(id);
    }

    /** A board was plugged in (also when it launched or re-opened the activity). */
    void attached() {
        bridge.event("serial.connect", new JSONObject());
    }

    private final BroadcastReceiver plug = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent intent) {
            if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) {
                attached();
                return;
            }
            UsbDevice d = intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class);
            if (d == null) return;
            String prefix = d.getDeviceName() + "#";
            for (String id : new ArrayList<>(open.keySet())) if (id.startsWith(prefix)) close(id);
            JSONObject ev = new JSONObject();
            try {
                ev.put("device", d.getDeviceName());
            } catch (JSONException ignored) {
            }
            bridge.event("serial.disconnect", ev);
        }
    };

    private List<UsbSerialPort> allPorts() {
        List<UsbSerialPort> out = new ArrayList<>();
        for (UsbSerialDriver drv : UsbSerialProber.getDefaultProber().findAllDrivers(usb)) out.addAll(drv.getPorts());
        return out;
    }

    private static String id(UsbSerialPort p) {
        return p.getDevice().getDeviceName() + "#" + p.getPortNumber();
    }

    private JSONObject info(UsbSerialPort p) throws JSONException {
        UsbDevice d = p.getDevice();
        JSONObject o = new JSONObject();
        o.put("port", id(p));
        o.put("usbVendorId", d.getVendorId());
        o.put("usbProductId", d.getProductId());
        String name = d.getProductName();
        o.put("name", (name != null ? name : d.getDeviceName()) + (p.getDriver().getPorts().size() > 1 ? " · " + (p.getPortNumber() + 1) : ""));
        return o;
    }

    /** Web Serial getPorts(): the ports the user has granted (here: USB permission). */
    private JSONArray ports(boolean grantedOnly) throws JSONException {
        JSONArray a = new JSONArray();
        for (UsbSerialPort p : allPorts()) if (!grantedOnly || usb.hasPermission(p.getDevice())) a.put(info(p));
        return a;
    }

    private UsbSerialPort find(String id) throws IOException {
        for (UsbSerialPort p : allPorts()) if (id(p).equals(id)) return p;
        throw new IOException("NotFoundError: the device is gone");
    }

    /** Web Serial requestPort(): a chooser, then the USB permission dialog if needed. */
    private void requestPort(JSONObject args, Bridge.Reply reply) {
        List<UsbSerialPort> ports = new ArrayList<>();
        JSONArray filters = args.optJSONArray("filters");
        for (UsbSerialPort p : allPorts()) if (matches(p.getDevice(), filters)) ports.add(p);
        if (ports.isEmpty()) {
            reply.fail("NotFoundError: " + activity.getString(R.string.no_ports));
            return;
        }
        String[] names = new String[ports.size()];
        for (int i = 0; i < names.length; i++) {
            try {
                names[i] = info(ports.get(i)).getString("name");
            } catch (JSONException e) {
                names[i] = id(ports.get(i));
            }
        }
        final boolean[] answered = {false};
        new AlertDialog.Builder(activity)
                .setTitle(R.string.choose_port)
                .setItems(names, (d, which) -> {
                    answered[0] = true;
                    grant(ports.get(which), reply);
                })
                .setOnDismissListener(d -> {
                    if (!answered[0]) reply.fail("NotFoundError: no port selected");
                })
                .show();
    }

    private static boolean matches(UsbDevice d, JSONArray filters) {
        if (filters == null || filters.length() == 0) return true;
        for (int i = 0; i < filters.length(); i++) {
            JSONObject f = filters.optJSONObject(i);
            if (f == null) continue;
            if (f.has("usbVendorId") && f.optInt("usbVendorId") != d.getVendorId()) continue;
            if (f.has("usbProductId") && f.optInt("usbProductId") != d.getProductId()) continue;
            return true;
        }
        return false;
    }

    private void grant(UsbSerialPort p, Bridge.Reply reply) {
        if (usb.hasPermission(p.getDevice())) {
            replyInfo(p, reply);
            return;
        }
        BroadcastReceiver r = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                activity.unregisterReceiver(this);
                if (intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) replyInfo(p, reply);
                else reply.fail("NotAllowedError: USB permission denied");
            }
        };
        activity.registerReceiver(r, new IntentFilter(ACTION_PERMISSION), Context.RECEIVER_NOT_EXPORTED);
        Intent i = new Intent(ACTION_PERMISSION).setPackage(activity.getPackageName());
        // mutable: the system adds EXTRA_PERMISSION_GRANTED / EXTRA_DEVICE to it
        usb.requestPermission(p.getDevice(), PendingIntent.getBroadcast(activity, 0, i, PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
    }

    private void replyInfo(UsbSerialPort p, Bridge.Reply reply) {
        try {
            reply.ok(info(p));
        } catch (JSONException e) {
            reply.fail(e.toString());
        }
    }

    private synchronized void open(String id, int baud) throws IOException {
        if (open.containsKey(id)) throw new IOException("InvalidStateError: the port is already open");
        UsbSerialPort p = find(id);
        UsbDeviceConnection conn = usb.openDevice(p.getDevice());
        if (conn == null) throw new IOException("NotAllowedError: no USB permission for this device");
        p.open(conn);
        try {
            p.setParameters(baud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE);
        } catch (UnsupportedOperationException ignored) {
            // CDC devices without line coding support: the baud rate does not matter for them
        }
        SerialInputOutputManager io = new SerialInputOutputManager(p, new SerialInputOutputManager.Listener() {
            @Override
            public void onNewData(byte[] data) {
                JSONObject ev = new JSONObject();
                try {
                    ev.put("port", id);
                    ev.put("b64", Base64.encodeToString(data, Base64.NO_WRAP));
                } catch (JSONException ignored) {
                }
                bridge.event("serial.data", ev);
            }

            @Override
            public void onRunError(Exception e) {
                if (closeQuietly(id)) {
                    JSONObject ev = new JSONObject();
                    try {
                        ev.put("port", id);
                        ev.put("error", String.valueOf(e.getMessage()));
                    } catch (JSONException ignored) {
                    }
                    bridge.event("serial.lost", ev);
                }
            }
        });
        io.start();
        open.put(id, new Open(p, io));
        openCount.changed(open.size());
    }

    private synchronized UsbSerialPort openPort(String id) throws IOException {
        Open o = open.get(id);
        if (o == null) throw new IOException("InvalidStateError: the port is not open");
        return o.port;
    }

    private void close(String id) {
        closeQuietly(id);
    }

    /** True if the port was open. */
    private synchronized boolean closeQuietly(String id) {
        Open o = open.remove(id);
        if (o == null) return false;
        o.io.stop();
        try {
            o.port.close();
        } catch (IOException ignored) {
        }
        openCount.changed(open.size());
        return true;
    }
}
